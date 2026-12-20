const test = require("node:test");
const assert = require("node:assert/strict");
const {
  alreadyNotified,
  notificationForPayment,
  paymentLink,
} = require("../../../../services/paymentNotifications");

const payment = {
  id: "pay-1",
  order_number: "CEEA-20261218-TEST",
  amount: 1800,
  created_at: "2026-12-18T22:09:17.276Z",
  users: { name: "Ala", surname: "Nowak", email: "ala@example.com" },
};

test("powiadomienie zapisu prowadzi do płatności kursowej", () => {
  const row = notificationForPayment(payment, "Medycyna okołooperacyjna");
  assert.equal(row.type, "payment");
  assert.equal(row.link, paymentLink("pay-1"));
  assert.match(row.title, /Ala Nowak/);
  assert.match(row.body, /CEEA-20261218-TEST/);
  assert.equal(row.created_at, payment.created_at);
});

test("istniejący wpis z tym samym zamówieniem nie jest dublowany", () => {
  assert.equal(alreadyNotified(payment, []), false);
  assert.equal(
    alreadyNotified(payment, [{ link: paymentLink("pay-1"), body: "" }]),
    true
  );
  assert.equal(
    alreadyNotified(payment, [{ link: "/ceea-poznan-admin/platnosci", body: "CEEA-20261218-TEST – 1800 zł" }]),
    true
  );
});
