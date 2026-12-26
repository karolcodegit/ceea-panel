const test = require("node:test");
const assert = require("node:assert/strict");
const EmailQueue = require("../emailQueue");

const { classifySendError, computeRetryDelayMs, getRecentActivity, CONSTANTS } = EmailQueue;

const POLPO_451_MESSAGE =
  "Message failed: 451 4.7.1 Hourly sending limit reached: this mailbox has written to 50 of 50 new contacts (people outside your organisation who haven't written to ceea.org.pl) in the last hour. The message was not sent; try again later.";

function createMockSupabase(initial = {}) {
  const db = {
    email_queue: (initial.email_queue || []).map((r) => ({ ...r })),
    email_logs: (initial.email_logs || []).map((r) => ({ ...r })),
    email_daily_stats: (initial.email_daily_stats || []).map((r) => ({ ...r })),
  };
  let nextQueueId = db.email_queue.reduce((m, r) => Math.max(m, r.id || 0), 0) + 1;
  let nextLogId = db.email_logs.reduce((m, r) => Math.max(m, r.id || 0), 0) + 1;

  function matchesOrClause(row, expr) {
    const parts = expr.split(",").map((s) => s.trim());
    return parts.some((part) => {
      const mEq = part.match(/^(\w+)\.eq\.(.+)$/);
      if (mEq) return String(row[mEq[1]]) === mEq[2];
      const mNotNull = part.match(/^(\w+)\.not\.is\.null$/);
      if (mNotNull) return row[mNotNull[1]] !== null && row[mNotNull[1]] !== undefined;
      return false;
    });
  }

  function makeQuery(table) {
    const state = {
      op: "select",
      selectOpts: null,
      payload: null,
      filters: [],
      orders: [],
      limitVal: null,
    };

    const run = () => {
      const rows = db[table];
      const filtered = rows.filter((row) => state.filters.every((fn) => fn(row)));

      if (state.op === "insert") {
        const items = Array.isArray(state.payload) ? state.payload : [state.payload];
        const inserted = items.map((item) => {
          const copy = { ...item };
          if (table === "email_queue" && copy.id == null) copy.id = nextQueueId++;
          if (table === "email_logs" && copy.id == null) copy.id = nextLogId++;
          rows.push(copy);
          return { ...copy };
        });
        return { data: inserted, error: null };
      }

      if (state.op === "update") {
        filtered.forEach((row) => Object.assign(row, state.payload));
        return { data: filtered.map((r) => ({ ...r })), error: null };
      }

      const sorted = [...filtered];
      if (state.orders.length) {
        sorted.sort((a, b) => {
          for (const { col, ascending, nullsFirst } of state.orders) {
            const av = a[col];
            const bv = b[col];
            if (av == null && bv == null) continue;
            if (av == null) return nullsFirst ? -1 : 1;
            if (bv == null) return nullsFirst ? 1 : -1;
            if (av === bv) continue;
            const cmp = av < bv ? -1 : 1;
            return ascending ? cmp : -cmp;
          }
          return 0;
        });
      }

      if (state.selectOpts?.head) {
        return { count: sorted.length, data: null, error: null };
      }

      const sliced = state.limitVal != null ? sorted.slice(0, state.limitVal) : sorted;
      return { data: sliced.map((r) => ({ ...r })), count: sorted.length, error: null };
    };

    const api = {
      select(_cols, opts) {
        if (state.op !== "insert" && state.op !== "update") state.op = "select";
        state.selectOpts = opts || null;
        return api;
      },
      insert(payload) {
        state.op = "insert";
        state.payload = payload;
        return api;
      },
      update(payload) {
        state.op = "update";
        state.payload = payload;
        return api;
      },
      eq(col, val) {
        state.filters.push((r) => r[col] === val);
        return api;
      },
      neq(col, val) {
        state.filters.push((r) => r[col] !== val);
        return api;
      },
      in(col, vals) {
        const set = new Set(vals);
        state.filters.push((r) => set.has(r[col]));
        return api;
      },
      gte(col, val) {
        state.filters.push((r) => r[col] != null && r[col] >= val);
        return api;
      },
      lte(col, val) {
        state.filters.push((r) => r[col] != null && r[col] <= val);
        return api;
      },
      or(expr) {
        state.filters.push((r) => matchesOrClause(r, expr));
        return api;
      },
      order(col, opts = {}) {
        state.orders.push({
          col,
          ascending: opts.ascending !== false,
          nullsFirst: opts.nullsFirst === true,
        });
        return api;
      },
      limit(n) {
        state.limitVal = n;
        return api;
      },
      then(resolve, reject) {
        try {
          resolve(run());
        } catch (err) {
          reject(err);
        }
      },
    };
    return api;
  }

  return {
    db,
    from(table) {
      return makeQuery(table);
    },
  };
}

