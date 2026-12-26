const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const Module = require("node:module");
const express = require("express");

const EmailQueue = require("../emailQueue");

// Stub ESM-only `puppeteer` when running under Node 20 so real `services/payments.js`
// loads cleanly in unit tests without launching Chromium.
const originalModuleLoad = Module._load;
Module._load = function patchedLoad(request, parent, isMain) {
  if (request === "puppeteer") {
    return {
      launch: async () => {
        throw new Error("puppeteer.launch should not be called in unit tests");
      },
    };
  }
  return originalModuleLoad.call(this, request, parent, isMain);
};

const SUPABASE_PATH = require.resolve("../../config/supabase");
const ADMIN_SESSIONS_PATH = require.resolve("../adminSessions");
const AUTH_PATH = require.resolve("../../middleware/auth");
const MAILER_PATH = require.resolve("../mailer");
const INPOST_PATH = require.resolve("../inpost");
const SHIPMENT_NOTIF_PATH = require.resolve("../shipmentNotifications");
const PAYMENTS_SERVICE_PATH = require.resolve("../payments");
const LEGACY_PLATNOSCI_PATH = require.resolve("../../routes/platnosci");
const V2_PAYMENTS_SERVICE_PATH = require.resolve("../../admin-v2/server/services/payments");

const MODULES_TO_RESET = [
  V2_PAYMENTS_SERVICE_PATH,
  LEGACY_PLATNOSCI_PATH,
  PAYMENTS_SERVICE_PATH,
  SHIPMENT_NOTIF_PATH,
  INPOST_PATH,
  MAILER_PATH,
  AUTH_PATH,
  ADMIN_SESSIONS_PATH,
  SUPABASE_PATH,
];

function clearModuleCaches() {
  for (const modPath of MODULES_TO_RESET) {
    delete require.cache[modPath];
  }
}

/**
 * In-memory Supabase mock supporting filters used by payments, invoices, shipments, and EmailQueue:
 * eq, neq, is, in, gte, lte, lt, or (including is.null, neq, eq, lt, not.is.null),
 * select, insert, update, delete, order, limit, single, maybeSingle.
 */
