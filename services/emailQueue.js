// services/emailQueue.js — kolejka wysyłki maili (tick 45 s; hard caps: hour + day)
// Transport: services/mailer.js (Polpo Mail SMTP only).
// Schemat bez zmian: email_queue (recipient_email, subject, body_html, body_text, status,
// attempts, scheduled_at, error_message, sent_at), email_logs, email_daily_stats.
//
// POPRAWKA: zapytania na email_daily_stats używają .limit(1) zamiast .single() —
// pusty wynik daje 200 + [], a nie 406 (PostgREST zwraca 406 dla pojedynczego
// selecta bez wierszy), więc logi Supabase przestają pokazywać false-warnings.
const { sendMail: defaultSendMail } = require("./mailer");
const { isMissingSchemaError } = require("./auditLog");
const {
  bumpEmailDailyStats: defaultBumpEmailDailyStats,
  EMAIL_DAILY_LIMIT,
  POLPO_MAILBOX_HOUR_LIMIT,
} = require("./mailUsage");

const DAILY_LIMIT = EMAIL_DAILY_LIMIT;
const HOURLY_LIMIT = POLPO_MAILBOX_HOUR_LIMIT;
/** Tick interval; hard caps below enforce Polpo mailbox 50/h + 200/day. */
const DELAY_MS = 45000;
/** Lease duration used to atomically claim an email_queue row across instances. */
const CLAIM_LEASE_MS = 2 * 60 * 1000;
const RUNTIME_STATE_COOLDOWN_KEY = "email_queue_cooldown";
let runtimeStateFallbackWarned = false;

const MINUTE_MS = 60 * 1000;
const HOURLY_WINDOW_MS = 60 * MINUTE_MS;
const HOURLY_BUFFER_MS = 60 * 1000; // +1 min safety margin past Polpo's rolling 60 min window
const DAILY_WINDOW_MS = 24 * 60 * MINUTE_MS;

const MAX_RATE_LIMIT_ATTEMPTS = 24;
const MAX_TRANSIENT_ATTEMPTS = 5;
const MAX_PERMANENT_ATTEMPTS = 1;

const UNKNOWN_HOURLY_BACKOFF_MS = [15 * MINUTE_MS, 30 * MINUTE_MS, 61 * MINUTE_MS];
const UNKNOWN_DAILY_BACKOFF_MS = [60 * MINUTE_MS, 120 * MINUTE_MS, 240 * MINUTE_MS];

const ACTIVITY_COLUMNS =
  "id, recipient_email, recipient_name, subject, template_key, status, attempts, error_message, created_at, scheduled_at, sent_at";

function classifySendError(err) {
  const responseCode = Number(err?.responseCode) || null;
  const text = [err?.message, err?.response, err?.code].filter(Boolean).join(" ");

  if (
    /daily\s+sending\s+limit|in\s+the\s+last\s+24\s*h|rolling\s+24|per\s+day|24\s*hours/i.test(text)
  ) {
    return "daily_limit";
  }

  if (
    /hourly\s+sending\s+limit|in\s+the\s+last\s+hour|per\s+hour|new\s+contacts.*hour/i.test(text) ||
    ((responseCode === 451 || /\b451\b|4\.7\.1/.test(text)) &&
      /limit|quota|rate|too\s+many|try\s+again\s+later|new\s+contacts/i.test(text))
  ) {
    return "hourly_limit";
  }

  if (
    (responseCode !== null && responseCode >= 500 && responseCode < 600) ||
    err?.code === "EAUTH" ||
    /brak\s+polpo_mail_token/i.test(text) ||
    (/\b5\d\d\b/.test(text) && !/\b451\b/.test(text))
  ) {
    return "permanent";
  }

  return "transient";
}