test("classifySendError rozpoznaje limit godzinowy 451 Polpo, limit dzienny, błędy stałe i przejściowe", () => {
  assert.equal(classifySendError({ responseCode: 451, message: POLPO_451_MESSAGE }), "hourly_limit");
  assert.equal(classifySendError(new Error(POLPO_451_MESSAGE)), "hourly_limit");
  assert.equal(
    classifySendError(new Error("451 Daily sending limit reached (200 in the last 24 hours)")),
    "daily_limit"
  );
  assert.equal(classifySendError({ responseCode: 550, message: "550 5.1.1 User unknown" }), "permanent");
  assert.equal(classifySendError({ code: "EAUTH", message: "Invalid login" }), "permanent");
  assert.equal(classifySendError({ code: "ETIMEDOUT", message: "Connection timeout" }), "transient");
});

test("computeRetryDelayMs dla 451 czeka do otwarcia okna godzinowego zamiast krótkiej pętli", () => {
  const nowMs = Date.parse("2026-12-26T16:00:00.000Z");
  const oldestSentAt = "2026-12-26T15:25:00.000Z"; // 35 min temu → slot otworzy się za 26 min (+1 min bufor)
  const delay = computeRetryDelayMs({
    kind: "hourly_limit",
    attempts: 1,
    consecutiveRateLimitHits: 1,
    oldestSentAt,
    nowMs,
  });
  assert.equal(delay, 26 * 60 * 1000);

  // Bez lokalnych wysyłek w ostatniej godzinie: 15m -> 30m -> 61m
  assert.equal(
    computeRetryDelayMs({ kind: "hourly_limit", attempts: 1, consecutiveRateLimitHits: 1, nowMs }),
    15 * 60 * 1000
  );
  assert.equal(
    computeRetryDelayMs({ kind: "hourly_limit", attempts: 2, consecutiveRateLimitHits: 2, nowMs }),
    30 * 60 * 1000
  );
  assert.equal(
    computeRetryDelayMs({ kind: "hourly_limit", attempts: 3, consecutiveRateLimitHits: 3, nowMs }),
    61 * 60 * 1000
  );
});

test("EmailQueue na 451 zatrzymuje kolejkę do otwarcia okna, zachowuje błąd i wznawia automatycznie", async () => {
  let nowMs = Date.parse("2026-12-26T16:00:00.000Z");
  const supabase = createMockSupabase({
    email_queue: [
      {
        id: 1,
        recipient_email: "sent@example.com",
        subject: "Earlier",
        status: "sent",
        attempts: 0,
        error_message: null,
        created_at: "2026-12-26T15:20:00.000Z",
        scheduled_at: "2026-12-26T15:20:00.000Z",
        sent_at: "2026-12-26T15:20:00.000Z",
      },
      {
        id: 2,
        recipient_email: "u1@example.com",
        recipient_name: "Jan",
        subject: "Materiały",
        body_html: "<p>Hi</p>",
        body_text: "Hi",
        status: "pending",
        attempts: 0,
        error_message: null,
        created_at: "2026-12-26T15:59:00.000Z",
        scheduled_at: "2026-12-26T15:59:00.000Z",
        sent_at: null,
      },
      {
        id: 3,
        recipient_email: "u2@example.com",
        recipient_name: "Anna",
        subject: "Materiały",
        body_html: "<p>Hi</p>",
        body_text: "Hi",
        status: "pending",
        attempts: 0,
        error_message: null,
        created_at: "2026-12-26T15:59:05.000Z",
        scheduled_at: "2026-12-26T15:59:05.000Z",
        sent_at: null,
      },
    ],
  });

  let sendCalls = 0;
  let shouldFail451 = true;

  const queue = new EmailQueue(supabase, {
    startTimer: false,
    now: () => nowMs,
    bumpEmailDailyStats: async () => {},
    sendMail: async () => {
      sendCalls++;
      if (shouldFail451) {
        const err = new Error(POLPO_451_MESSAGE);
        err.responseCode = 451;
        throw err;
      }
    },
  });

  // 1. Próba trafia w 451 Polpo
  await queue.process();
  assert.equal(sendCalls, 1);

  const row2 = supabase.db.email_queue.find((r) => r.id === 2);
  assert.equal(row2.status, "pending"); // nieoznaczony jako sent ani porzucony jako failed
  assert.equal(row2.sent_at, null);
  assert.equal(row2.error_message, POLPO_451_MESSAGE); // błąd widoczny aż do sukcesu
  assert.equal(row2.attempts, 1);
  // Najstarszy wysłany był o 15:20 → okno otworzy się o 16:21 (21 min później)
  assert.equal(row2.scheduled_at, "2026-12-26T16:21:00.000Z");

  // 2. Kolejne ticki w czasie pauzy nie męczą Polpo ani nie ruszają maila #3
  nowMs += 45 * 1000;
  await queue.process();
  nowMs += 5 * 60 * 1000;
  await queue.process();
  assert.equal(sendCalls, 1);
  assert.equal(queue.getCooldownState().active, true);

  // 3. Po otwarciu okna (16:21) kolejka wznawia się automatycznie i czyści błąd dopiero po sukcesie
  shouldFail451 = false;
  nowMs = Date.parse("2026-12-26T16:21:01.000Z");
  await queue.process();
  assert.equal(sendCalls, 2);

  // Mail #3 (scheduled_at 15:59) lub #2 (scheduled_at 16:21) zostaje wysłany, wywołajmy jeszcze raz dla drugiego
  await queue.process();
  assert.equal(sendCalls, 3);

  const row2After = supabase.db.email_queue.find((r) => r.id === 2);
  const row3After = supabase.db.email_queue.find((r) => r.id === 3);
  assert.equal(row2After.status, "sent");
  assert.equal(row2After.error_message, null);
  assert.ok(row2After.sent_at);
  assert.equal(row3After.status, "sent");
  assert.equal(queue.getCooldownState().active, false);
});

