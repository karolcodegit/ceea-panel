const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const ejs = require("ejs");
const express = require("express");

const ADMIN_ROOT = path.join(__dirname, "../../..");
const SUPABASE_PATH = require.resolve("../../../../config/supabase");
const viewHelpers = require("../../view-helpers");

const MISSING_TABLE_ERROR = {
  code: "PGRST205",
  details: null,
  hint: "Perhaps you meant the table 'public.faq_items'",
  message: "Could not find the table 'public.chat_tickets' in the schema cache",
};

let dbResult = { data: [], error: null };
let filters = [];

function createQuery() {
  const query = {
    then: (resolve, reject) => Promise.resolve(dbResult).then(resolve, reject),
    eq: (column, value) => {
      filters.push([column, value]);
      return query;
    },
  };
  for (const method of ["select", "order", "limit", "update"]) query[method] = () => query;
  return query;
}

require.cache[SUPABASE_PATH] = {
  id: SUPABASE_PATH,
  filename: SUPABASE_PATH,
  loaded: true,
  exports: {
    from(table) {
      assert.equal(table, "chat_tickets");
      return createQuery();
    },
  },
};
const registerTicketRoutes = require("../../modules/tickets");

async function withServer(result, run) {
  dbResult = result;
  filters = [];
  const app = express();
  app.use(express.urlencoded({ extended: false }));
  registerTicketRoutes(app, {
    renderStage: (_req, res, { stagePartial, extras }) =>
      ejs
        .renderFile(path.join(ADMIN_ROOT, `${stagePartial}.ejs`), {
          h: viewHelpers,
          csrfToken: "test",
          ...extras,
        })
        .then((html) => res.send(html), (err) => res.status(500).send(err.message)),
  });

  const logs = [];
  const originalError = console.error;
  console.error = (...args) => logs.push(args);
  const server = app.listen(0, "127.0.0.1");
  try {
    await new Promise((resolve) => server.once("listening", resolve));
    await run(`http://127.0.0.1:${server.address().port}`, logs);
  } finally {
    console.error = originalError;
    await new Promise((resolve) => server.close(resolve));
  }
}

test("zgloszenia: missing table renders an empty list with a notice and logs once", async () => {
  await withServer({ data: null, error: MISSING_TABLE_ERROR }, async (base, logs) => {
    for (const query of ["", "?status=new", ""]) {
      const res = await fetch(`${base}/zgloszenia${query}`);
      const html = await res.text();
      assert.equal(res.status, 200);
      assert.match(html, /Tabela zgłoszeń nie została jeszcze utworzona/);
      assert.match(html, /<span>0 zgłoszeń<\/span>/);
      assert.doesNotMatch(html, /PGRST205|schema cache/);
    }

    for (const action of ["assign", "resolve"]) {
      const res = await fetch(`${base}/zgloszenia/1/${action}`, { method: "POST", redirect: "manual" });
      assert.equal(res.status, 302);
      assert.match(decodeURIComponent(res.headers.get("location")), /Tabela zgłoszeń nie została jeszcze utworzona/);
    }

    assert.equal(logs.length, 1);
    assert.match(logs[0].join(" "), /chat_tickets.*PGRST205/);
  });
});

test("zgloszenia: other database errors keep the generic message and are logged every time", async () => {
  const error = { code: "42703", message: "column does not exist" };
  await withServer({ data: null, error }, async (base, logs) => {
    for (let i = 0; i < 2; i += 1) {
      const res = await fetch(`${base}/zgloszenia`);
      assert.equal(res.status, 200);
      const html = await res.text();
      assert.match(html, /Nie udało się pobrać listy zgłoszeń/);
      assert.doesNotMatch(html, /nie została jeszcze utworzona/);
    }
    assert.equal(logs.length, 2);
    assert.deepEqual(logs[0], ["[admin/zgloszenia]", error]);
  });
});

test("zgloszenia: existing table still lists and filters tickets", async () => {
  const ticket = {
    id: 7,
    created_at: "2026-12-27T10:00:00Z",
    contact: "jan@example.com",
    transcript: [{ role: "user", content: "Kiedy startuje kurs?" }],
    status: "new",
  };
  await withServer({ data: [ticket], error: null }, async (base, logs) => {
    const res = await fetch(`${base}/zgloszenia?status=new`);
    const html = await res.text();
    assert.equal(res.status, 200);
    assert.match(html, /<strong>Kiedy startuje kurs\?<\/strong>/);
    assert.match(html, /\/zgloszenia\/7\/assign/);
    assert.doesNotMatch(html, /nie została jeszcze utworzona/);
    assert.deepEqual(filters, [["status", "new"]]);
    assert.equal(logs.length, 0);
  });
});