function computeRetryDelayMs({ kind, attempts, consecutiveRateLimitHits = 1, oldestSentAt = null, nowMs = Date.now() }) {
  if (kind === "permanent") return null;

  if (kind === "hourly_limit") {
    const hitIndex = Math.max(0, Number(consecutiveRateLimitHits) - 1);
    const minWaitMs =
      hitIndex === 0
        ? 5 * MINUTE_MS
        : hitIndex === 1
        ? 15 * MINUTE_MS
        : hitIndex === 2
        ? 30 * MINUTE_MS
        : 61 * MINUTE_MS;
    const maxWaitMs = 65 * MINUTE_MS;

    if (oldestSentAt) {
      const oldestMs = Date.parse(oldestSentAt);
      if (Number.isFinite(oldestMs)) {
        const windowOpensMs = oldestMs + HOURLY_WINDOW_MS + HOURLY_BUFFER_MS;
        const delta = windowOpensMs - nowMs;
        return Math.min(maxWaitMs, Math.max(minWaitMs, delta));
      }
    }

    return UNKNOWN_HOURLY_BACKOFF_MS[Math.min(hitIndex, UNKNOWN_HOURLY_BACKOFF_MS.length - 1)];
  }

  if (kind === "daily_limit") {
    const hitIndex = Math.max(0, Number(consecutiveRateLimitHits) - 1);
    const fallbackMs =
      UNKNOWN_DAILY_BACKOFF_MS[Math.min(hitIndex, UNKNOWN_DAILY_BACKOFF_MS.length - 1)];
    if (oldestSentAt) {
      const oldestMs = Date.parse(oldestSentAt);
      if (Number.isFinite(oldestMs)) {
        const windowOpensMs = oldestMs + DAILY_WINDOW_MS + 5 * MINUTE_MS;
        const delta = windowOpensMs - nowMs;
        if (delta > 0) {
          return Math.min(DAILY_WINDOW_MS + 5 * MINUTE_MS, Math.max(60 * MINUTE_MS, delta));
        }
      }
    }
    return fallbackMs;
  }

  const safeAttempts = Math.max(1, Number(attempts) || 1);
  return Math.pow(2, safeAttempts) * MINUTE_MS;
}

/**
 * Fetches activity for the Mail page:
 * - ALL unsent messages that have an error (`failed`, `error`, or `pending` with `error_message`)
 * - ONLY the `sentLimit` (default 10) most recently sent messages
 */
async function getRecentActivity(supabase, { sentLimit = 10 } = {}) {
  const safeSentLimit = Math.max(1, Number(sentLimit) || 10);

  const [errorsRes, sentRes] = await Promise.all([
    supabase
      .from("email_queue")
      .select(ACTIVITY_COLUMNS)
      .neq("status", "sent")
      .or("status.eq.failed,status.eq.error,error_message.not.is.null")
      .order("created_at", { ascending: false }),
    supabase
      .from("email_queue")
      .select(ACTIVITY_COLUMNS)
      .eq("status", "sent")
      .order("sent_at", { ascending: false, nullsFirst: false })
      .order("created_at", { ascending: false })
      .limit(safeSentLimit),
  ]);

  if (errorsRes.error) throw errorsRes.error;
  if (sentRes.error) throw sentRes.error;

  const errorItems = (errorsRes.data || []).map((row) => ({
    ...row,
    hasError: true,
    isAutoRetrying: row.status === "pending",
    canRetry: row.status !== "sent",
    activityAt: row.created_at,
  }));

  const sentItems = (sentRes.data || []).map((row) => ({
    ...row,
    hasError: false,
    isAutoRetrying: false,
    canRetry: false,
    activityAt: row.sent_at || row.created_at,
  }));

  return {
    items: [...errorItems, ...sentItems],
    errorItems,
    sentItems,
    errorCount: errorItems.length,
    sentCount: sentItems.length,
    sentLimit: safeSentLimit,
  };
}