test("EmailQueue dla 451 nie porzuca wiadomości po 3 próbach", async () => {
  let nowMs = Date.parse("2026-12-26T16:00:00.000Z");
  const supabase = createMockSupabase({
    email_queue: [
      {
        id: 10,
        recipient_email: "u@example.com",
        subject: "Test",
        body_html: "<p>x</p>",
        body_text: "x",
        status: "pending",
        attempts: 3,
        error_message: POLPO_451_MESSAGE,
        created_at: "2026-12-26T15:00:00.000Z",
        scheduled_at: "2026-12-26T15:59:00.000Z",
        sent_at: null,
      },
    ],
  });

  const queue = new EmailQueue(supabase, {
    startTimer: false,
    now: () => nowMs,
    sendMail: async () => {
      const err = new Error(POLPO_451_MESSAGE);
      err.responseCode = 451;
      throw err;
    },
  });

  await queue.process();
  const row = supabase.db.email_queue[0];
  assert.equal(row.attempts, 4);
  assert.equal(row.status, "pending");
  assert.ok(row.attempts < CONSTANTS.MAX_RATE_LIMIT_ATTEMPTS);
});

test("EmailQueue dla błędu stałego 550 od razu oznacza wiadomość jako failed", async () => {
  const nowMs = Date.parse("2026-12-26T16:00:00.000Z");
  const supabase = createMockSupabase({
    email_queue: [
      {
        id: 11,
        recipient_email: "bad@example.com",
        subject: "Test",
        body_html: "<p>x</p>",
        body_text: "x",
        status: "pending",
        attempts: 0,
        error_message: null,
        created_at: "2026-12-26T15:59:00.000Z",
        scheduled_at: "2026-12-26T15:59:00.000Z",
        sent_at: null,
      },
    ],
  });

  const queue = new EmailQueue(supabase, {
    startTimer: false,
    now: () => nowMs,
    sendMail: async () => {
      const err = new Error("550 5.1.1 User unknown");
      err.responseCode = 550;
      throw err;
    },
  });

  await queue.process();
  const row = supabase.db.email_queue[0];
  assert.equal(row.status, "failed");
  assert.equal(row.attempts, 1);
  assert.match(row.error_message, /550/);
});

test("getRecentActivity zwraca wszystkie wiadomości z błędami oraz dokładnie 10 ostatnich wysłanych", async () => {
  const rows = [];
  for (let i = 1; i <= 25; i++) {
    rows.push({
      id: i,
      recipient_email: `sent${i}@example.com`,
      subject: `Sent ${i}`,
      status: "sent",
      attempts: 0,
      error_message: null,
      created_at: `2026-12-21T16:00:${String(i).padStart(2, "0")}.000Z`,
      scheduled_at: `2026-12-21T16:00:${String(i).padStart(2, "0")}.000Z`,
      sent_at: `2026-12-21T17:00:${String(i).padStart(2, "0")}.000Z`,
    });
  }
  for (let i = 1; i <= 15; i++) {
    rows.push({
      id: 100 + i,
      recipient_email: `failed${i}@example.com`,
      subject: `Failed ${i}`,
      status: "failed",
      attempts: 3,
      error_message: POLPO_451_MESSAGE,
      created_at: `2026-12-21T15:00:${String(i).padStart(2, "0")}.000Z`,
      scheduled_at: `2026-12-21T15:10:${String(i).padStart(2, "0")}.000Z`,
      sent_at: null,
    });
  }
  // Pending z błędem (czeka na auto-ponowienie) — ma się pojawić w błędach
  rows.push({
    id: 201,
    recipient_email: "retrying@example.com",
    subject: "Retrying",
    status: "pending",
    attempts: 1,
    error_message: POLPO_451_MESSAGE,
    created_at: "2026-12-26T16:00:00.000Z",
    scheduled_at: "2026-12-26T16:30:00.000Z",
    sent_at: null,
  });
  // Świeży pending bez błędu — nie jest błędem ani wysłanym
  rows.push({
    id: 202,
    recipient_email: "fresh@example.com",
    subject: "Fresh",
    status: "pending",
    attempts: 0,
    error_message: null,
    created_at: "2026-12-26T16:01:00.000Z",
    scheduled_at: "2026-12-26T16:01:00.000Z",
    sent_at: null,
  });

  const supabase = createMockSupabase({ email_queue: rows });
  const activity = await getRecentActivity(supabase, { sentLimit: 10 });

  assert.equal(activity.errorCount, 16); // 15 failed + 1 pending z błędem
  assert.equal(activity.sentCount, 10);
  assert.equal(activity.items.length, 26);

  // Błędy na górze, potem 10 najnowszych wysłanych (id 25..16)
  assert.equal(activity.items[0].id, 201);
  assert.equal(activity.items[0].isAutoRetrying, true);
  assert.equal(activity.items[0].canRetry, true);
  assert.deepEqual(
    activity.sentItems.map((r) => r.id),
    [25, 24, 23, 22, 21, 20, 19, 18, 17, 16]
  );
  assert.equal(activity.items.some((r) => r.id === 202), false);
});