function createMockSupabase(initial = {}, hooks = {}) {
  const db = {
    invoices: (initial.invoices || []).map((r) => ({ ...r })),
    payments: (initial.payments || []).map((r) => ({ ...r })),
    book_orders: (initial.book_orders || []).map((r) => ({ ...r })),
    enrollments: (initial.enrollments || []).map((r) => ({ ...r })),
    notifications: (initial.notifications || []).map((r) => ({ ...r })),
    email_queue: (initial.email_queue || []).map((r) => ({ ...r })),
    email_logs: (initial.email_logs || []).map((r) => ({ ...r })),
    email_daily_stats: (initial.email_daily_stats || []).map((r) => ({ ...r })),
  };

  let nextId = 1000;
  const queryLog = [];

  function matchesOrClause(row, expr) {
    const parts = expr.split(",").map((s) => s.trim());
    return parts.some((part) => {
      const mIsNull = part.match(/^(\w+)\.is\.null$/);
      if (mIsNull) return row[mIsNull[1]] === null || row[mIsNull[1]] === undefined;
      const mNotNull = part.match(/^(\w+)\.not\.is\.null$/);
      if (mNotNull) return row[mNotNull[1]] !== null && row[mNotNull[1]] !== undefined;
      const mNeq = part.match(/^(\w+)\.neq\.(.+)$/);
      if (mNeq) return row[mNeq[1]] !== null && row[mNeq[1]] !== undefined && String(row[mNeq[1]]) !== mNeq[2];
      const mEq = part.match(/^(\w+)\.eq\.(.+)$/);
      if (mEq) return String(row[mEq[1]]) === mEq[2];
      const mLt = part.match(/^(\w+)\.lt\.(.+)$/);
      if (mLt) return row[mLt[1]] != null && String(row[mLt[1]]) < mLt[2];
      return false;
    });
  }

  function makeQuery(table) {
    const state = {
      table,
      op: "select",
      payload: null,
      filters: [],
      rawFilters: [],
      orders: [],
      limitVal: null,
      selectOpts: null,
      singleMode: null,
    };

    const execute = async () => {
      queryLog.push({
        table,
        op: state.op,
        payload: state.payload ? { ...state.payload } : null,
        filters: [...state.rawFilters],
      });

      if (typeof hooks.beforeQuery === "function") {
        const override = await hooks.beforeQuery({
          table,
          op: state.op,
          payload: state.payload,
          filters: state.rawFilters,
          db,
        });
        if (override) return override;
      }

      const rows = db[table] || (db[table] = []);
      const filtered = rows.filter((r) => state.filters.every((fn) => fn(r)));

      if (state.op === "insert") {
        const items = Array.isArray(state.payload) ? state.payload : [state.payload];
        const inserted = items.map((item) => {
          const copy = {
            id: item.id ?? nextId++,
            created_at: item.created_at ?? new Date().toISOString(),
            ...item,
          };
          rows.push(copy);
          return { ...copy };
        });
        if (state.singleMode === "single" || state.singleMode === "maybeSingle") {
          return { data: inserted[0] || null, error: null };
        }
        return { data: inserted, error: null };
      }

      if (state.op === "update") {
        const updated = filtered.map((row) => {
          Object.assign(row, state.payload);
          return { ...row };
        });
        if (state.singleMode === "single") {
          if (!updated.length) return { data: null, error: { message: "No rows updated" } };
          return { data: updated[0], error: null };
        }
        if (state.singleMode === "maybeSingle") {
          return { data: updated[0] || null, error: null };
        }
        return { data: updated, error: null };
      }

      if (state.op === "delete") {
        const toDelete = new Set(filtered);
        db[table] = rows.filter((r) => !toDelete.has(r));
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
      if (state.singleMode === "single") {
        if (!sliced.length) return { data: null, error: { message: "Row not found" } };
        return { data: { ...sliced[0] }, error: null };
      }
      if (state.singleMode === "maybeSingle") {
        return { data: sliced[0] ? { ...sliced[0] } : null, error: null };
      }
      return { data: sliced.map((r) => ({ ...r })), count: sorted.length, error: null };
    };

    const api = {
      select(_cols, opts) {
        if (state.op !== "insert" && state.op !== "update" && state.op !== "delete") {
          state.op = "select";
        }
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
      delete() {
        state.op = "delete";
        return api;
      },
      eq(col, val) {
        state.rawFilters.push(["eq", col, val]);
        state.filters.push((r) => r[col] === val);
        return api;
      },
      neq(col, val) {
        state.rawFilters.push(["neq", col, val]);
        state.filters.push((r) => r[col] !== val);
        return api;
      },
      is(col, val) {
        state.rawFilters.push(["is", col, val]);
        state.filters.push((r) => (val === null ? r[col] === null || r[col] === undefined : r[col] === val));
        return api;
      },
      in(col, vals) {
        state.rawFilters.push(["in", col, vals]);
        const set = new Set(vals);
        state.filters.push((r) => set.has(r[col]));
        return api;
      },
      gte(col, val) {
        state.rawFilters.push(["gte", col, val]);
        state.filters.push((r) => r[col] != null && String(r[col]) >= String(val));
        return api;
      },
      lte(col, val) {
        state.rawFilters.push(["lte", col, val]);
        state.filters.push((r) => r[col] != null && String(r[col]) <= String(val));
        return api;
      },
      lt(col, val) {
        state.rawFilters.push(["lt", col, val]);
        state.filters.push((r) => r[col] != null && String(r[col]) < String(val));
        return api;
      },
      or(expr) {
        state.rawFilters.push(["or", expr]);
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
      single() {
        state.singleMode = "single";
        return execute();
      },
      maybeSingle() {
        state.singleMode = "maybeSingle";
        return execute();
      },
      then(resolve, reject) {
        execute().then(resolve, reject);
      },
    };
    return api;
  }

  return {
    db,
    queryLog,
    from(table) {
      return makeQuery(table);
    },
  };
}

function loadWithMocks({ supabase, inpost, mailer, notifyShipmentCreated } = {}) {
  clearModuleCaches();

  const mockSupabase = supabase || createMockSupabase();
  const mockInpost = inpost || {
    isSandbox: () => true,
    createLockerShipment: async () => ({ id: 5001, status: "created", trackingNumber: null }),
    createCourierShipment: async () => ({ id: 5002, status: "created", trackingNumber: null }),
    waitUntilLabelReady: async (id) => ({ id, status: "confirmed", trackingNumber: "6200000001" }),
    cancelShipment: async () => ({ ok: true }),
    getLabelPdf: async () => Buffer.from("%PDF-1.4"),
  };
  const mailCalls = [];
  const mockMailer = mailer || {
    SHIPMENT_NOTICE_EMAIL: "natalia@example.com",
    sendLabelReadyEmail: async (...args) => { mailCalls.push(["labelReady", ...args]); },
    sendShipmentCanceledEmail: async (...args) => { mailCalls.push(["shipmentCanceled", ...args]); },
    sendShipmentSentEmail: async (...args) => { mailCalls.push(["shipmentSent", ...args]); },
    sendOrderCanceledEmail: async (...args) => { mailCalls.push(["orderCanceled", ...args]); },
    sendCourseRemovedEmail: async (...args) => { mailCalls.push(["courseRemoved", ...args]); },
  };
  const mockNotif = {
    notifyShipmentCreated: notifyShipmentCreated || (async () => ({ inserted: false, skipped: "mock" })),
  };

  require.cache[SUPABASE_PATH] = { id: SUPABASE_PATH, filename: SUPABASE_PATH, loaded: true, exports: mockSupabase };
  require.cache[INPOST_PATH] = { id: INPOST_PATH, filename: INPOST_PATH, loaded: true, exports: mockInpost };
  require.cache[MAILER_PATH] = { id: MAILER_PATH, filename: MAILER_PATH, loaded: true, exports: mockMailer };
  require.cache[SHIPMENT_NOTIF_PATH] = {
    id: SHIPMENT_NOTIF_PATH,
    filename: SHIPMENT_NOTIF_PATH,
    loaded: true,
    exports: mockNotif,
  };
  require.cache[ADMIN_SESSIONS_PATH] = {
    id: ADMIN_SESSIONS_PATH,
    filename: ADMIN_SESSIONS_PATH,
    loaded: true,
    exports: {
      async getSession(token) {
        if (token === "super-token") return { email: "super@ceea.org.pl" };
        return null;
      },
      async deleteSession() {},
      async deleteSessionsForEmail() {},
    },
  };

  const paymentsService = require(PAYMENTS_SERVICE_PATH);
  const platnosciRouter = require(LEGACY_PLATNOSCI_PATH);
  const v2Payments = require(V2_PAYMENTS_SERVICE_PATH);
  const auth = require(AUTH_PATH);

  return {
    paymentsService,
    platnosciRouter,
    v2Payments,
    auth,
    mockSupabase,
    mockInpost,
    mockMailer,
    mailCalls,
  };
}

test.after(() => {
  clearModuleCaches();
  Module._load = originalModuleLoad;
});

// ════════════════════════════════════════════════════════════════
// BUG-01: Dynamic year, Dec 31 boundary, numeric max, concurrency, 23505 retry
// ════════════════════════════════════════════════════════════════

test("BUG-01: generateInvoiceNumber computes year dynamically in Europe/Warsaw and includes Dec 31", async () => {
  const { paymentsService } = loadWithMocks();
  const sb = createMockSupabase({
    invoices: [
      { id: 1, invoice_number: "FV/2026/0011", created_at: "2026-12-30T10:00:00.000Z" },
      // Dec 31 15:30 UTC (16:30 CET) — previously excluded by .lte('created_at', '2026-12-31')!
      { id: 2, invoice_number: "FV/2026/0012", created_at: "2026-12-31T15:30:00.000Z" },
      // Dec 31 22:55 UTC (23:55 CET) — still 2026 in Europe/Warsaw
      { id: 3, invoice_number: "FV/2026/0013", created_at: "2026-12-31T22:55:00.000Z" },
    ],
  });

  // Still 2026 at 2026-12-31 23:58 CET (22:58Z) -> must see 0013 and return 0014
  const lateDec31 = await paymentsService.generateInvoiceNumber(sb, {
    now: () => Date.parse("2026-12-31T22:58:00.000Z"),
  });
  assert.equal(lateDec31, "FV/2026/0014");

  // Verify range query uses < nextYear start (not lte YYYY-12-31)
  const lastSelect = sb.queryLog.find((q) => q.table === "invoices" && q.op === "select");
  assert.ok(lastSelect.filters.some(([op, col, val]) => op === "gte" && col === "created_at" && val === "2025-12-31T23:00:00.000Z"));
  assert.ok(lastSelect.filters.some(([op, col, val]) => op === "lt" && col === "created_at" && val === "2026-12-31T23:00:00.000Z"));

  // Rollover into 2027 in Europe/Warsaw (2026-12-31T23:05:00Z = 2027-01-01 00:05 CET) without restarting process
  const earlyJan1 = await paymentsService.generateInvoiceNumber(sb, {
    now: () => Date.parse("2026-12-31T23:05:00.000Z"),
  });
  assert.equal(earlyJan1, "FV/2027/0001");
});

test("BUG-01: generateInvoiceNumber parses numeric max sequence (gaps + >9999) and propagates DB read errors", async () => {
  const { paymentsService } = loadWithMocks();
  const sb = createMockSupabase({
    invoices: [
      { id: 1, invoice_number: "FV/2026/0001", created_at: "2026-01-10T10:00:00.000Z" },
      // Deleted 2..8 gap + 5-digit sequence where lexicographic sort would pick 9999 > 10000
      { id: 2, invoice_number: "FV/2026/9999", created_at: "2026-06-10T10:00:00.000Z" },
      { id: 3, invoice_number: "FV/2026/10000", created_at: "2026-06-11T10:00:00.000Z" },
      { id: 4, invoice_number: "FV/2026/0009", created_at: "2026-02-01T10:00:00.000Z" },
      { id: 5, invoice_number: "COR/2026/99999", created_at: "2026-03-01T10:00:00.000Z" },
    ],
  });

  const next = await paymentsService.generateInvoiceNumber(sb, {
    now: () => Date.parse("2026-07-01T12:00:00.000Z"),
  });
  assert.equal(next, "FV/2026/10001");

  const failingSb = createMockSupabase({}, {
    beforeQuery: async ({ table, op }) => {
      if (table === "invoices" && op === "select") {
        return { data: null, error: { message: "DB unavailable" } };
      }
    },
  });
  await assert.rejects(
    () => paymentsService.generateInvoiceNumber(failingSb, { now: () => Date.parse("2026-07-01T12:00:00.000Z") }),
    /DB unavailable/
  );
});

test("BUG-01: concurrent generateInvoiceNumber & insertInvoiceWithNumber serialize in-process with zero duplicates", async () => {
  const { paymentsService } = loadWithMocks();
  const sb = createMockSupabase({
    invoices: [{ id: 1, invoice_number: "FV/2026/0004", created_at: "2026-05-01T10:00:00.000Z" }],
  }, {
    beforeQuery: async ({ op }) => {
      if (op === "select") {
        // Introduce async delay to widen race window
        await new Promise((r) => setTimeout(r, 10));
      }
    },
  });

  const fixedNow = () => Date.parse("2026-05-02T10:00:00.000Z");
  const allocated = await Promise.all([
    paymentsService.generateInvoiceNumber(sb, { now: fixedNow }),
    paymentsService.generateInvoiceNumber(sb, { now: fixedNow }),
    paymentsService.generateInvoiceNumber(sb, { now: fixedNow }),
  ]);
  assert.deepEqual(allocated, ["FV/2026/0005", "FV/2026/0006", "FV/2026/0007"]);

  const sb2 = createMockSupabase({
    invoices: [{ id: 1, invoice_number: "FV/2026/0001", created_at: "2026-05-01T10:00:00.000Z" }],
  }, {
    beforeQuery: async ({ op }) => {
      if (op === "select" || op === "insert") {
        await new Promise((r) => setTimeout(r, 8));
      }
    },
  });

  const created = await Promise.all([
    paymentsService.insertInvoiceWithNumber(
      sb2,
      (num) => ({ invoice_number: num, payment_id: "p1", created_at: "2026-05-02T10:00:00.000Z" }),
      { now: fixedNow }
    ),
    paymentsService.insertInvoiceWithNumber(
      sb2,
      (num) => ({ invoice_number: num, payment_id: "p2", created_at: "2026-05-02T10:00:01.000Z" }),
      { now: fixedNow }
    ),
    paymentsService.insertInvoiceWithNumber(
      sb2,
      (num) => ({ invoice_number: num, payment_id: "p3", created_at: "2026-05-02T10:00:02.000Z" }),
      { now: fixedNow }
    ),
  ]);
  assert.deepEqual(
    created.map((inv) => inv.invoice_number),
    ["FV/2026/0002", "FV/2026/0003", "FV/2026/0004"]
  );
});

test("BUG-01: insertInvoiceWithNumber retries on 23505 invoice_number conflict and stops immediately on payment_id 23505", async () => {
  const { paymentsService } = loadWithMocks();
  const fixedNow = () => Date.parse("2026-05-02T10:00:00.000Z");

  let insertAttempts = 0;
  const sbConflict = createMockSupabase({}, {
    beforeQuery: async ({ table, op, payload }) => {
      if (table === "invoices" && op === "insert") {
        insertAttempts++;
        if (insertAttempts <= 2) {
          return {
            data: null,
            error: {
              code: "23505",
              message: `duplicate key value violates unique constraint "invoices_invoice_number_key" (${payload.invoice_number})`,
            },
          };
        }
      }
    },
  });

  const inv = await paymentsService.insertInvoiceWithNumber(
    sbConflict,
    (num) => ({ invoice_number: num, payment_id: "pay-1", created_at: "2026-05-02T10:00:00.000Z" }),
    { now: fixedNow }
  );
  assert.equal(insertAttempts, 3);
  assert.equal(inv.invoice_number, "FV/2026/0003");

  // Unique violation on payment_id must NOT retry
  let paymentConflictAttempts = 0;
  const sbPaymentConflict = createMockSupabase({}, {
    beforeQuery: async ({ table, op }) => {
      if (table === "invoices" && op === "insert") {
        paymentConflictAttempts++;
        return {
          data: null,
          error: {
            code: "23505",
            message: 'duplicate key value violates unique constraint "invoices_payment_id_key"',
          },
        };
      }
    },
  });

  await assert.rejects(
    () =>
      paymentsService.insertInvoiceWithNumber(
        sbPaymentConflict,
        (num) => ({ invoice_number: num, payment_id: "pay-dup", created_at: "2026-05-02T10:00:00.000Z" }),
        { now: fixedNow }
      ),
    /już wystawiona/i
  );
  assert.equal(paymentConflictAttempts, 1);
});

// ════════════════════════════════════════════════════════════════
// SEC-06: Race condition / duplicate paid InPost shipments
// ════════════════════════════════════════════════════════════════

test("SEC-06: concurrent autoCreateShipment calls create only ONE InPost shipment", async () => {
  const order = {
    id: "ord-1",
    order_number: "BOOK-1",
    status: "paid",
    delivery_method: "InPost Paczkomat",
    items: [{ title: "Książka", qty: 1 }],
    inpost_shipment_id: null,
    tracking_number: null,
    inpost_status: null,
    inpost_status_at: null,
  };
  const sb = createMockSupabase({ book_orders: [order] });

  let createCalls = 0;
  const mockInpost = {
    isSandbox: () => true,
    createLockerShipment: async () => {
      createCalls++;
      await new Promise((r) => setTimeout(r, 25));
      return { id: 777001, status: "created", trackingNumber: null };
    },
    waitUntilLabelReady: async (id) => ({ id, status: "confirmed", trackingNumber: "6200007771" }),
  };

  const { platnosciRouter } = loadWithMocks({ supabase: sb, inpost: mockInpost });
  const { autoCreateShipment } = platnosciRouter.helpers;

  const [r1, r2, r3] = await Promise.all([
    autoCreateShipment(order, { supabase: sb, inpost: mockInpost }),
    autoCreateShipment(order, { supabase: sb, inpost: mockInpost }),
    autoCreateShipment(order, { supabase: sb, inpost: mockInpost }),
  ]);

  assert.equal(createCalls, 1, "InPost API must only be called once for concurrent requests");
  const results = [r1, r2, r3];
  const created = results.filter((r) => r.shipment);
  const skipped = results.filter((r) => r.skipped);
  assert.equal(created.length, 1);
  assert.equal(created[0].shipment.id, 777001);
  assert.equal(skipped.length, 2);
  assert.ok(skipped.every((r) => r.skipped === "in-progress" || r.skipped === "exists"));

  const persisted = sb.db.book_orders.find((o) => o.id === "ord-1");
  assert.equal(persisted.inpost_shipment_id, 777001);
  assert.equal(persisted.tracking_number, "6200007771");
  assert.equal(persisted.inpost_status, "confirmed");
});

test("SEC-06: cross-process DB lock blocks duplicate InPost call while fresh and allows reclaim when stale", async () => {
  const nowMs = Date.parse("2026-12-26T17:00:00.000Z");
  const freshLockOrder = {
    id: "ord-locked",
    order_number: "BOOK-LOCK",
    status: "paid",
    delivery_method: "paczkomat",
    items: [{ qty: 1 }],
    inpost_shipment_id: null,
    tracking_number: null,
    inpost_status: "creating",
    inpost_status_at: new Date(nowMs - 30 * 1000).toISOString(), // 30s ago (< 2m TTL)
  };
  const staleLockOrder = {
    id: "ord-stale",
    order_number: "BOOK-STALE",
    status: "paid",
    delivery_method: "paczkomat",
    items: [{ qty: 1 }],
    inpost_shipment_id: null,
    tracking_number: null,
    inpost_status: "creating",
    inpost_status_at: new Date(nowMs - 5 * 60 * 1000).toISOString(), // 5m ago (> 2m TTL)
  };

  const sb = createMockSupabase({ book_orders: [freshLockOrder, staleLockOrder] });
  let createCalls = 0;
  const mockInpost = {
    isSandbox: () => true,
    createLockerShipment: async (o) => {
      createCalls++;
      return { id: o.id === "ord-stale" ? 888002 : 888001, status: "created", trackingNumber: null };
    },
    waitUntilLabelReady: async (id) => ({ id, status: "confirmed", trackingNumber: "6200008882" }),
  };

  const { platnosciRouter } = loadWithMocks({ supabase: sb, inpost: mockInpost });
  const { autoCreateShipment } = platnosciRouter.helpers;

  // Fresh lock from another instance -> skipped, InPost NOT called
  const resFresh = await autoCreateShipment(freshLockOrder, {
    supabase: sb,
    inpost: mockInpost,
    now: () => nowMs,
  });
  assert.deepEqual(resFresh, { skipped: "in-progress" });
  assert.equal(createCalls, 0);

  // Stale lock (> 2 min) -> reclaimed and shipment created
  const resStale = await autoCreateShipment(staleLockOrder, {
    supabase: sb,
    inpost: mockInpost,
    now: () => nowMs,
  });
  assert.equal(createCalls, 1);
  assert.equal(resStale.shipment.id, 888002);
});

test("SEC-06: failed InPost creation releases DB and in-process locks so retry succeeds", async () => {
  const order = {
    id: "ord-retry",
    order_number: "BOOK-RETRY",
    status: "paid",
    delivery_method: "paczkomat",
    items: [{ qty: 1 }],
    inpost_shipment_id: null,
    tracking_number: null,
    inpost_status: null,
    inpost_status_at: null,
  };
  const sb = createMockSupabase({ book_orders: [order] });

  let attempt = 0;
  const mockInpost = {
    isSandbox: () => true,
    createLockerShipment: async () => {
      attempt++;
      if (attempt === 1) throw new Error("InPost 503 Service Unavailable");
      return { id: 999001, status: "created", trackingNumber: "6200009991" };
    },
    waitUntilLabelReady: async (id) => ({ id, status: "confirmed", trackingNumber: "6200009991" }),
  };

  const { platnosciRouter } = loadWithMocks({ supabase: sb, inpost: mockInpost });
  const { autoCreateShipment } = platnosciRouter.helpers;

  // 1st attempt fails in InPost
  await assert.rejects(
    () => autoCreateShipment(order, { supabase: sb, inpost: mockInpost }),
    /InPost 503/
  );
  // Lock must be cleanly released in DB
  const afterFail = sb.db.book_orders.find((o) => o.id === "ord-retry");
  assert.equal(afterFail.inpost_status, null);
  assert.equal(afterFail.inpost_status_at, null);
  assert.equal(afterFail.inpost_shipment_id, null);

  // 2nd attempt (retry) succeeds cleanly
  const retryRes = await autoCreateShipment(order, { supabase: sb, inpost: mockInpost });
  assert.equal(attempt, 2);
  assert.equal(retryRes.shipment.id, 999001);
  assert.equal(sb.db.book_orders[0].inpost_shipment_id, 999001);
});

test("SEC-06: concurrent autoCreateShipment and admin-v2 createShipment share the same lock", async () => {
  const order = {
    id: "ord-shared",
    order_number: "BOOK-SHARED",
    status: "paid",
    delivery_method: "paczkomat",
    items: [{ qty: 1 }],
    inpost_shipment_id: null,
    tracking_number: null,
    inpost_status: null,
    inpost_status_at: null,
  };
  const sb = createMockSupabase({ book_orders: [order] });

  let createCalls = 0;
  const mockInpost = {
    isSandbox: () => true,
    createLockerShipment: async () => {
      createCalls++;
      await new Promise((r) => setTimeout(r, 25));
      return { id: 444001, status: "created", trackingNumber: "6200004441" };
    },
    waitUntilLabelReady: async (id) => ({ id, status: "confirmed", trackingNumber: "6200004441" }),
  };

  const { platnosciRouter, v2Payments } = loadWithMocks({ supabase: sb, inpost: mockInpost });
  const { autoCreateShipment } = platnosciRouter.helpers;

  const [autoResult, manualSettled] = await Promise.all([
    autoCreateShipment(order, { supabase: sb, inpost: mockInpost }),
    v2Payments
      .createShipment(sb, order.id, "small", {
        inpost: mockInpost,
        notifyLabelReady: async () => {},
      })
      .then((value) => ({ status: "fulfilled", value }))
      .catch((reason) => ({ status: "rejected", reason })),
  ]);

  assert.equal(createCalls, 1, "Shared lock must prevent auto + manual concurrent InPost shipment creation");
  assert.equal(autoResult.shipment.id, 444001);
  assert.equal(manualSettled.status, "rejected");
  assert.match(manualSettled.reason.message, /w toku|już utworzona/i);
});

test("SEC-06 / BUG-02: DB write failure after InPost creates shipment throws, skips label email, and keeps lock", async () => {
  const order = {
    id: "ord-db-fail",
    order_number: "BOOK-DBFAIL",
    status: "paid",
    delivery_method: "paczkomat",
    items: [{ qty: 1 }],
    inpost_shipment_id: null,
    tracking_number: null,
    inpost_status: null,
    inpost_status_at: null,
  };
  const sb = createMockSupabase({ book_orders: [order] }, {
    beforeQuery: async ({ table, op, payload }) => {
      if (table === "book_orders" && op === "update" && payload && payload.inpost_shipment_id) {
        return { data: null, error: { message: "connection reset during save" } };
      }
    },
  });

  const mockInpost = {
    isSandbox: () => true,
    createLockerShipment: async () => ({ id: 555001, status: "created", trackingNumber: null }),
    waitUntilLabelReady: async (id) => ({ id, status: "confirmed", trackingNumber: "6200005551" }),
  };

  let labelEmailSent = false;
  const { platnosciRouter } = loadWithMocks({ supabase: sb, inpost: mockInpost });
  const { ensureShipmentAfterPaid } = platnosciRouter.helpers;

  await assert.rejects(
    () =>
      ensureShipmentAfterPaid(order, {
        supabase: sb,
        inpost: mockInpost,
        notifyLabelReady: async () => {
          labelEmailSent = true;
        },
      }),
    /555001.*connection reset during save/
  );

  assert.equal(labelEmailSent, false, "Must NOT send label-ready email if DB write failed");
  assert.equal(
    sb.db.book_orders[0].inpost_status,
    "creating",
    "Must retain creating lock so immediate retry cannot create a second paid InPost shipment"
  );
});

// ════════════════════════════════════════════════════════════════
// BUG-02: Unchecked Supabase update/write errors across v2, legacy routes, and EmailQueue
// ════════════════════════════════════════════════════════════════

test("BUG-02: admin-v2 markOrderShipped, cancelShipment, cancelOrder throw on DB update error and do NOT send confirmation emails", async () => {
  const baseOrder = {
    id: "ord-err",
    order_number: "BOOK-ERR",
    email: "client@example.com",
    status: "paid",
    inpost_shipment_id: 12345,
    tracking_number: "6200012345",
  };

  // 1) markOrderShipped
  {
    const sb = createMockSupabase({ book_orders: [{ ...baseOrder }] }, {
      beforeQuery: async ({ table, op }) => {
        if (table === "book_orders" && op === "update") {
          return { data: null, error: { message: "shipped update failed" } };
        }
      },
    });
    const { v2Payments, mailCalls } = loadWithMocks({ supabase: sb });
    await assert.rejects(() => v2Payments.markOrderShipped(sb, "ord-err"), /shipped update failed/);
    assert.equal(mailCalls.length, 0, "Must not send shipment-sent email when DB update fails");
  }

  // 2) cancelShipment (status update fails after clearShipmentFromOrder succeeds)
  {
    const sb = createMockSupabase({ book_orders: [{ ...baseOrder }] }, {
      beforeQuery: async ({ table, op, payload }) => {
        if (table === "book_orders" && op === "update" && payload && payload.status === "paid") {
          return { data: null, error: { message: "status reset failed" } };
        }
      },
    });
    const { v2Payments, mailCalls } = loadWithMocks({ supabase: sb });
    await assert.rejects(() => v2Payments.cancelShipment(sb, "ord-err"), /status reset failed/);
    assert.equal(mailCalls.length, 0, "Must not send shipment-canceled email when DB update fails");
  }

  // 3) cancelOrder (clearShipmentFromOrder fails)
  {
    const sb = createMockSupabase({ book_orders: [{ ...baseOrder }] }, {
      beforeQuery: async ({ table, op, payload }) => {
        if (table === "book_orders" && op === "update" && payload && "inpost_shipment_id" in payload) {
          return { data: null, error: { message: "clear shipment failed" } };
        }
      },
    });
    const { v2Payments, mailCalls } = loadWithMocks({ supabase: sb });
    await assert.rejects(() => v2Payments.cancelOrder(sb, "ord-err"), /clear shipment failed/);
    assert.equal(mailCalls.length, 0, "Must not send order-canceled email when DB clear fails");
  }

  // 4) cancelOrder (status='canceled' update fails)
  {
    const sb = createMockSupabase({ book_orders: [{ ...baseOrder, inpost_shipment_id: null, tracking_number: null }] }, {
      beforeQuery: async ({ table, op, payload }) => {
        if (table === "book_orders" && op === "update" && payload && payload.status === "canceled") {
          return { data: null, error: { message: "cancel update failed" } };
        }
      },
    });
    const { v2Payments, mailCalls } = loadWithMocks({ supabase: sb });
    await assert.rejects(() => v2Payments.cancelOrder(sb, "ord-err"), /cancel update failed/);
    assert.equal(mailCalls.length, 0, "Must not send order-canceled email when cancel update fails");
  }
});

test("BUG-02: admin-v2 createCourseInvoice & createBookInvoice throw if linking invoice_id fails", async () => {
  // Course invoice link error
  {
    const sb = createMockSupabase({
      payments: [
        {
          id: "pay-1",
          user_id: "u1",
          course_id: 10,
          amount: 500,
          status: "paid",
          invoice_id: null,
          invoices: null,
          payload: { InvoiceName: "Jan Kowalski" },
          users: { email: "jan@example.com" },
          courses: { title: "Kurs 1" },
        },
      ],
    }, {
      beforeQuery: async ({ table, op }) => {
        if (table === "payments" && op === "update") {
          return { data: null, error: { message: "payments invoice_id update failed" } };
        }
      },
    });
    const { v2Payments } = loadWithMocks({ supabase: sb });
    await assert.rejects(
      () => v2Payments.createCourseInvoice(sb, "pay-1", { buyerName: "Jan Kowalski" }),
      /payments invoice_id update failed/
    );
  }

  // Book invoice link error
  {
    const sb = createMockSupabase({
      book_orders: [
        {
          id: "bo-1",
          order_number: "BOOK-1",
          email: "jan@example.com",
          name: "Jan",
          surname: "Kowalski",
          amount: 100,
          status: "paid",
          items: [{ title: "Książka", qty: 1, price: 100 }],
          invoice_id: null,
        },
      ],
    }, {
      beforeQuery: async ({ table, op }) => {
        if (table === "book_orders" && op === "update") {
          return { data: null, error: { message: "book_orders invoice_id update failed" } };
        }
      },
    });
    const { v2Payments } = loadWithMocks({ supabase: sb });
    await assert.rejects(
      () => v2Payments.createBookInvoice(sb, "bo-1", { buyerName: "Jan Kowalski" }),
      /book_orders invoice_id update failed/
    );
  }
});

test("BUG-02: admin-v2 markCoursePaid & markBookPaid throw if linked invoice status update fails", async () => {
  const originalFetch = global.fetch;
  global.fetch = async () => ({
    ok: true,
    json: async () => ({ ok: true }),
  });

  try {
    // 1) markCoursePaid
    {
      const sb = createMockSupabase({
        payments: [{ id: "pay-1", order_number: "ORD-1", invoice_id: "inv-1", status: "awaiting_transfer" }],
        invoices: [{ id: "inv-1", status: "issued" }],
      }, {
        beforeQuery: async ({ table, op }) => {
          if (table === "invoices" && op === "update") {
            return { data: null, error: { message: "course invoice paid update failed" } };
          }
        },
      });
      const { v2Payments } = loadWithMocks({ supabase: sb });
      await assert.rejects(
        () => v2Payments.markCoursePaid(sb, "pay-1"),
        /course invoice paid update failed/
      );
    }

    // 2) markBookPaid
    {
      const sb = createMockSupabase({
        book_orders: [{ id: "bo-1", order_number: "BOOK-1", invoice_id: "inv-2", status: "awaiting_transfer" }],
        invoices: [{ id: "inv-2", status: "issued" }],
      }, {
        beforeQuery: async ({ table, op }) => {
          if (table === "invoices" && op === "update") {
            return { data: null, error: { message: "book invoice paid update failed" } };
          }
        },
      });
      const { v2Payments } = loadWithMocks({ supabase: sb });
      await assert.rejects(
        () => v2Payments.markBookPaid(sb, "bo-1"),
        /book invoice paid update failed/
      );
    }
  } finally {
    global.fetch = originalFetch;
  }
});

test("BUG-02: legacy routes/platnosci.js redirects with error and skips email when DB update fails", async () => {
  const sb = createMockSupabase({
    book_orders: [
      {
        id: "bo-legacy",
        order_number: "BOOK-LEG",
        email: "legacy@example.com",
        name: "Anna",
        surname: "Nowak",
        amount: 120,
        status: "paid",
        items: [{ title: "Książka", qty: 1, price: 120 }],
        inpost_shipment_id: 9876,
        tracking_number: "6200009876",
        invoice_id: null,
      },
    ],
  }, {
    beforeQuery: async ({ table, op, payload }) => {
      if (table === "book_orders" && op === "update" && payload && (payload.status || payload.invoice_id)) {
        return { data: null, error: { message: "simulated legacy db failure" } };
      }
    },
  });

  const { platnosciRouter, auth, mailCalls } = loadWithMocks({ supabase: sb });

  const app = express();
  app.locals.admins = new Map([
    ["super@ceea.org.pl", { email: "super@ceea.org.pl", name: "Super", isSuper: true, qrSetup: true }],
  ]);
  app.use(express.urlencoded({ extended: true }));
  app.use((req, _res, next) => { req.cookies = {}; next(); });
  app.use(auth.setAdminPathFlag);
  app.use(auth.ADMIN_PREFIX, platnosciRouter);

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    for (const endpoint of [
      "/ceea-poznan-admin/platnosci/ksiazki/bo-legacy/wyslano",
      "/ceea-poznan-admin/platnosci/ksiazki/bo-legacy/usun-przesylke",
      "/ceea-poznan-admin/platnosci/ksiazki/bo-legacy/anuluj",
      "/ceea-poznan-admin/platnosci/ksiazki/bo-legacy/faktura",
    ]) {
      const res = await fetch(`${baseUrl}${endpoint}`, {
        method: "POST",
        redirect: "manual",
        headers: {
          Authorization: "Bearer super-token",
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: "buyerName=Anna+Nowak",
      });
      assert.equal(res.status, 302, `${endpoint} should redirect on DB error`);
      const loc = res.headers.get("location") || "";
      assert.match(loc, /\?error=/, `${endpoint} must redirect with ?error= (got ${loc})`);
      assert.doesNotMatch(loc, /\?success=/, `${endpoint} must NOT redirect with ?success=`);
    }
    assert.equal(mailCalls.length, 0, "Legacy routes must NOT send confirmation emails when DB updates fail");
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("BUG-02: EmailQueue catches failed status='sent' update, prevents resend loop, and flushes once DB recovers", async () => {
  let nowMs = Date.parse("2026-12-26T16:00:00.000Z");
  let failSentUpdate = true;

  const sb = createMockSupabase({
    email_queue: [
      {
        id: 77,
        recipient_email: "student@example.com",
        recipient_name: "Jan",
        subject: "Potwierdzenie",
        body_html: "<p>OK</p>",
        body_text: "OK",
        status: "pending",
        attempts: 0,
        error_message: null,
        created_at: "2026-12-26T15:55:00.000Z",
        scheduled_at: "2026-12-26T15:55:00.000Z",
        sent_at: null,
      },
    ],
  }, {
    beforeQuery: async ({ table, op, payload }) => {
      if (table === "email_queue" && op === "update" && payload && payload.status === "sent" && failSentUpdate) {
        return { data: null, error: { message: "supabase timeout on sent update" } };
      }
    },
  });

  let sendCalls = 0;
  let bumpCalls = 0;
  const queue = new EmailQueue(sb, {
    startTimer: false,
    now: () => nowMs,
    bumpEmailDailyStats: async () => { bumpCalls++; },
    sendMail: async () => { sendCalls++; },
  });

  // Tick 1: SMTP send succeeds, but DB update to 'sent' fails
  const res1 = await queue.process();
  assert.equal(sendCalls, 1);
  assert.equal(res1.persisted, false);
  // Row must NOT have been corrupted into a failed/retry state
  assert.equal(sb.db.email_queue[0].status, "pending");
  assert.equal(sb.db.email_queue[0].attempts, 0);

  // Tick 2: DB still failing — must NOT re-send the email!
  nowMs += 45 * 1000;
  const res2 = await queue.process();
  assert.equal(sendCalls, 1, "Must NOT resend already-delivered email while DB update is failing");
  assert.equal(res2.alreadySent, true);

  // Tick 3: DB recovers — flushes status='sent' cleanly WITHOUT calling sendMail again
  failSentUpdate = false;
  nowMs += 45 * 1000;
  await queue.process();
  assert.equal(sendCalls, 1, "Must STILL have only 1 SMTP send after DB recovers");
  assert.equal(bumpCalls, 1, "Daily counter bumped once upon persistence recovery");
  assert.equal(sb.db.email_queue[0].status, "sent");
  assert.ok(sb.db.email_queue[0].sent_at);
  assert.equal(sb.db.email_logs.length, 1);
  assert.equal(sb.db.email_logs[0].status, "sent");
});
