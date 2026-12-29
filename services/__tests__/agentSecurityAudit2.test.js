const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const express = require("express");

const {
  BUDGET_TIMEZONE,
  DEFAULT_DAILY_BUDGET_USD,
  BudgetExceededError,
  BudgetUnavailableError,
  getWarsawDayKey,
  getWarsawDayStartIso,
  createAgentBudget,
} = require("../agent/budget");
const {
  handleChat,
  handleInbound,
  MAX_COMPLETION_TOKENS,
  MAX_TOOL_ROUNDS,
  OPENAI_TIMEOUT_MS,
} = require("../agent/llm");
const agentRouter = require("../../routes/agent");

function makeTempBudgetFile(name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ceea-budget-test-"));
  return { dir, filePath: path.join(dir, `${name}.json`) };
}

function makeSupabaseMock({ drafts = [], ticketCount = 0, failDrafts = false, failTickets = false } = {}) {
  return {
    rpc: async () => ({ data: [], error: null }),
    from(table) {
      if (table === "agent_drafts") {
        return {
          select() {
            return {
              gte: async () => (failDrafts ? { data: null, error: { message: "db down" } } : { data: drafts, error: null }),
            };
          },
          insert: async () => ({ error: null }),
        };
      }
      if (table === "chat_tickets") {
        return {
          select() {
            return {
              gte: async () =>
                failTickets ? { count: null, error: { message: "db down" } } : { count: ticketCount, error: null },
            };
          },
          insert: async () => ({ error: null }),
        };
      }
      return {
        select() {
          return { gte: async () => ({ data: [], error: null }) };
        },
        insert: async () => ({ error: null }),
      };
    },
  };
}

