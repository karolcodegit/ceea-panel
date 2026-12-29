const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { isMissingSchemaError } = require("../auditLog");

const BUDGET_TIMEZONE = "Europe/Warsaw";
let sharedBudgetFallbackWarned = false;
const DEFAULT_DAILY_BUDGET_USD = 5.0;
// Conservative token rates for gpt-6-luna (exact pricing not in repo; intentionally high to fail safe under $5/day).
const DEFAULT_INPUT_USD_PER_1M = 3.0;
const DEFAULT_OUTPUT_USD_PER_1M = 15.0;
const DEFAULT_FALLBACK_COST_PER_DRAFT_USD = 0.02;
const DEFAULT_ESCALATE_DAILY_LIMIT = 30;
const DEFAULT_STATE_FILE = path.join(__dirname, "../../.runtime/agent-daily-budget.json");

class BudgetExceededError extends Error {
  constructor(message = "Dzienny limit budżetu asystenta AI został wyczerpany.") {
    super(message);
    this.name = "BudgetExceededError";
    this.code = "AGENT_BUDGET_EXCEEDED";
  }
}

class BudgetUnavailableError extends Error {
  constructor(message = "Nie można zweryfikować dziennego budżetu asystenta AI.") {
    super(message);
    this.name = "BudgetUnavailableError";
    this.code = "AGENT_BUDGET_UNAVAILABLE";
  }
}

function getWarsawDayKey(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date);
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: BUDGET_TIMEZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(d);
  const pick = (t) => parts.find((p) => p.type === t)?.value;
  return `${pick("year")}-${pick("month")}-${pick("day")}`;
}

function getWarsawDayStartIso(date = new Date()) {
  const dayKey = getWarsawDayKey(date);
  const [y, m, d] = dayKey.split("-").map(Number);
  // DST transitions in Europe/Warsaw happen at 02:00/03:00 local time, so probing
  // 00:00 UTC gives the exact offset active at Warsaw midnight on every day of the year.
  const probe = new Date(Date.UTC(y, m - 1, d, 0, 0, 0));
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: BUDGET_TIMEZONE,
    timeZoneName: "shortOffset",
  }).formatToParts(probe);
  const tz = parts.find((p) => p.type === "timeZoneName")?.value || "GMT+1";
  const match = tz.match(/GMT([+-])(\d{1,2})(?::?(\d{2}))?/);
  const sign = match && match[1] === "-" ? -1 : 1;
  const hours = match ? Number(match[2]) : 1;
  const mins = match && match[3] ? Number(match[3]) : 0;
  const offsetMs = sign * (hours * 60 + mins) * 60 * 1000;
  return new Date(Date.UTC(y, m - 1, d, 0, 0, 0) - offsetMs).toISOString();
}