test("retryMessage i retryAllFailed respektują cooldown, zachowują błąd do czasu sukcesu i blokują retry wysłanych", async () => {
  const nowMs = Date.parse("2026-12-26T16:00:00.000Z");
  const supabase = createMockSupabase({
    email_queue: [
      {
        id: 51,
        recipient_email: "f1@example.com",
        subject: "S1",
        body_html: "<p>1</p>",
        body_text: "1",
        status: "failed",
        attempts: 3,
        error_message: POLPO_451_MESSAGE,
        created_at: "2026-12-21T16:34:00.000Z",
        scheduled_at: "2026-12-21T17:09:00.000Z",
        sent_at: null,
      },
      {
        id: 52,
        recipient_email: "f2@example.com",
        subject: "S2",
        body_html: "<p>2</p>",
        body_text: "2",
        status: "failed",
        attempts: 3,
        error_message: POLPO_451_MESSAGE,
        created_at: "2026-12-21T16:34:01.000Z",
        scheduled_at: "2026-12-21T17:09:01.000Z",
        sent_at: null,
      },
      {
        id: 90,
        recipient_email: "ok@example.com",
        subject: "Sent",
        status: "sent",
        attempts: 0,
        error_message: null,
        created_at: "2026-12-21T16:34:05.000Z",
        scheduled_at: "2026-12-21T16:34:05.000Z",
        sent_at: "2026-12-21T17:51:00.000Z",
      },
    ],
  });

  let sendCalls = 0;
  const queue = new EmailQueue(supabase, {
    startTimer: false,
    now: () => nowMs,
    bumpEmailDailyStats: async () => {},
    sendMail: async () => {
      sendCalls++;
    },
  });

  // Wysłany mail nie może zostać ponowiony
  const sentRes = await queue.retryMessage(90);
  assert.equal(sentRes.ok, false);

  // Podczas aktywnego cooldownu retry ustawia scheduled_at na koniec cooldownu i nie wysyła od razu
  queue.cooldownUntil = nowMs + 20 * 60 * 1000;
  queue.cooldownReason = "Limit godzinowy Polpo (451)";

  const singleRes = await queue.retryMessage(51);
  assert.equal(singleRes.ok, true);
  assert.equal(singleRes.waitingForLimit, true);
  assert.equal(sendCalls, 0);
  const row51 = supabase.db.email_queue.find((r) => r.id === 51);
  assert.equal(row51.status, "pending");
  assert.equal(row51.attempts, 0);
  assert.equal(row51.error_message, POLPO_451_MESSAGE); // błąd widoczny do czasu wysyłki!
  assert.equal(row51.scheduled_at, "2026-12-26T16:20:00.000Z");

  // retryAllFailed ponawia oba niewysłane z błędem (51 i 52), nie rusza 90
  const allRes = await queue.retryAllFailed();
  assert.equal(allRes.ok, true);
  assert.equal(allRes.count, 2);
  assert.equal(allRes.waitingForLimit, true);
  assert.equal(sendCalls, 0);

  const stats = await queue.getStats();
  assert.equal(stats.pending, 2);
  assert.equal(stats.failed, 2); // oba nadal mają error_message dopóki nie wyjdą
  assert.equal(stats.retrying, 2);
  assert.equal(stats.permanentlyFailed, 0);
  assert.equal(stats.cooldownUntil, "2026-12-26T16:20:00.000Z");
});