async function withServer(app, fn) {
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  try {
    return await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test("NEW-04: budget defaults to $5 USD / Europe/Warsaw and computes DST midnights accurately", () => {
  assert.equal(BUDGET_TIMEZONE, "Europe/Warsaw");
  assert.equal(DEFAULT_DAILY_BUDGET_USD, 5.0);
  // Winter (CET = UTC+1): 2026-01-15 00:00 Warsaw = 2026-01-14T23:00:00.000Z
  assert.equal(getWarsawDayStartIso(new Date("2026-01-15T12:00:00Z")), "2026-01-14T23:00:00.000Z");
  // Summer (CEST = UTC+2): 2026-07-15 00:00 Warsaw = 2026-07-14T22:00:00.000Z
  assert.equal(getWarsawDayStartIso(new Date("2026-07-15T12:00:00Z")), "2026-07-14T22:00:00.000Z");
  // Spring-forward day (2026-03-29): midnight is still CET (+01:00) -> 2026-03-28T23:00:00.000Z
  assert.equal(getWarsawDayStartIso(new Date("2026-03-29T12:00:00Z")), "2026-03-28T23:00:00.000Z");
  // Fall-back day (2026-10-25): midnight is still CEST (+02:00) -> 2026-10-24T22:00:00.000Z
  assert.equal(getWarsawDayStartIso(new Date("2026-10-25T12:00:00Z")), "2026-10-24T22:00:00.000Z");
  // 23:30 UTC in winter is already next day in Warsaw
  assert.equal(getWarsawDayKey(new Date("2026-01-15T23:30:00Z")), "2026-01-16");
});

test("NEW-04: budget persists across restarts, blocks above $5/day, and fails closed on corrupt state or DB error", async () => {
  const { dir, filePath } = makeTempBudgetFile("persist");
  try {
    const fixedNow = () => new Date("2026-12-27T12:00:00Z");
    const supabase = makeSupabaseMock({ drafts: [{ meta: { costUsd: 4.95 } }] });

    const b1 = createAgentBudget({ filePath, dailyLimitUsd: 5.0, now: fixedNow });
    const r1 = await b1.reserveCall({ supabase, estimatedPromptTokens: 1000, maxCompletionTokens: 500 });
    r1.settle({ prompt_tokens: 1000, completion_tokens: 2000 }); // 0.003 + 0.03 = 0.033 -> total 4.983

    // Simulate process restart with new budget instance reading persisted file
    const b2 = createAgentBudget({ filePath, dailyLimitUsd: 5.0, now: fixedNow });
    await assert.rejects(
      () => b2.reserveCall({ supabase: makeSupabaseMock(), estimatedPromptTokens: 5000, maxCompletionTokens: 500 }),
      BudgetExceededError
    );

    // Next Warsaw day resets budget
    const bNextDay = createAgentBudget({
      filePath,
      dailyLimitUsd: 5.0,
      now: () => new Date("2026-12-28T00:05:00Z"),
    });
    const rNext = await bNextDay.reserveCall({
      supabase: makeSupabaseMock(),
      estimatedPromptTokens: 500,
      maxCompletionTokens: 500,
    });
    rNext.releaseOnError();

    // Fail-closed when state file is corrupted
    fs.writeFileSync(filePath, "{not-valid-json");
    const bCorrupt = createAgentBudget({ filePath, dailyLimitUsd: 5.0, now: fixedNow });
    await assert.rejects(
      () => bCorrupt.reserveCall({ supabase: makeSupabaseMock(), estimatedPromptTokens: 100, maxCompletionTokens: 100 }),
      BudgetUnavailableError
    );

    // Fail-closed when Supabase hydration fails
    const { dir: dir2, filePath: filePath2 } = makeTempBudgetFile("db-fail");
    try {
      const bDbFail = createAgentBudget({ filePath: filePath2, dailyLimitUsd: 5.0, now: fixedNow });
      await assert.rejects(
        () =>
          bDbFail.reserveCall({
            supabase: makeSupabaseMock({ failDrafts: true }),
            estimatedPromptTokens: 100,
            maxCompletionTokens: 100,
          }),
        BudgetUnavailableError
      );
    } finally {
      fs.rmSync(dir2, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("NEW-04: llm enforces max_completion_tokens, maxRounds, and timeout using mocked OpenAI client", async () => {
  assert.ok(MAX_COMPLETION_TOKENS <= 1000);
  assert.ok(MAX_TOOL_ROUNDS <= 4);
  assert.ok(OPENAI_TIMEOUT_MS <= 60000);

  const { dir, filePath } = makeTempBudgetFile("llm-mock");
  try {
    const budget = createAgentBudget({ filePath, dailyLimitUsd: 5.0 });
    const seenPayloads = [];
    const seenOpts = [];
    const mockOpenai = {
      chat: {
        completions: {
          create: async (payload, opts) => {
            seenPayloads.push(payload);
            seenOpts.push(opts);
            return {
              choices: [{ message: { content: "Krótka odpowiedź z mocka.", tool_calls: null } }],
              usage: { prompt_tokens: 120, completion_tokens: 30 },
            };
          },
        },
      },
    };

    const res = await handleChat({
      supabase: makeSupabaseMock(),
      openai: mockOpenai,
      budget,
      messages: [{ role: "user", content: "Gdzie znajdę kursy?" }],
    });
    assert.equal(res.action, "reply");
    assert.equal(seenPayloads.length, 1);
    assert.equal(seenPayloads[0].max_completion_tokens, MAX_COMPLETION_TOKENS);
    assert.equal(seenOpts[0].timeout, OPENAI_TIMEOUT_MS);

    // Tool-call loop is capped at MAX_TOOL_ROUNDS
    let loopCalls = 0;
    const loopOpenai = {
      chat: {
        completions: {
          create: async () => {
            loopCalls++;
            return {
              choices: [
                {
                  message: {
                    content: null,
                    tool_calls: [
                      {
                        id: `tc_${loopCalls}`,
                        type: "function",
                        function: { name: "szukaj_faq", arguments: JSON.stringify({ zapytanie: "kurs" }) },
                      },
                    ],
                  },
                },
              ],
              usage: { prompt_tokens: 100, completion_tokens: 20 },
            };
          },
        },
      },
    };
    const loopRes = await handleInbound({
      supabase: makeSupabaseMock(),
      openai: loopOpenai,
      budget,
      fromEmail: "jan@example.com",
      subject: "Pytanie",
      text: "Pytanie o kurs",
      senderAuthenticated: false,
    });
    assert.equal(loopCalls, MAX_TOOL_ROUNDS);
    assert.equal(loopRes.action, "escalate");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("NEW-01, NEW-02, NEW-03, NEW-06: agent router webhook auth, lazy OpenAI 503, email auth gating, escalate queue & daily cap", async () => {
  const h = agentRouter._helpers;
  // NEW-06 helper checks
  assert.equal(h.extractSingleEmail("Jan Kowalski <Jan@Example.com>"), "jan@example.com");
  assert.equal(h.extractSingleEmail("a@b.pl, c@d.pl"), null);
  assert.equal(h.isInternalDomain("Bot <bot@ceea.org.pl>"), true);
  assert.equal(h.isInternalDomain("user@example.com"), false);
  assert.equal(h.sanitizeHeaderText("Temat\r\nBcc: evil@x.com"), "Temat Bcc: evil@x.com");
  assert.equal(h.isSenderAuthenticated({ dmarc: "pass" }), true);
  assert.equal(h.isSenderAuthenticated({ spf: "pass", dkim: "pass" }), true);
  assert.equal(h.isSenderAuthenticated({ spf: "pass", dkim: "fail" }), false);
  assert.equal(h.isSenderAuthenticated({}), false);

  // Bounded history validation
  const tooMany = Array.from({ length: h.MAX_CHAT_MESSAGES + 2 }, () => ({ role: "user", content: "hi" }));
  assert.equal(h.validMessages({ messages: tooMany }).length, h.MAX_CHAT_MESSAGES);
  const longMsg = [{ role: "user", content: "a".repeat(h.MAX_CHAT_MESSAGE_CHARS + 500) }];
  assert.equal(h.validMessages({ messages: longMsg })[0].content.length, h.MAX_CHAT_MESSAGE_CHARS);

  // HTTP tests via createAgentRouter with mocks (no real OpenAI, no live DB)
  const { dir, filePath } = makeTempBudgetFile("router");
  const prevSecret = process.env.AGENT_WEBHOOK_SECRET;
  const prevKey = process.env.OPENAI_API_KEY;
  try {
    delete process.env.AGENT_WEBHOOK_SECRET;
    delete process.env.OPENAI_API_KEY;

    const queuedMails = [];
    const budget = createAgentBudget({ filePath, dailyLimitUsd: 5.0, dailyEscalateLimit: 1 });
    const app = express();
    app.set("emailQueue", { enqueue: async (item) => queuedMails.push(item) });
    app.use(
      "/agent",
      agentRouter.createAgentRouter({
        supabase: makeSupabaseMock(),
        budget,
        getOpenAI: () => null,
        notify: async () => {},
      })
    );

    await withServer(app, async (base) => {
      // NEW-01: fail-closed 503 when AGENT_WEBHOOK_SECRET unset
      const r503 = await fetch(`${base}/agent/mail-inbound`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ from: "a@b.pl", subject: "Hi", text: "Hello" }),
      });
      assert.equal(r503.status, 503);

      // NEW-01: fail-closed 503 when secret too short
      process.env.AGENT_WEBHOOK_SECRET = "too-short";
      const rShort = await fetch(`${base}/agent/mail-inbound`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-agent-secret": "too-short" },
        body: JSON.stringify({ from: "a@b.pl", subject: "Hi", text: "Hello" }),
      });
      assert.equal(rShort.status, 503);

      // NEW-01: 401 when secret valid length but wrong token
      process.env.AGENT_WEBHOOK_SECRET = "s".repeat(40);
      const r401 = await fetch(`${base}/agent/mail-inbound`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-agent-secret": "x".repeat(40) },
        body: JSON.stringify({ from: "a@b.pl", subject: "Hi", text: "Hello" }),
      });
      assert.equal(r401.status, 401);

      // NEW-02: /chat returns 503 when OpenAI client unavailable
      const rChat = await fetch(`${base}/agent/chat`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ messages: [{ role: "user", content: "Cześć" }] }),
      });
      assert.equal(rChat.status, 503);

      // NEW-03: /escalate queues via emailQueue and enforces daily cap (limit = 1)
      const escPayload = {
        messages: [{ role: "user", content: "Proszę o kontakt" }],
        contact: "jan@example.com",
      };
      const rEsc1 = await fetch(`${base}/agent/escalate`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(escPayload),
      });
      assert.equal(rEsc1.status, 200);
      assert.equal(queuedMails.length, 1);

      const rEsc2 = await fetch(`${base}/agent/escalate`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(escPayload),
      });
      assert.equal(rEsc2.status, 429);
    });
  } finally {
    if (prevSecret === undefined) delete process.env.AGENT_WEBHOOK_SECRET;
    else process.env.AGENT_WEBHOOK_SECRET = prevSecret;
    if (prevKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = prevKey;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("NEW-02 & NEW-07: only visitor chat paths skip requireAdmin and production CORS excludes localhost", () => {
  const adminSrc = fs.readFileSync(path.join(__dirname, "../../routes/admin.js"), "utf8");
  assert.match(adminSrc, /VISITOR_CHAT_PATHS = new Set\(\["\/chat", "\/escalate", "\/transfer-file"\]\)/);
  assert.match(adminSrc, /router\.use\("\/agent",\s*adminOnly,\s*requireAdmin,\s*agentRouter\)/);

  const serverSrc = fs.readFileSync(path.join(__dirname, "../../server.js"), "utf8");
  assert.match(serverSrc, /NODE_ENV === "production"\s*\?\s*\[\]\s*:\s*\["http:\/\/localhost:8000"/);
  assert.match(serverSrc, /Cross-Origin-Resource-Policy", "cross-origin"/);
});