function parsePositiveNumber(raw, fallback) {
  if (raw === undefined || raw === null || raw === "") return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function estimateTokensFromMessages(messages = []) {
  let chars = 0;
  for (const m of messages) {
    if (!m) continue;
    if (typeof m.content === "string") chars += m.content.length;
    else if (m.content) chars += JSON.stringify(m.content).length;
    if (m.tool_calls) chars += JSON.stringify(m.tool_calls).length;
  }
  // Conservative: ~2.5 chars/token (Polish text tokenizes denser than English) + tool definitions overhead.
  return Math.ceil(chars / 2.5) + 400;
}

function calculateCostUsd(
  { promptTokens = 0, completionTokens = 0 },
  {
    inputUsdPer1M = parsePositiveNumber(process.env.AGENT_PRICE_INPUT_PER_1M, DEFAULT_INPUT_USD_PER_1M),
    outputUsdPer1M = parsePositiveNumber(process.env.AGENT_PRICE_OUTPUT_PER_1M, DEFAULT_OUTPUT_USD_PER_1M),
  } = {}
) {
  const prompt = Math.max(0, Number(promptTokens) || 0);
  const completion = Math.max(0, Number(completionTokens) || 0);
  const cost = (prompt * inputUsdPer1M + completion * outputUsdPer1M) / 1_000_000;
  return Math.round(cost * 1_000_000) / 1_000_000;
}

function createAgentBudget({
  filePath = process.env.AGENT_BUDGET_FILE || DEFAULT_STATE_FILE,
  dailyLimitUsd = () => parsePositiveNumber(process.env.AGENT_DAILY_BUDGET_USD, DEFAULT_DAILY_BUDGET_USD),
  dailyEscalateLimit = () => parsePositiveNumber(process.env.AGENT_ESCALATE_DAILY_LIMIT, DEFAULT_ESCALATE_DAILY_LIMIT),
  now = () => new Date(),
  inputUsdPer1M = () => parsePositiveNumber(process.env.AGENT_PRICE_INPUT_PER_1M, DEFAULT_INPUT_USD_PER_1M),
  outputUsdPer1M = () => parsePositiveNumber(process.env.AGENT_PRICE_OUTPUT_PER_1M, DEFAULT_OUTPUT_USD_PER_1M),
} = {}) {
  let state = {
    day: null,
    spentUsd: 0,
    escalations: 0,
    hydratedDay: null,
    hydratedEscDay: null,
  };
  let inFlightUsd = 0;

  function resolveNumber(v) {
    return typeof v === "function" ? v() : v;
  }

  function readFileState(today) {
    try {
      if (!fs.existsSync(filePath)) {
        return { day: today, spentUsd: 0, escalations: 0 };
      }
      const raw = fs.readFileSync(filePath, "utf8");
      if (!raw.trim()) return { day: today, spentUsd: 0, escalations: 0 };
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object") {
        throw new Error("Invalid budget state object");
      }
      if (parsed.day !== today) {
        return { day: today, spentUsd: 0, escalations: 0 };
      }
      const spentUsd = Number(parsed.spentUsd);
      const escalations = Number(parsed.escalations || 0);
      if (!Number.isFinite(spentUsd) || spentUsd < 0 || !Number.isFinite(escalations) || escalations < 0) {
        throw new Error("Corrupt budget values");
      }
      return { day: today, spentUsd, escalations };
    } catch (err) {
      throw new BudgetUnavailableError(`Błąd odczytu stanu budżetu: ${err.message}`);
    }
  }

  function writeFileState(nextState) {
    try {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString("hex")}.tmp`;
      const payload = JSON.stringify(
        {
          day: nextState.day,
          spentUsd: Math.round(nextState.spentUsd * 1_000_000) / 1_000_000,
          escalations: Math.floor(nextState.escalations || 0),
          updatedAt: new Date(now()).toISOString(),
        },
        null,
        2
      );
      fs.writeFileSync(tmpPath, payload, { mode: 0o600 });
      fs.renameSync(tmpPath, filePath);
    } catch (err) {
      throw new BudgetUnavailableError(`Błąd zapisu stanu budżetu: ${err.message}`);
    }
  }

  function syncDayFromFile(today) {
    const fileData = readFileState(today);
    if (state.day !== today) {
      state = {
        day: today,
        spentUsd: fileData.spentUsd,
        escalations: fileData.escalations,
        hydratedDay: null,
        hydratedEscDay: null,
      };
      inFlightUsd = 0;
    } else {
      state.spentUsd = Math.max(state.spentUsd, fileData.spentUsd);
      state.escalations = Math.max(state.escalations, fileData.escalations);
    }
  }

  async function hydrateSpendFromDb(supabase, today, currentDate) {
    if (!supabase || state.hydratedDay === today) return;
    const sinceIso = getWarsawDayStartIso(currentDate);
    const { data, error } = await supabase
      .from("agent_drafts")
      .select("meta")
      .gte("created_at", sinceIso);
    if (error) {
      throw new BudgetUnavailableError(`Błąd odczytu dziennego użycia AI: ${error.message}`);
    }
    let dbSpend = 0;
    for (const row of data || []) {
      const c = Number(row?.meta?.costUsd);
      dbSpend += Number.isFinite(c) && c >= 0 ? c : DEFAULT_FALLBACK_COST_PER_DRAFT_USD;
    }
    state.spentUsd = Math.max(state.spentUsd, Math.round(dbSpend * 1_000_000) / 1_000_000);
    state.hydratedDay = today;
    writeFileState(state);
  }

  async function hydrateEscalationsFromDb(supabase, today, currentDate) {
    if (!supabase || state.hydratedEscDay === today) return;
    const sinceIso = getWarsawDayStartIso(currentDate);
    const { count, error } = await supabase
      .from("chat_tickets")
      .select("id", { count: "exact", head: true })
      .gte("created_at", sinceIso);
    if (error) {
      throw new BudgetUnavailableError(`Błąd odczytu dziennego limitu zgłoszeń: ${error.message}`);
    }
    state.escalations = Math.max(state.escalations, Number(count) || 0);
    state.hydratedEscDay = today;
    writeFileState(state);
  }

  function warnSharedBudgetFallback() {
    if (!sharedBudgetFallbackWarned) {
      sharedBudgetFallbackWarned = true;
      console.warn(
        "[agent/budget] Tabela public.agent_daily_budget nie istnieje — fallback do pliku lokalnego + agent_drafts/chat_tickets. Zastosuj supabase/migrations/20261227_03_shared_runtime_state.sql."
      );
    }
  }

  // INF-01: Odczyt współdzielonego budżetu z public.agent_daily_budget (gdy migracja jest zastosowana).
  // Zwraca { supported: false } tylko gdy tabela nie istnieje lub mock testowy nie wspiera .eq().maybeSingle();
  // prawdziwy błąd DB nadal jest fail-closed (BudgetUnavailableError).
  async function syncSharedBudgetFromDb(supabase, today) {
    if (!supabase || typeof supabase.from !== "function") return { supported: false };
    try {
      const table = supabase.from("agent_daily_budget");
      const query = table && typeof table.select === "function" ? table.select("day, spent_usd, escalations") : null;
      if (!query || typeof query.eq !== "function") return { supported: false };
      const eqQuery = query.eq("day", today);
      if (!eqQuery || typeof eqQuery.maybeSingle !== "function") return { supported: false };
      const { data, error } = await eqQuery.maybeSingle();
      if (error) {
        if (isMissingSchemaError(error)) {
          warnSharedBudgetFallback();
          return { supported: false };
        }
        throw new BudgetUnavailableError(`Błąd odczytu współdzielonego budżetu AI: ${error.message}`);
      }
      if (data) {
        const dbSpend = Number(data.spent_usd);
        if (Number.isFinite(dbSpend) && dbSpend >= 0) {
          state.spentUsd = Math.max(state.spentUsd, Math.round(dbSpend * 1_000_000) / 1_000_000);
        }
        const dbEsc = Number(data.escalations);
        if (Number.isFinite(dbEsc) && dbEsc >= 0) {
          state.escalations = Math.max(state.escalations, Math.floor(dbEsc));
        }
      }
      return { supported: true, row: data || null };
    } catch (err) {
      if (err instanceof BudgetUnavailableError) throw err;
      if (err instanceof TypeError) return { supported: false };
      if (isMissingSchemaError(err)) {
        warnSharedBudgetFallback();
        return { supported: false };
      }
      throw new BudgetUnavailableError(`Błąd odczytu współdzielonego budżetu AI: ${err.message}`);
    }
  }

  async function persistSharedSpendDelta(supabase, today, deltaUsd) {
    if (!supabase || !(deltaUsd > 0)) return;
    if (typeof supabase.rpc === "function") {
      try {
        const { data, error } = await supabase.rpc("agent_budget_add_spend", {
          p_day: today,
          p_delta_usd: deltaUsd,
        });
        if (!error) {
          const total = Number(data);
          if (Number.isFinite(total) && total >= 0 && state.day === today) {
            state.spentUsd = Math.max(state.spentUsd, Math.round(total * 1_000_000) / 1_000_000);
            writeFileState(state);
          }
          return;
        }
        if (isMissingSchemaError(error)) {
          warnSharedBudgetFallback();
          return;
        }
        console.error("[agent/budget] agent_budget_add_spend error:", error.message || error);
      } catch (err) {
        if (!isMissingSchemaError(err)) {
          console.error("[agent/budget] agent_budget_add_spend exception:", err.message || err);
        }
      }
    }
  }

  async function reserveCall({ supabase, estimatedPromptTokens, maxCompletionTokens }) {
    const limitUsd = resolveNumber(dailyLimitUsd);
    if (!Number.isFinite(limitUsd) || limitUsd <= 0) {
      throw new BudgetUnavailableError("Nieprawidłowa konfiguracja dziennego limitu budżetu.");
    }
    const currentDate = now();
    const today = getWarsawDayKey(currentDate);
    syncDayFromFile(today);
    await hydrateSpendFromDb(supabase, today, currentDate);
    const shared = await syncSharedBudgetFromDb(supabase, today);

    const estimatedCostUsd = calculateCostUsd(
      { promptTokens: estimatedPromptTokens, completionTokens: maxCompletionTokens },
      { inputUsdPer1M: resolveNumber(inputUsdPer1M), outputUsdPer1M: resolveNumber(outputUsdPer1M) }
    );

    if (state.spentUsd + inFlightUsd + estimatedCostUsd > limitUsd) {
      throw new BudgetExceededError(
        `Osiągnięto dzienny limit budżetu AI ($${limitUsd.toFixed(2)} USD / dzień ${BUDGET_TIMEZONE}).`
      );
    }

    inFlightUsd += estimatedCostUsd;
    let settled = false;
    let pendingPersist = Promise.resolve();

    return {
      day: today,
      estimatedCostUsd,
      settle(usage) {
        if (settled) return 0;
        settled = true;
        inFlightUsd = Math.max(0, inFlightUsd - estimatedCostUsd);
        const hasUsage =
          usage &&
          (Number.isFinite(Number(usage.prompt_tokens)) ||
            Number.isFinite(Number(usage.completion_tokens)));
        const actualCostUsd = hasUsage
          ? calculateCostUsd(
              {
                promptTokens: Number(usage.prompt_tokens) || 0,
                completionTokens: Number(usage.completion_tokens) || 0,
              },
              { inputUsdPer1M: resolveNumber(inputUsdPer1M), outputUsdPer1M: resolveNumber(outputUsdPer1M) }
            )
          : estimatedCostUsd;

        if (state.day === today) {
          state.spentUsd = Math.round((state.spentUsd + actualCostUsd) * 1_000_000) / 1_000_000;
          writeFileState(state);
          if (shared.supported) {
            pendingPersist = persistSharedSpendDelta(supabase, today, actualCostUsd);
          }
        }
        return actualCostUsd;
      },
      async flush() {
        await pendingPersist;
      },
      releaseOnError() {
        if (settled) return;
        settled = true;
        inFlightUsd = Math.max(0, inFlightUsd - estimatedCostUsd);
      },
    };
  }

  async function consumeDailyEscalation({ supabase } = {}) {
    const limit = resolveNumber(dailyEscalateLimit);
    if (!Number.isFinite(limit) || limit <= 0) {
      throw new BudgetUnavailableError("Nieprawidłowy dzienny limit eskalacji.");
    }
    const currentDate = now();
    const today = getWarsawDayKey(currentDate);
    syncDayFromFile(today);
    await hydrateEscalationsFromDb(supabase, today, currentDate);

    // INF-01: Atomowa rezerwacja dziennej eskalacji w Postgres (współdzielona między instancjami).
    if (supabase && typeof supabase.rpc === "function") {
      try {
        const { data, error } = await supabase.rpc("agent_budget_consume_escalation", {
          p_day: today,
          p_limit: Math.floor(limit),
          p_floor: Math.floor(state.escalations || 0),
        });
        if (!error) {
          const row = Array.isArray(data) ? data[0] : data;
          if (row && typeof row.allowed === "boolean") {
            const dbCount = Number(row.current_count);
            if (Number.isFinite(dbCount) && dbCount >= 0) {
              state.escalations = Math.max(state.escalations, Math.floor(dbCount));
              writeFileState(state);
            }
            if (!row.allowed) {
              throw new BudgetExceededError(
                `Osiągnięto dzienny limit zgłoszeń (${limit} / dzień ${BUDGET_TIMEZONE}).`
              );
            }
            return { day: today, count: state.escalations, limit };
          }
        } else if (isMissingSchemaError(error)) {
          warnSharedBudgetFallback();
        } else {
          throw new BudgetUnavailableError(`Błąd zapisu limitu eskalacji: ${error.message}`);
        }
      } catch (err) {
        if (err instanceof BudgetExceededError || err instanceof BudgetUnavailableError) throw err;
        if (isMissingSchemaError(err)) {
          warnSharedBudgetFallback();
        } else {
          throw new BudgetUnavailableError(`Błąd zapisu limitu eskalacji: ${err.message}`);
        }
      }
    }

    if (state.escalations >= limit) {
      throw new BudgetExceededError(
        `Osiągnięto dzienny limit zgłoszeń (${limit} / dzień ${BUDGET_TIMEZONE}).`
      );
    }
    state.escalations += 1;
    writeFileState(state);
    return { day: today, count: state.escalations, limit };
  }

  function getSnapshot() {
    const today = getWarsawDayKey(now());
    try {
      syncDayFromFile(today);
    } catch {
      // return last known state
    }
    const limitUsd = resolveNumber(dailyLimitUsd);
    return {
      day: state.day || today,
      timezone: BUDGET_TIMEZONE,
      spentUsd: state.spentUsd,
      inFlightUsd,
      limitUsd,
      remainingUsd: Math.max(0, Math.round((limitUsd - state.spentUsd - inFlightUsd) * 1_000_000) / 1_000_000),
      escalations: state.escalations,
      escalateLimit: resolveNumber(dailyEscalateLimit),
      pricing: {
        inputUsdPer1M: resolveNumber(inputUsdPer1M),
        outputUsdPer1M: resolveNumber(outputUsdPer1M),
      },
    };
  }

  return {
    reserveCall,
    consumeDailyEscalation,
    getSnapshot,
  };
}

const defaultBudget = createAgentBudget();

module.exports = {
  BUDGET_TIMEZONE,
  DEFAULT_DAILY_BUDGET_USD,
  DEFAULT_INPUT_USD_PER_1M,
  DEFAULT_OUTPUT_USD_PER_1M,
  DEFAULT_ESCALATE_DAILY_LIMIT,
  BudgetExceededError,
  BudgetUnavailableError,
  getWarsawDayKey,
  getWarsawDayStartIso,
  estimateTokensFromMessages,
  calculateCostUsd,
  createAgentBudget,
  defaultBudget,
};
