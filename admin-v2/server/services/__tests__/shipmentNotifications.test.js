const test = require("node:test");
const assert = require("node:assert/strict");
const {
  alreadyNotified,
  notificationForShipment,
  notifyShipmentCreated,
  orderLink,
} = require("../../../../services/shipmentNotifications");
const { notificationHref } = require("../../../../services/notificationLinks");

const PREFIX = "/ceea-poznan-admin";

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

test("powiadomienie przesyłki prowadzi do zamówienia książek", () => {
  const row = notificationForShipment(order, shipment);
  assert.equal(row.type, "shipping");
  assert.equal(row.link, orderLink("ord-1"));
  assert.equal(row.link, `${PREFIX}/platnosci/ksiazki/ord-1`);
  assert.match(row.title, /Wyślij paczkę dzisiaj/);
  assert.match(row.title, /CEEA-20261220-PACZKA/);
  assert.match(row.body, /Wyślij paczkę dzisiaj/);
  assert.match(row.body, /555001/);
  assert.equal(notificationHref(row, PREFIX), `${PREFIX}/platnosci/ksiazki/ord-1`);
});

test("ta sama przesyłka nie tworzy drugiego powiadomienia", () => {
  const row = notificationForShipment(order, shipment);
  assert.equal(alreadyNotified(order, shipment, []), false);
  assert.equal(alreadyNotified(order, shipment, [row]), true);
  assert.equal(
    alreadyNotified(order, { id: 999 }, [row]),
    false
  );
});

test("zapis jest idempotentny przy ponowieniu", async () => {
  const db = mockSupabase();
  const first = await notifyShipmentCreated(db, order.id, shipment);
  const second = await notifyShipmentCreated(db, order.id, shipment);
  assert.equal(first.inserted, true);
  assert.equal(second.inserted, false);
  assert.equal(second.skipped, "exists");
  assert.equal(db.inserted.filter((row) => row.type === "shipping").length, 1);
});

test("wysłane zamówienie nie dostaje powiadomienia o wysyłce", async () => {
  const db = mockSupabase({ orderRow: { ...order, status: "shipped" } });
  const result = await notifyShipmentCreated(db, order.id, shipment);
  assert.equal(result.inserted, false);
  assert.equal(result.skipped, "shipped");
  assert.equal(db.inserted.length, 0);
});
