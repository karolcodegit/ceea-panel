const test = require("node:test");
const assert = require("node:assert/strict");
const {
  amsterdamDayKey,
  alreadyRecorded,
  buildMonthGrid,
  calendarEntryForShipment,
  recordShipmentCalendarEntry,
  parseMonthQuery,
} = require("../../../../services/panelCalendar");
const { notifyShipmentCreated } = require("../../../../services/shipmentNotifications");

const order = {
  id: "ord-1",
  order_number: "CEEA-20261220-PACZKA",
  name: "Ala",
  surname: "Nowak",
  email: "ala@example.com",
  status: "paid",
  inpost_shipment_id: 555001,
  tracking_number: "TRACK555",
};

const shipment = { id: 555001, trackingNumber: "TRACK555", status: "confirmed" };

function mockSupabase({ orderRow = order, existing = [] } = {}) {
  const inserted = [];
  return {
    inserted,
    from(table) {
      const state = { table, filters: {} };
      const api = {
        select() { return api; },
        eq(column, value) {
          state.filters[column] = value;
          return api;
        },
        gte() { return api; },
        lt() { return api; },
        order() { return api; },
        limit() { return api; },
        maybeSingle: async () => {
          if (table === "book_orders") return { data: orderRow, error: null };
          return { data: null, error: null };
        },
        insert: async (row) => {
          inserted.push(row);
          existing.push({ ...row, id: `n-${inserted.length}` });
          return { error: null };
        },
        then(resolve, reject) {
          if (table === "notifications") {
            const rows = existing.filter((row) =>
              (!state.filters.type || row.type === state.filters.type) &&
              (!state.filters.link || row.link === state.filters.link)
            );
            return Promise.resolve({ data: rows, error: null }).then(resolve, reject);
          }
          return Promise.resolve({ data: [], error: null }).then(resolve, reject);
        },
      };
      return api;
    },
  };
}

test("dzień wpisu liczy się w Europe/Amsterdam", () => {
  assert.equal(amsterdamDayKey("2026-12-20T23:30:00.000Z"), "2026-12-21");
  assert.equal(amsterdamDayKey("2026-12-20T10:00:00.000Z"), "2026-12-20");
});

test("wpis kalendarza prowadzi do zamówienia książek", () => {
  const row = calendarEntryForShipment(order, shipment, "2026-12-20T10:00:00.000Z");
  assert.equal(row.type, "calendar");
  assert.equal(row.title, "Wyślij paczkę dzisiaj: CEEA-20261220-PACZKA");
  assert.equal(row.link, "/ceea-poznan-admin/platnosci/ksiazki/ord-1");
  assert.match(row.body, /555001/);
});

test("ta sama przesyłka nie tworzy drugiego wpisu kalendarza", async () => {
  const db = mockSupabase();
  const first = await recordShipmentCalendarEntry(db, order.id, shipment, "2026-12-20T10:00:00.000Z");
  const second = await recordShipmentCalendarEntry(db, order.id, shipment, "2026-12-20T11:00:00.000Z");
  assert.equal(first.inserted, true);
  assert.equal(first.day, "2026-12-20");
  assert.equal(second.inserted, false);
  assert.equal(second.skipped, "exists");
  assert.equal(db.inserted.filter((row) => row.type === "calendar").length, 1);
});

test("wysłane zamówienie nie dostaje wpisu kalendarza", async () => {
  const db = mockSupabase({ orderRow: { ...order, status: "shipped" } });
  const result = await recordShipmentCalendarEntry(db, order.id, shipment);
  assert.equal(result.inserted, false);
  assert.equal(result.skipped, "shipped");
  assert.equal(db.inserted.length, 0);
});

test("zapis przesyłki dodaje powiadomienie i wpis kalendarza", async () => {
  const db = mockSupabase();
  const result = await notifyShipmentCreated(db, order.id, shipment);
  assert.equal(result.inserted, true);
  assert.equal(db.inserted.some((row) => row.type === "shipping"), true);
  assert.equal(db.inserted.some((row) => row.type === "calendar"), true);
  const again = await notifyShipmentCreated(db, order.id, shipment);
  assert.equal(again.skipped, "exists");
  assert.equal(db.inserted.filter((row) => row.type === "calendar").length, 1);
  assert.equal(alreadyRecorded(order, shipment, db.inserted), true);
});

test("siatka grudnia 2026 zaczyna się od wtorku", () => {
  const cells = buildMonthGrid(2026, 12, {}, "2026-12-20");
  assert.equal(cells[0].empty, true);
  assert.equal(cells[1].day, 1);
  assert.equal(cells.find((cell) => cell.day === 20).today, true);
  assert.equal(parseMonthQuery("2026-12").month, 12);
});
