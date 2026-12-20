const test = require("node:test");
const assert = require("node:assert/strict");
const { notificationHref, defaultNotificationLink } = require("../../../../services/notificationLinks");

const PREFIX = "/ceea-poznan-admin";

test("ogólny link panelu nie wygrywa z typem powiadomienia", () => {
  assert.equal(
    notificationHref({ type: "book", link: "/ceea-poznan-admin/" }, PREFIX),
    "/ceea-poznan-admin/platnosci?type=books"
  );
  assert.equal(
    notificationHref({ type: "contact", link: "/ceea-poznan-admin/" }, PREFIX),
    "/ceea-poznan-admin/maile"
  );
});

test("każdy znany typ prowadzi do właściwego modułu", () => {
  const cases = {
    payment: "/ceea-poznan-admin/platnosci",
    invoice: "/ceea-poznan-admin/faktury",
    mail: "/ceea-poznan-admin/maile",
    course: "/ceea-poznan-admin/kursy",
    shipping: "/ceea-poznan-admin/platnosci/do-wyslania",
    ksiazki: "/ceea-poznan-admin/ksiazki",
  };
  for (const [type, href] of Object.entries(cases)) {
    assert.equal(notificationHref({ type, link: null }, PREFIX), href);
  }
});

test("konkretny zapisany link zostaje, z prefixem tylko raz", () => {
  assert.equal(
    notificationHref({ type: "payment", link: "/platnosci/kursy/abc" }, PREFIX),
    "/ceea-poznan-admin/platnosci/kursy/abc"
  );
  assert.equal(
    notificationHref({ type: "payment", link: "/ceea-poznan-admin/faktury" }, PREFIX),
    "/ceea-poznan-admin/faktury"
  );
});

test("notify zapisuje docelowy link zamiast strony głównej", () => {
  assert.equal(defaultNotificationLink("book", "/ceea-poznan-admin/"), "/ceea-poznan-admin/platnosci?type=books");
  assert.equal(defaultNotificationLink("invoice", null), "/ceea-poznan-admin/faktury");
});
