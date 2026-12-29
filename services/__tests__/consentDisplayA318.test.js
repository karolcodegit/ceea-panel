const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const ejs = require("ejs");

const adminPayments = require("../../admin/server/services/payments");
const viewHelpers = require("../../admin/server/view-helpers");

const COURSE_VIEW = path.join(__dirname, "../../admin/features/payments/views/course.ejs");

function coursePayment(payload) {
  return {
    id: "pay-consent",
    order_number: "ORD-CONSENT",
    amount: 100,
    currency: "PLN",
    status: "paid",
    method: "transfer",
    created_at: "2026-12-01T10:00:00Z",
    paid_at: "2026-12-02T10:00:00Z",
    users: { name: "Jan", surname: "Kowalski", email: "jan@example.com", phone: "123" },
    courses: { title: "Kurs testowy" },
    payload,
  };
}

function consentColumns(row) {
  return {
    data: row["Zgoda na przetwarzanie danych"],
    image: row["Zgoda na utrwalanie wizerunku"],
  };
}

async function renderCourse(payload) {
  return ejs.renderFile(COURSE_VIEW, {
    payment: coursePayment(payload),
    invoice: null,
    enrolled: true,
    query: {},
    modulePrefix: "/ceea-poznan-admin",
    csrfToken: "csrf-test",
    adminUser: { email: "staff@ceea.org.pl", isSuper: false },
    h: viewHelpers,
  });
}

test("A3-18: missing signup consent is exported as brak danych, not Tak", () => {
  const [missing] = adminPayments.toExportRows({ payments: [coursePayment({})] });
  assert.deepEqual(consentColumns(missing), { data: "brak danych", image: "brak danych" });

  const csv = adminPayments.toCsv([missing]);
  assert.match(csv, /brak danych/);
  assert.doesNotMatch(
    csv.split("\n")[1] || "",
    /(?:^|;)Tak(?:;|$)/,
    "a signup without consent fields must not export Tak"
  );

  const [granted] = adminPayments.toExportRows({
    payments: [coursePayment({ dataProcessingConsent: true, imageConsent: true })],
  });
  assert.deepEqual(consentColumns(granted), { data: "Tak", image: "Tak" });

  const [refused] = adminPayments.toExportRows({
    payments: [coursePayment({ dataProcessingConsent: false, imageConsent: false })],
  });
  assert.deepEqual(consentColumns(refused), { data: "Nie", image: "Nie" });

  const [legacy] = adminPayments.toExportRows({
    payments: [coursePayment({ WyrazamZgode: true })],
  });
  assert.equal(consentColumns(legacy).image, "Nie");
  assert.equal(consentColumns(legacy).data, "brak danych");
});

test("A3-18: course payment view shows brak danych when consent is missing", async () => {
  const missingHtml = await renderCourse({});
  assert.match(missingHtml, /Zgoda na przetwarzanie danych<\/dt><dd>brak danych<\/dd>/);
  assert.match(missingHtml, /Zgoda na utrwalanie wizerunku<\/dt><dd>brak danych<\/dd>/);
  assert.doesNotMatch(missingHtml, /Zgoda na przetwarzanie danych<\/dt><dd>Tak<\/dd>/);
  assert.doesNotMatch(missingHtml, /Zgoda na utrwalanie wizerunku<\/dt><dd>Tak<\/dd>/);

  const grantedHtml = await renderCourse({ dataProcessingConsent: true, imageConsent: false });
  assert.match(grantedHtml, /Zgoda na przetwarzanie danych<\/dt><dd>Tak<\/dd>/);
  assert.match(grantedHtml, /Zgoda na utrwalanie wizerunku<\/dt><dd>Nie<\/dd>/);
});
