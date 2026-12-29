const test = require("node:test");
const assert = require("node:assert/strict");

const {
  needsInvoice,
  itemsSummary,
  sumAmount,
  mapShipment,
  buildSeries,
  summarize,
  getDashboard,
} = require("../dashboard");

function mockSupabase(tables) {
  const queries = [];
  const client = {
    from(table) {
      const calls = [];
      queries.push({ table, calls });
      const builder = new Proxy({}, {
        get(_, method) {
          if (method === "then") {
            const missing = table === "book_orders" && JSON.stringify(calls).includes("paid_at");
            const result = missing
              ? { data: null, error: { message: "column book_orders.paid_at does not exist" } }
              : { data: tables[table] || [], count: 0, error: null };
            return (resolve, reject) => Promise.resolve(result).then(resolve, reject);
          }
          return (...args) => {
            calls.push([method, ...args]);
            return builder;
          };
        },
      });
      return builder;
    },
  };
  return { client, queries };
}

test("getDashboard liczy przychód z książek po created_at, bez kolumny paid_at", async (t) => {
  t.mock.method(globalThis, "fetch", async () => { throw new Error("sieć wyłączona w teście"); });
  const logged = t.mock.method(console, "error", () => {});
  const { client, queries } = mockSupabase({
    payments: [{ amount: 100, paid_at: "2026-12-10T10:00:00Z", created_at: "2026-10-01T10:00:00Z" }],
    book_orders: [
      { amount: "50", created_at: "2026-12-12T10:00:00Z" },
      { amount: "70", created_at: "2026-10-01T10:00:00Z" },
    ],
  });

  const { background } = await getDashboard({
    supabase: client,
    now: new Date("2026-12-16T12:00:00Z"),
    adminPrefix: "/panel",
  });

  assert.equal(background.error, undefined);
  assert.equal(background.revenue30, 150);
  assert.ok(!logged.mock.calls.some((call) => call.arguments[0] === "[admin/background]"));
  assert.ok(queries.some(({ table, calls }) => table === "book_orders"
    && calls.some(([method, column]) => method === "gte" && column === "created_at")));
});

test("needsInvoice obsługuje obie konwencje pól formularza", () => {
  assert.equal(needsInvoice({ wantsInvoice: true }), true);
  assert.equal(needsInvoice({ wantsInvoice: "true" }), true);
  assert.equal(needsInvoice({ InvoiceNip: "1234567890" }), true);
  assert.equal(needsInvoice({ invoiceName: "CEEA" }), true);
  assert.equal(needsInvoice({ wantsInvoice: false }), false);
  assert.equal(needsInvoice(null), false);
});

test("sumAmount bezpiecznie sumuje kwoty liczbowe i tekstowe", () => {
  assert.equal(sumAmount([{ amount: "120.50" }, { amount: 40 }, { amount: null }]), 160.5);
  assert.equal(sumAmount([]), 0);
});

test("itemsSummary skraca listę pozycji zamówienia", () => {
  assert.equal(itemsSummary([{ name: "Atlas", qty: 2 }]), "Atlas × 2");
  assert.equal(
    itemsSummary([{ name: "Atlas" }, { title: "Podręcznik" }, { name: "Notatnik" }]),
    "Atlas, Podręcznik i 1 inne"
  );
  assert.equal(itemsSummary([]), "Zamówienie książek");
});

test("mapShipment wskazuje sprawy bez utworzonej przesyłki", () => {
  const base = { id: "o1", email: "a@b.pl", amount: "50", created_at: "2026-12-16T10:00:00Z" };
  const missing = mapShipment(base, "/ceea-poznan-admin");
  assert.equal(missing.hasShipment, false);
  assert.equal(missing.shipmentState, "Przesyłka do utworzenia");
  assert.equal(missing.href, "/ceea-poznan-admin/platnosci/ksiazki/o1");

  const created = mapShipment({ ...base, tracking_number: "TRACK1", inpost_status: "dispatched" }, "/ceea-poznan-admin");
  assert.equal(created.hasShipment, true);
  assert.equal(created.shipmentState, "dispatched");
});

test("buildSeries wypełnia brakujące dni zerami", () => {
  const now = new Date("2026-12-16T12:00:00Z");
  const series = buildSeries([
    { created_at: "2026-12-16T08:00:00Z" },
    { created_at: "2026-12-15T20:00:00Z" },
    { created_at: "2026-12-15T22:00:00Z" },
  ], now, 3);
  assert.deepEqual(series, [
    { date: "2026-12-14", count: 0 },
    { date: "2026-12-15", count: 2 },
    { date: "2026-12-16", count: 1 },
  ]);
});

test("summarize łączy wszystkie pilne sprawy bez liczenia zwykłej kolejki maili", () => {
  const summary = summarize({
    payments: { courses: [{ amount: 100 }, { amount: 50 }], books: [{ amount: 25 }] },
    shipping: { count: 2 },
    invoices: { count: 1 },
    mail: { pending: 7, failed: 3 },
    notifications: { count: 1 },
  });
  assert.deepEqual(summary, {
    total: 10,
    pendingPaymentsCount: 3,
    pendingPaymentsAmount: 175,
    toShipCount: 2,
    invoicesCount: 1,
    mailPending: 7,
    mailFailed: 3,
    mailUnread: 0,
    mailNeedsReadScope: false,
    unreadNotifications: 1,
  });
});