class EmailQueue {
  constructor(supabase, options = {}) {
    this.supabase = supabase;
    this.sendMail = options.sendMail || defaultSendMail;
    this.bumpEmailDailyStats = options.bumpEmailDailyStats || defaultBumpEmailDailyStats;
    this.now = options.now || (() => Date.now());
    this.dailyLimit = Number(options.dailyLimit || DAILY_LIMIT);
    this.hourlyLimit = Number(options.hourlyLimit || HOURLY_LIMIT);
    this.delayMs = Number(options.delayMs || DELAY_MS);

    this.processing = false;
    this.cooldownUntil = null;
    this.cooldownReason = null;
    this.consecutiveRateLimitHits = 0;
    this.runtimeStateSupported = true;
    // Tracks messages already delivered by SMTP whose DB status='sent' write failed,
    // preventing duplicate resend loops while retrying DB persistence on subsequent ticks.
    this.sentPendingPersist = new Map();

    this.timer =
      options.startTimer === false
        ? null
        : setInterval(() => this.process(), this.delayMs);
  }

  _disableRuntimeState(reason) {
    this.runtimeStateSupported = false;
    if (!runtimeStateFallbackWarned && reason) {
      runtimeStateFallbackWarned = true;
      console.warn(
        "[EmailQueue] Tabela public.runtime_state niedostępna — cooldown działa lokalnie w procesie. Zastosuj supabase/migrations/20261227_03_shared_runtime_state.sql."
      );
    }
  }

  async syncSharedCooldown(nowMs = this.now()) {
    if (!this.runtimeStateSupported || !this.supabase || typeof this.supabase.from !== "function") {
      return;
    }
    try {
      const { data, error } = await this.supabase
        .from("runtime_state")
        .select("value")
        .eq("key", RUNTIME_STATE_COOLDOWN_KEY)
        .limit(1);
      if (error) {
        if (isMissingSchemaError(error)) this._disableRuntimeState(true);
        return;
      }
      const val = data?.[0]?.value;
      if (!val || typeof val !== "object") return;
      const dbUntil = Number(val.cooldownUntil);
      if (Number.isFinite(dbUntil) && dbUntil > nowMs) {
        if (!this.cooldownUntil || dbUntil > this.cooldownUntil) {
          this.cooldownUntil = dbUntil;
          this.cooldownReason = typeof val.cooldownReason === "string" ? val.cooldownReason : this.cooldownReason;
        }
        const dbHits = Number(val.consecutiveRateLimitHits);
        if (Number.isFinite(dbHits) && dbHits > this.consecutiveRateLimitHits) {
          this.consecutiveRateLimitHits = dbHits;
        }
      }
    } catch (err) {
      if (err instanceof TypeError) {
        this._disableRuntimeState(false);
      }
    }
  }

  async persistSharedCooldown() {
    if (!this.runtimeStateSupported || !this.supabase || typeof this.supabase.from !== "function") {
      return;
    }
    try {
      const payload = {
        key: RUNTIME_STATE_COOLDOWN_KEY,
        value: {
          cooldownUntil: this.cooldownUntil,
          cooldownReason: this.cooldownReason,
          consecutiveRateLimitHits: this.consecutiveRateLimitHits,
        },
        updated_at: new Date(this.now()).toISOString(),
      };
      const table = this.supabase.from("runtime_state");
      const { error } =
        typeof table.upsert === "function"
          ? await table.upsert(payload, { onConflict: "key" })
          : await table.update({ value: payload.value, updated_at: payload.updated_at }).eq("key", RUNTIME_STATE_COOLDOWN_KEY);
      if (error && isMissingSchemaError(error)) {
        this._disableRuntimeState(true);
      }
    } catch (err) {
      if (err instanceof TypeError) {
        this._disableRuntimeState(false);
      }
    }
  }

  getCooldownState() {
    const nowMs = this.now();
    if (this.cooldownUntil && this.cooldownUntil > nowMs) {
      return {
        active: true,
        until: new Date(this.cooldownUntil).toISOString(),
        reason: this.cooldownReason,
      };
    }
    return { active: false, until: null, reason: null };
  }

