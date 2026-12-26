const test = require("node:test");
const assert = require("node:assert/strict");
const { cancelOwnUnpaidCourse, cancelOwnUnpaidBook } = require("../userCancel");

function mockSupabase(tables) {
  return {
    from(table) {
      const state = { filters: [], patch: null, mode: "select" };
      const rows = () => tables[table] || [];
      const match = (row) => state.filters.every((fn) => fn(row));
      const api = {
        select() { return api; },
        update(patch) { state.mode = "update"; state.patch = patch; return api; },
        eq(col, val) { state.filters.push((row) => row[col] === val); return api; },
        in(col, vals) { state.filters.push((row) => vals.includes(row[col])); return api; },
        limit() { return api; },
        maybeSingle() {
          const found = rows().filter(match);
          if (state.mode === "update") {
            found.forEach((row) => Object.assign(row, state.patch));
          }
          return Promise.resolve({ data: found[0] || null, error: null });
        },
        then(resolve) {
          const found = rows().filter(match);
          if (state.mode === "update") found.forEach((row) => Object.assign(row, state.patch));
          resolve({ data: found, error: null });
        },
      };
      return api;
    },
  };
}

test("właściciel anuluje nieopłacone zgłoszenie bez kasowania wiersza", async () => {
  const tables = {
    payments: [{ id: "p1", user_id: "u1", course_id: "c1", status: "awaiting_transfer" }],
    enrollments: [{ user_id: "u1", course_id: "c1", status: "active" }],
  };
  await cancelOwnUnpaidCourse(mockSupabase(tables), { userId: "u1", paymentId: "p1" });
  assert.equal(tables.payments[0].status, "canceled");
  assert.equal(tables.enrollments[0].status, "canceled");
  assert.equal(tables.payments.length, 1);
});

test("nie można anulować cudzego ani opłaconego zgłoszenia", async () => {
  const tables = {
    payments: [
      { id: "p1", user_id: "u1", course_id: "c1", status: "awaiting_transfer" },
      { id: "p2", user_id: "u1", course_id: "c1", status: "paid" },
    ],
    enrollments: [],
  };
  await assert.rejects(
    () => cancelOwnUnpaidCourse(mockSupabase(tables), { userId: "u2", paymentId: "p1" }),
    /Nie znaleziono/
  );
  await assert.rejects(
    () => cancelOwnUnpaidCourse(mockSupabase(tables), { userId: "u1", paymentId: "p2" }),
    /Opłaconego/
  );
  assert.equal(tables.payments[0].status, "awaiting_transfer");
  assert.equal(tables.payments[1].status, "paid");
});

test("właściciel anuluje nieopłacone zamówienie książek, opłaconego nie", async () => {
  const tables = {
    book_orders: [
      { id: "b1", email: "owner@example.test", status: "awaiting_transfer" },
      { id: "b2", email: "owner@example.test", status: "paid" },
    ],
  };
  await cancelOwnUnpaidBook(mockSupabase(tables), { email: "Owner@example.test", orderId: "b1" });
  assert.equal(tables.book_orders[0].status, "canceled");
  await assert.rejects(
    () => cancelOwnUnpaidBook(mockSupabase(tables), { email: "other@example.test", orderId: "b1" }),
    /Nie znaleziono/
  );
  await assert.rejects(
    () => cancelOwnUnpaidBook(mockSupabase(tables), { email: "owner@example.test", orderId: "b2" }),
    /Opłaconego/
  );
  assert.equal(tables.book_orders[1].status, "paid");
});
