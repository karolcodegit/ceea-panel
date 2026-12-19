/**
 * Outbound mail usage + Polpo Usage limits (from Polpo UI screenshots).
 *
 * Polpo REST has no live send-usage API (GET /me = storage only).
 * Sent count = shared Supabase email_daily_stats (panel EmailQueue + Cloud Functions).
 *
 * Limits (sekretariat@ceea.org.pl / ceea.org.pl — Polpo Usage):
 * - Mailbox: 50 new contacts / hour, 200 / rolling 24h
 * - Domain: 1000 new contacts / rolling 24h (later 2000 with account aging)
 * - Replies / internal @ceea.org.pl do not count like new contacts
 *
 * EMAIL_DAILY_LIMIT stays as panel throttle + display default for mailbox 24h
 * (should match POLPO_MAILBOX_DAY_LIMIT, typically 200).
 */
const POLPO_MAILBOX_HOUR_LIMIT = Number(process.env.POLPO_MAILBOX_HOUR_LIMIT || 50);
const POLPO_MAILBOX_DAY_LIMIT = Number(process.env.POLPO_MAILBOX_DAY_LIMIT || 200);
const POLPO_DOMAIN_DAY_LIMIT = Number(process.env.POLPO_DOMAIN_DAY_LIMIT || 1000);
const EMAIL_DAILY_LIMIT = Number(process.env.EMAIL_DAILY_LIMIT || POLPO_MAILBOX_DAY_LIMIT);

const POLPO_SEND_USAGE_UNAVAILABLE =
  "Polpo REST nie udostępnia bieżącego usage wysyłki (tylko limity z Usage + storage w GET /me).";

function polpoLimits() {
  return {
    mailboxHour: POLPO_MAILBOX_HOUR_LIMIT,
    mailboxDay: POLPO_MAILBOX_DAY_LIMIT,
    domainDay: POLPO_DOMAIN_DAY_LIMIT,
    mailbox: process.env.POLPO_MAIL_USER || "sekretariat@ceea.org.pl",
    domain: "ceea.org.pl",
    note:
      "Limity Polpo: new contacts. Odpowiedzi i maile wewnętrzne @ceea.org.pl liczą się inaczej.",
  };
}

function emptyUsage(overrides = {}) {
  const limit = EMAIL_DAILY_LIMIT;
  const limits = polpoLimits();
  return {
    sentToday: 0,
    limit,
    remaining: limit,
    source: "none",
    sourceLabel: "Brak danych",
    note: null,
    polpoAvailable: false,
    polpoReason: POLPO_SEND_USAGE_UNAVAILABLE,
    polpoLimits: limits,
    ...overrides,
  };
}

/** Explicit probe — Polpo has no live send-usage endpoint. */
async function getPolpoSendUsage() {
  return {
    available: false,
    reason: POLPO_SEND_USAGE_UNAVAILABLE,
  };
}

async function getSharedDailyStats(supabase) {
  const today = new Date().toISOString().slice(0, 10);
  const { data, error } = await supabase
    .from("email_daily_stats")
    .select("count")
    .eq("date", today)
    .limit(1);
  if (error) throw error;

  const sentToday = Number(data?.[0]?.count) || 0;
  // Display / remaining against Polpo mailbox 24h limit (aligned with EMAIL_DAILY_LIMIT).
  const limit = EMAIL_DAILY_LIMIT;
  const limits = polpoLimits();
  return {
    sentToday,
    limit,
    remaining: Math.max(0, limit - sentToday),
    source: "shared-email-daily-stats",
    sourceLabel: "Panel + Cloud Functions",
    note:
      `Licznik: email_daily_stats · limit skrzynki Polpo ${limits.mailboxDay}/24h (new contacts).`,
    polpoAvailable: false,
    polpoReason: POLPO_SEND_USAGE_UNAVAILABLE,
    polpoLimits: limits,
  };
}

/**
 * @param {{ supabase: import("@supabase/supabase-js").SupabaseClient }} opts
 */
async function getMailSendUsage({ supabase }) {
  const polpo = await getPolpoSendUsage();
  if (polpo.available) {
    const sentToday = Number(polpo.sentToday) || 0;
    const limit = Number(polpo.limit) || EMAIL_DAILY_LIMIT;
    return {
      sentToday,
      limit,
      remaining: Math.max(0, limit - sentToday),
      source: "polpo",
      sourceLabel: "Polpo Usage",
      note: null,
      polpoAvailable: true,
      polpoReason: null,
      polpoLimits: polpoLimits(),
    };
  }

  try {
    return await getSharedDailyStats(supabase);
  } catch (error) {
    return emptyUsage({
      source: "error",
      sourceLabel: "Błąd licznika",
      note: error.message || "Nie udało się odczytać email_daily_stats",
    });
  }
}

/** Increment shared daily counter (panel queue or Cloud Functions). Best-effort. */
async function bumpEmailDailyStats(supabase, { by = 1 } = {}) {
  const today = new Date().toISOString().slice(0, 10);
  const delta = Math.max(1, Number(by) || 1);
  const { data: existingRows, error: readError } = await supabase
    .from("email_daily_stats")
    .select("count")
    .eq("date", today)
    .limit(1);
  if (readError) throw readError;

  const existing = existingRows?.[0];
  if (existing) {
    const { error } = await supabase
      .from("email_daily_stats")
      .update({ count: (Number(existing.count) || 0) + delta })
      .eq("date", today);
    if (error) throw error;
  } else {
    const { error } = await supabase
      .from("email_daily_stats")
      .insert({ date: today, count: delta });
    if (error) throw error;
  }
}

module.exports = {
  EMAIL_DAILY_LIMIT,
  POLPO_MAILBOX_HOUR_LIMIT,
  POLPO_MAILBOX_DAY_LIMIT,
  POLPO_DOMAIN_DAY_LIMIT,
  polpoLimits,
  getPolpoSendUsage,
  getMailSendUsage,
  bumpEmailDailyStats,
  POLPO_SEND_USAGE_UNAVAILABLE,
};