  async enqueue({ recipientEmail, recipientName, subject, html, text, courseId, templateKey }) {
    const nowIso = new Date(this.now()).toISOString();
    const { data, error } = await this.supabase
      .from("email_queue")
      .insert({
        recipient_email: recipientEmail,
        recipient_name: recipientName,
        subject,
        body_html: html,
        body_text: text,
        course_id: courseId,
        template_key: templateKey,
        status: "pending",
        scheduled_at: nowIso,
      })
      .select("id");

    if (error) throw error;
    if (!data || !data[0]) {
      throw new Error("Nie udało się zapisać wiadomości w kolejce email_queue.");
    }
    return data[0].id;
  }

  async getDailyCount() {
    const today = new Date(this.now()).toISOString().split("T")[0];
    const { data, error } = await this.supabase
      .from("email_daily_stats")
      .select("count")
      .eq("date", today)
      .limit(1);

    if (error) throw error;
    return data?.[0]?.count ?? 0;
  }

  /** Sent via this queue in the last rolling hour (Polpo mailbox 50/h). */
  async getHourlyCount() {
    const since = new Date(this.now() - HOURLY_WINDOW_MS).toISOString();
    const { count, error } = await this.supabase
      .from("email_queue")
      .select("id", { count: "exact", head: true })
      .eq("status", "sent")
      .gte("sent_at", since);
    if (error) throw error;
    return count || 0;
  }

  async getOldestSentInWindow(windowMs) {
    const since = new Date(this.now() - windowMs).toISOString();
    const { data, error } = await this.supabase
      .from("email_queue")
      .select("sent_at")
      .eq("status", "sent")
      .gte("sent_at", since)
      .order("sent_at", { ascending: true })
      .limit(1);
    if (error) throw error;
    return data?.[0]?.sent_at || null;
  }

  async getRecentActivity({ sentLimit = 10 } = {}) {
    return getRecentActivity(this.supabase, { sentLimit });
  }

  async retryMessage(id) {
    const queueId = Number(id);
    if (!Number.isInteger(queueId) || queueId <= 0) {
      return { ok: false, error: "Nieprawidłowe ID wiadomości." };
    }

    const { data: rows, error: fetchError } = await this.supabase
      .from("email_queue")
      .select("id, status, error_message, scheduled_at")
      .eq("id", queueId)
      .limit(1);
    if (fetchError) throw fetchError;

    const row = rows?.[0];
    if (!row) {
      return { ok: false, error: "Nie znaleziono wiadomości w kolejce." };
    }
    if (row.status === "sent") {
      return { ok: false, error: "Ta wiadomość została już wysłana." };
    }

    const cooldown = this.getCooldownState();
    const scheduledAt = cooldown.active
      ? cooldown.until
      : new Date(this.now()).toISOString();

    // Keep error_message intact so the failure remains visible until sendMail() succeeds.
    const { error: updateError } = await this.supabase
      .from("email_queue")
      .update({
        status: "pending",
        attempts: 0,
        scheduled_at: scheduledAt,
      })
      .eq("id", queueId)
      .neq("status", "sent");
    if (updateError) throw updateError;

    if (!cooldown.active) {
      void this.process();
    }

    return {
      ok: true,
      id: queueId,
      scheduledAt,
      waitingForLimit: cooldown.active,
      cooldownReason: cooldown.reason,
    };
  }

  async retryAllFailed() {
    const { data: rows, error: fetchError } = await this.supabase
      .from("email_queue")
      .select("id")
      .neq("status", "sent")
      .or("status.eq.failed,status.eq.error,error_message.not.is.null");
    if (fetchError) throw fetchError;

    const ids = (rows || []).map((r) => r.id).filter(Boolean);
    if (!ids.length) {
      return { ok: true, count: 0, scheduledAt: null, waitingForLimit: false, cooldownReason: null };
    }

    const cooldown = this.getCooldownState();
    const scheduledAt = cooldown.active
      ? cooldown.until
      : new Date(this.now()).toISOString();

    const { error: updateError } = await this.supabase
      .from("email_queue")
      .update({
        status: "pending",
        attempts: 0,
        scheduled_at: scheduledAt,
      })
      .in("id", ids)
      .neq("status", "sent");
    if (updateError) throw updateError;

    if (!cooldown.active) {
      void this.process();
    }

    return {
      ok: true,
      count: ids.length,
      scheduledAt,
      waitingForLimit: cooldown.active,
      cooldownReason: cooldown.reason,
    };
  }

