const test = require("node:test");
const assert = require("node:assert/strict");
const { generateInvoicePDF } = require("../payments");

/**
 * Real supabase-js query builders are thenable (`.then`) but have no `.catch`.
 * A mock that returns a native Promise would hide A3-03.
 */
function thenableQuery(result) {
  const builder = {
    select() {
      return builder;
    },
    eq() {
      return builder;
    },
    single() {
      return builder;
    },
    maybeSingle() {
      return builder;
    },
    then(resolve, reject) {
      return Promise.resolve(result).then(resolve, reject);
    },
  };
  return builder;
}

function createInvoiceSupabase({ companyError = null } = {}) {
  const invoice = {
    id: "inv-a3-03",
    invoice_number: "FV/2026/0001",
    payment_id: "pay-1",
    user_id: "user-1",
    issue_date: "2026-12-29",
    due_date: "2026-12-29",
    buyer_name: "Jan Testowy",
    buyer_address: "ul. Testowa 1\n60-001 Poznań",
    buyer_nip: null,
    items: [
      {
        name: "Udział w kursie",
        quantity: 1,
        unit: "szt.",
        net_price: 100,
        vat_rate: 23,
        vat_amount: 23,
        gross_price: 123,
      },
    ],
    total_net: 100,
    total_vat: 23,
    total_gross: 123,
  };

  const company = {
    id: 1,
    name_company: "Fundacja Test A3-03",
    street: "Testowa",
    number_home: "9",
    zip_code: "60-001",
    city: "Poznań",
    nip: "1234567890",
    bank_account: "00 0000 0000 0000 0000 0000 0000",
    email: "faktury@example.test",
  };

  return {
    from(table) {
      if (table === "invoices") {
        return thenableQuery({ data: invoice, error: null });
      }
      if (table === "users") {
        return thenableQuery({ data: { email: "jan@example.test" }, error: null });
      }
      if (table === "company_settings") {
        if (companyError) return thenableQuery({ data: null, error: companyError });
        return thenableQuery({ data: company, error: null });
      }
      if (table === "payments") {
        return thenableQuery({
          data: { course_id: "c1", courses: { title: "Kurs A3-03" } },
          error: null,
        });
      }
      if (table === "courses") {
        return thenableQuery({ data: { title: "Kurs A3-03" }, error: null });
      }
      throw new Error(`unexpected table ${table}`);
    },
  };
}

test("A3-03: generateInvoicePDF works with thenable Supabase queries that have no catch", async () => {
  const builder = thenableQuery({ data: null, error: null });
  assert.equal(typeof builder.then, "function");
  assert.equal(typeof builder.catch, "undefined");

  const { pdfBuffer, invoice } = await generateInvoicePDF(createInvoiceSupabase(), "inv-a3-03");
  assert.equal(invoice.invoice_number, "FV/2026/0001");
  assert.ok(Buffer.isBuffer(pdfBuffer));
  assert.equal(pdfBuffer.subarray(0, 4).toString("utf8"), "%PDF");
  assert.ok(pdfBuffer.length > 1000);

  const express = require("express");
  const app = express();
  app.get("/pdf", (_req, res) => {
    res.setHeader("Content-Type", "application/pdf");
    res.send(pdfBuffer);
  });
  const server = app.listen(0);
  try {
    const { port } = server.address();
    const response = await fetch(`http://127.0.0.1:${port}/pdf`);
    const body = Buffer.from(await response.arrayBuffer());
    assert.equal(response.status, 200);
    assert.equal(body.subarray(0, 4).toString("utf8"), "%PDF");
    assert.equal(body.length, pdfBuffer.length);
  } finally {
    await new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  }
});

test("A3-03: generateInvoicePDF falls back when company_settings returns an error", async () => {
  const { pdfBuffer, invoice } = await generateInvoicePDF(
    createInvoiceSupabase({ companyError: { message: "company_settings unavailable", code: "PGRST116" } }),
    "inv-a3-03"
  );
  assert.equal(invoice.invoice_number, "FV/2026/0001");
  assert.ok(Buffer.isBuffer(pdfBuffer));
  assert.equal(pdfBuffer.subarray(0, 4).toString("utf8"), "%PDF");
});