  async flushSentPendingPersist() {
    for (const [id, meta] of this.sentPendingPersist.entries()) {
      const { error: persistErr } = await this.supabase
        .from("email_queue")
        .update({ status: "sent", sent_at: meta.sentAt, error_message: null })
        .eq("id", id);

      if (persistErr) {
        console.error(
          `[EmailQueue] Ponowny zapis statusu 'sent' dla wiadomości #${id} nie powiódł się:`,
          persistErr.message
        );
        continue;
      }

      this.sentPendingPersist.delete(id);

      try {
        await this.bumpEmailDailyStats(this.supabase);
      } catch (bumpErr) {
        console.error("[EmailQueue] bumpEmailDailyStats:", bumpErr.message);
      }

      const { error: logErr } = await this.supabase.from("email_logs").insert({
        queue_id: id,
        recipient_email: meta.recipientEmail,
        status: "sent",
        message: "OK",
      });
      if (logErr) {
        console.error(`[EmailQueue] Błąd zapisu email_logs (sent) dla #${id}:`, logErr.message);
      }
    }
  }

  async process() {
    if (this.processing) return;
    this.processing = true;

    let mail = null;
    let mailSent = false;

    try {
      await this.flushSentPendingPersist();

      const nowMs = this.now();
      await this.syncSharedCooldown(nowMs);
      if (this.cooldownUntil && nowMs < this.cooldownUntil) {
        return;
      }
      if (this.cooldownUntil && nowMs >= this.cooldownUntil) {
        this.cooldownUntil = null;
        this.cooldownReason = null;
        await this.persistSharedCooldown();
      }

      const daily = await this.getDailyCount();
      if (daily >= this.dailyLimit) {
        const nextUtcMidnight = Date.UTC(
          new Date(nowMs).getUTCFullYear(),
          new Date(nowMs).getUTCMonth(),
          new Date(nowMs).getUTCDate() + 1,
          0,
          1,
          0
        );
        this.cooldownUntil = Math.max(nowMs + 15 * MINUTE_MS, nextUtcMidnight);
        this.cooldownReason = `Limit dzienny osiągnięty (${this.dailyLimit}/24h) — wznowienie automatyczne`;
        await this.persistSharedCooldown();
        console.log(`[EmailQueue] Limit dzienny osiągnięty (${this.dailyLimit})`);
        return;
      }

      const hourly = await this.getHourlyCount();
      if (hourly >= this.hourlyLimit) {
        const oldestSentAt = await this.getOldestSentInWindow(HOURLY_WINDOW_MS).catch(() => null);
        const waitMs = computeRetryDelayMs({
          kind: "hourly_limit",
          attempts: 1,
          consecutiveRateLimitHits: 1,
          oldestSentAt,
          nowMs,
        });
        this.cooldownUntil = nowMs + waitMs;
        this.cooldownReason = `Limit godzinowy Polpo (${this.hourlyLimit}/h) — wznowienie automatyczne`;
        await this.persistSharedCooldown();
        console.log(
          `[EmailQueue] Limit godzinowy osiągnięty (${this.hourlyLimit}/h) — pauza do ${new Date(this.cooldownUntil).toISOString()}`
        );
        return;
      }

      const nowIso = new Date(nowMs).toISOString();
      const { data: rows, error: fetchErr } = await this.supabase
        .from("email_queue")
        .select("*")
        .eq("status", "pending")
        .lte("scheduled_at", nowIso)
        .order("scheduled_at", { ascending: true })
        .order("created_at", { ascending: true })
        .limit(1);

      if (fetchErr) throw fetchErr;
      if (!rows || rows.length === 0) {
        if (this.sentPendingPersist.size > 0) {
          return { ok: false, persisted: false, alreadySent: true };
        }
        return;
      }

      const candidate = rows[0];
      if (this.sentPendingPersist.has(candidate.id)) {
        console.error(
          `[EmailQueue] Pomijam ponowną wysyłkę #${candidate.id} — wiadomość już wysłana, oczekiwanie na zapis statusu 'sent'.`
        );
        return { ok: false, persisted: false, alreadySent: true };
      }

      // INF-01: Atomowe przejęcie wiersza (lease na scheduled_at) — dwie instancje
      // nie wyślą jednocześnie tej samej wiadomości z email_queue.
      const leaseUntilIso = new Date(nowMs + CLAIM_LEASE_MS).toISOString();
      const { data: claimedRows, error: claimErr } = await this.supabase
        .from("email_queue")
        .update({ scheduled_at: leaseUntilIso })
        .eq("id", candidate.id)
        .eq("status", "pending")
        .eq("scheduled_at", candidate.scheduled_at)
        .select("id");

      if (claimErr) throw claimErr;
      if (!claimedRows || claimedRows.length === 0) {
        return { ok: false, contended: true };
      }

      mail = candidate;

      // ── TRANSPORT przez mailer.js (Polpo Mail SMTP) ──
      await this.sendMail({
        to: mail.recipient_email,
        toName: mail.recipient_name,
        subject: mail.subject,
        text: mail.body_text,
        html: mail.body_html,
      });
      mailSent = true;

      this.consecutiveRateLimitHits = 0;
      this.cooldownUntil = null;
      this.cooldownReason = null;
      await this.persistSharedCooldown();

      const sentAt = new Date(this.now()).toISOString();
      const { error: sentUpdateErr } = await this.supabase
        .from("email_queue")
        .update({ status: "sent", sent_at: sentAt, error_message: null })
        .eq("id", mail.id);

      if (sentUpdateErr) {
        this.sentPendingPersist.set(mail.id, {
          sentAt,
          recipientEmail: mail.recipient_email,
        });
        console.error(
          `[EmailQueue] Błąd zapisu statusu 'sent' dla #${mail.id} (wstrzymano ponowną wysyłkę):`,
          sentUpdateErr.message
        );
        return { ok: false, persisted: false, error: sentUpdateErr };
      }

      try {
        await this.bumpEmailDailyStats(this.supabase);
      } catch (bumpErr) {
        console.error("[EmailQueue] bumpEmailDailyStats:", bumpErr.message);
      }

      const { error: logErr } = await this.supabase.from("email_logs").insert({
        queue_id: mail.id,
        recipient_email: mail.recipient_email,
        status: "sent",
        message: "OK",
      });
      if (logErr) {
        console.error(`[EmailQueue] Błąd zapisu email_logs (sent) dla #${mail.id}:`, logErr.message);
      }

      console.log(`[EmailQueue] Wysłano do ${mail.recipient_email}`);

    } catch (err) {
      console.error("[EmailQueue] Błąd:", err.message);
      if (mail && !mailSent) {
        const nowMs = this.now();
        const kind = classifySendError(err);
        const attempts = (mail.attempts || 0) + 1;

        let maxAttempts = MAX_TRANSIENT_ATTEMPTS;
        if (kind === "hourly_limit" || kind === "daily_limit") {
          maxAttempts = MAX_RATE_LIMIT_ATTEMPTS;
          this.consecutiveRateLimitHits += 1;
        } else if (kind === "permanent") {
          maxAttempts = MAX_PERMANENT_ATTEMPTS;
        }

        const willRetry = attempts < maxAttempts;
        const status = willRetry ? "pending" : "failed";

        let nextAt = mail.scheduled_at;
        if (willRetry) {
          let oldestSentAt = null;
          if (kind === "hourly_limit") {
            oldestSentAt = await this.getOldestSentInWindow(HOURLY_WINDOW_MS).catch(() => null);
          } else if (kind === "daily_limit") {
            oldestSentAt = await this.getOldestSentInWindow(DAILY_WINDOW_MS).catch(() => null);
          }

          const delayMs = computeRetryDelayMs({
            kind,
            attempts,
            consecutiveRateLimitHits: this.consecutiveRateLimitHits || 1,
            oldestSentAt,
            nowMs,
          });
          const nextMs = nowMs + delayMs;
          nextAt = new Date(nextMs).toISOString();

          if (kind === "hourly_limit" || kind === "daily_limit") {
            this.cooldownUntil = nextMs;
            this.cooldownReason =
              kind === "hourly_limit"
                ? "Limit godzinowy Polpo (451) — automatyczne ponowienie po zwolnieniu okna"
                : "Limit dzienny Polpo — automatyczne ponowienie po zwolnieniu okna";
            await this.persistSharedCooldown();
          }
        }

        const { error: failUpdateErr } = await this.supabase
          .from("email_queue")
          .update({
            attempts,
            status,
            error_message: err.message,
            scheduled_at: nextAt,
          })
          .eq("id", mail.id);
        if (failUpdateErr) {
          console.error(
            `[EmailQueue] Błąd zapisu statusu '${status}' dla wiadomości #${mail.id}:`,
            failUpdateErr.message
          );
        }

        const { error: failLogErr } = await this.supabase.from("email_logs").insert({
          queue_id: mail.id,
          recipient_email: mail.recipient_email,
          status,
          message: err.message,
        });
        if (failLogErr) {
          console.error(
            `[EmailQueue] Błąd zapisu email_logs (${status}) dla wiadomości #${mail.id}:`,
            failLogErr.message
          );
        }
      }
    } finally {
      this.processing = false;
    }
  }

  async getStats() {
    const [{ count: pendingCount }, { count: errorCount }, { count: permanentlyFailedCount }] =
      await Promise.all([
        this.supabase
          .from("email_queue")
          .select("*", { count: "exact", head: true })
          .eq("status", "pending"),
        this.supabase
          .from("email_queue")
          .select("*", { count: "exact", head: true })
          .neq("status", "sent")
          .or("status.eq.failed,status.eq.error,error_message.not.is.null"),
        this.supabase
          .from("email_queue")
          .select("*", { count: "exact", head: true })
          .eq("status", "failed"),
      ]);

    const today = new Date(this.now()).toISOString().split("T")[0];
    const { data: dailyRows } = await this.supabase
      .from("email_daily_stats")
      .select("count")
      .eq("date", today)
      .limit(1);

    await this.syncSharedCooldown(this.now());
    const cooldown = this.getCooldownState();

    return {
      pending: pendingCount || 0,
      failed: errorCount || 0,
      permanentlyFailed: permanentlyFailedCount || 0,
      retrying: Math.max(0, (errorCount || 0) - (permanentlyFailedCount || 0)),
      sentToday: dailyRows?.[0]?.count || 0,
      limit: this.dailyLimit,
      cooldownUntil: cooldown.until,
      cooldownReason: cooldown.reason,
    };
  }

  stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}

EmailQueue.classifySendError = classifySendError;
EmailQueue.computeRetryDelayMs = computeRetryDelayMs;
EmailQueue.getRecentActivity = getRecentActivity;
EmailQueue.CONSTANTS = {
  DELAY_MS,
  HOURLY_WINDOW_MS,
  HOURLY_BUFFER_MS,
  DAILY_WINDOW_MS,
  MAX_RATE_LIMIT_ATTEMPTS,
  MAX_TRANSIENT_ATTEMPTS,
  MAX_PERMANENT_ATTEMPTS,
  DAILY_LIMIT,
  HOURLY_LIMIT,
};

module.exports = EmailQueue;
