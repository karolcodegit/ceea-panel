const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const express = require("express");

process.env.SUPABASE_URL ||= "http://127.0.0.1:9";
process.env.SUPABASE_SERVICE_KEY ||= "test-key";
process.env.SUPPORT_EMAIL = "sekretariat@ceea.org.pl";
process.env.POLPO_MAIL_TOKEN = "test-token";

const outbox = [];
require("nodemailer").createTransport = () => ({ sendMail: async (mail) => outbox.push(mail) });

const { createAgentRouter } = require("../../routes/agent");
const { createVerification } = require("../agent/verification");
const { lookupStatus, NotVerifiedError } = require("../agent/statusLookup");
const { handleInbound } = require("../agent/llm");
const confirmations = require("../agent/transferConfirmations");

const OWNER = "anna@example.test";

const CONFIRMATIONS = "chat_transfer_confirmations";

function makeDb(tables = {}, missing = []) {
  const log = [];
  return {
    log,
    rpc: async (name) => {
      log.push(`rpc:${name}`);
      return { data: [], error: null };
    },
    from(table) {
      let rows = [...(tables[table] || [])];
      let patch = null;
      const query = {
        insert: (row) => {
          log.push(`insert:${table}`);
          if (missing.includes(table)) return query;
          const saved = { id: (tables[table] ||= []).length + 1, created_at: new Date().toISOString(), ...row };
          tables[table].push(saved);
          rows = [saved];
          return query;
        },
        update: (values) => ((patch = values), query),
        limit: (n) => ((rows = rows.slice(0, n)), query),
        select: () => (log.push(`select:${table}`), query),
        eq: (col, val) => ((rows = rows.filter((r) => r[col] === val)), query),
        in: (col, vals) => ((rows = rows.filter((r) => vals.includes(r[col]))), query),
        ilike: (col, val) => ((rows = rows.filter((r) => String(r[col]).toLowerCase() === val.replace(/\\/g, "").toLowerCase())), query),
        order: () => query,
        then: (resolve, reject) => {
          const error = missing.includes(table) ? { code: "PGRST205", message: "Could not find the table" } : null;
          if (patch && !error) rows.forEach((row) => Object.assign(row, patch));
          return Promise.resolve({ data: error ? null : rows, error }).then(resolve, reject);
        },
      };
      return query;
    },
  };
}

const toolCall = (name, args = {}) => ({
  content: null,
  tool_calls: [{ id: "tc1", type: "function", function: { name, arguments: JSON.stringify(args) } }],
});

async function withChat({ tables, model = () => toolCall("sprawdz_status", { temat: "oba" }), mailFails = false, limits, now, missing }, fn) {
  const db = makeDb(tables, missing);
  const mails = [];
  const seen = [];
  const tickets = [];
  const bell = [];
  const verification = createVerification({
    generateCode: () => "123456",
    limits,
    now,
    sendCode: async (to, { code }) => {
      if (mailFails) throw new Error("SMTP down");
      mails.push({ to, code });
    },
  });
  const app = express();
  app.set("emailQueue", { enqueue: async (item) => tickets.push(item) });
  app.use(
    "/agent",
    createAgentRouter({
      supabase: db,
      verification,
      notify: async (item) => bell.push(item),
      chatMaxPerMinute: 100,
      budget: { reserveCall: async () => ({ settle: () => 0, releaseOnError() {} }), consumeDailyEscalation: async () => ({}) },
      getOpenAIClient: () => ({
        chat: { completions: { create: async (payload) => (seen.push(payload), { choices: [{ message: model(payload) }], usage: {} }) } },
      }),
    })
  );
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const history = [];
  let sessionId = null;
  const say = async (content, opts = {}) => {
    history.push({ role: "user", content });
    const res = await fetch(`http://127.0.0.1:${server.address().port}/agent/chat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ messages: history, sessionId: opts.sessionId === undefined ? sessionId : opts.sessionId }),
    });
    const data = await res.json();
    sessionId = data.sessionId || sessionId;
    if (data.reply) history.push({ role: "assistant", content: data.reply });
    return data;
  };
  const attach = async (type, data) =>
    fetch(`http://127.0.0.1:${server.address().port}/agent/transfer-file`, {
      method: "POST",
      headers: { "content-type": type, "x-chat-session": sessionId || "" },
      body: data,
    });
  try {
    await fn({ say, attach, db, mails, seen, tickets, bell, session: () => sessionId });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

const PERSONAL = ["select:book_orders", "select:users", "select:payments", "select:enrollments"];
const readPersonal = (db) => db.log.some((entry) => PERSONAL.includes(entry));

const orders = (status, extra = {}) => ({ book_orders: [{ id: "b1", email: OWNER, order_number: "K-77", amount: 120, status, created_at: "2026-12-20", ...extra }] });
const course = (paymentStatus, enrolled) => ({
  users: [{ id: "u1", email: OWNER }],
  payments: paymentStatus ? [{ id: "p1", user_id: "u1", course_id: "c1", amount: 900, status: paymentStatus, order_number: "P-5" }] : [],
  enrollments: enrolled ? [{ user_id: "u1", course_id: "c1", status: "active" }] : [],
  courses: [{ course_id: "c1", title: "Neurologia", date_label: "6-8.05.2027", start_date: "2027-05-06" }],
});

async function verifiedReply(tables, temat) {
  let out;
  await withChat({ tables, model: () => toolCall("sprawdz_status", { temat }) }, async ({ say, tickets }) => {
    await say("Jaki jest status?");
    await say(OWNER);
    out = await say("123456");
    assert.equal(out.action, "reply");
    assert.equal(tickets.length, 0);
  });
  return out.reply;
}

test("visitor chat and escalate skip admin login, mail-inbound does not", async () => {
  const app = express();
  app.locals.admins = new Map();
  app.use("/ceea-poznan-admin", require("../../routes/admin"));
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const post = (path) =>
    fetch(`http://127.0.0.1:${server.address().port}/ceea-poznan-admin/agent${path}`, {
      method: "POST",
      redirect: "manual",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
  try {
    assert.equal((await post("/transfer-file")).status, 403);
    for (const path of ["/chat", "/escalate"]) assert.equal((await post(path)).status, 400, path);
    for (const path of ["/mail-inbound", "/other"]) assert.ok([302, 401, 403].includes((await post(path)).status), path);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("lookup before verification is refused, typed e-mail alone reveals nothing", async () => {
  await assert.rejects(() => lookupStatus({ supabase: makeDb(), email: null, topic: "oba" }), NotVerifiedError);

  await withChat({ tables: orders("paid") }, async ({ say, db, mails, session }) => {
    const ask = await say("Czy moja paczka została wysłana?");
    assert.match(ask.reply, /adres e-mail/);
    const sent = await say(OWNER);
    assert.match(sent.reply, /kod/);
    assert.doesNotMatch(sent.reply, /K-77|opłacone/);
    assert.deepEqual(mails, [{ to: OWNER, code: "123456" }]);

    assert.match((await say("000000")).reply, /niepoprawny/);
    assert.match((await say("No to jaki jest status?")).reply, /kodu z wiadomości/);
    assert.equal(readPersonal(db), false);

    const other = await say("123456", { sessionId: "someone-else" });
    assert.doesNotMatch(other.reply, /K-77/);
    assert.notEqual(session(), "someone-else");
    assert.equal(readPersonal(db), false);
  });
});

test("code is single-owner: locks after 5 wrong tries, expires, and a new e-mail needs a new code", async () => {
  await withChat({ tables: orders("paid") }, async ({ say, db }) => {
    await say("status paczki");
    await say(OWNER);
    for (let i = 0; i < 4; i++) await say("000000");
    assert.match((await say("000000")).reply, /Zbyt wiele błędnych prób/);
    assert.doesNotMatch((await say("123456")).reply, /K-77/);
    assert.equal(readPersonal(db), false);
  });

  let clock = Date.now();
  await withChat({ tables: orders("paid"), now: () => clock }, async ({ say, db, mails }) => {
    await say("status paczki");
    await say(OWNER);
    clock += 11 * 60 * 1000;
    assert.match((await say("123456")).reply, /wygasł/);
    assert.equal(readPersonal(db), false);
    await say(OWNER);
    assert.match((await say("123456")).reply, /K-77/);
    assert.doesNotMatch((await say("a paczka na adres obcy@example.test?")).reply, /K-77/);
    assert.equal(mails.at(-1).to, "obcy@example.test");
  });
});

test("code sending is capped and a mail failure never falls back to an answer", async () => {
  const one = { max: 1, windowMs: 3_600_000 };
  await withChat({ tables: orders("paid"), limits: { email: one, ip: { ...one, max: 9 }, globalHour: { ...one, max: 9 }, globalDay: { ...one, max: 9 } } }, async ({ say, mails }) => {
    await say("status paczki");
    await say(OWNER);
    assert.match((await say("nie dostałem kodu")).reply, /zbyt wiele kodów/);
    assert.equal(mails.length, 1);
  });
  await withChat({ tables: orders("paid"), mailFails: true }, async ({ say, db }) => {
    await say("status paczki");
    const res = await say(OWNER);
    assert.equal(res.action, "reply");
    assert.match(res.reply, /nie udało się wysłać kodu/);
    assert.equal(readPersonal(db), false);
  });
});

test("code e-mail renders through the real mailer", async () => {
  await require("../mailer").sendChatCodeEmail(OWNER, { code: "123456" });
  const mail = outbox.at(-1);
  assert.equal(mail.to, OWNER);
  assert.equal(mail.subject, "Kod do czatu CEEA");
  assert.match(mail.html, /123456/);
  assert.match(mail.text, /123456/);
});

test("awaiting_transfer apologizes, asks for confirmation and never escalates", async () => {
  let escalate = false;
  await withChat(
    { tables: orders("awaiting_transfer"), model: () => (escalate ? toolCall("eskaluj", { powod: "przelew" }) : toolCall("sprawdz_status", { temat: "paczka" })) },
    async ({ say, tickets }) => {
      await say("Gdzie moja paczka?");
      await say(OWNER);
      const res = await say("123456");
      assert.equal(res.action, "reply");
      assert.match(res.reply, /Przepraszam.*nie mamy jeszcze potwierdzonego przelewu/);
      assert.match(res.reply, /1\. Wyślę potwierdzenie przelewu\.\n2\. Proszę o przyspieszenie wysyłki\./);
      assert.match(res.reply, /w czacie \(wklejona treść albo plik PDF, JPG lub PNG\), lub wysłać mailem na sekretariat@ceea\.org\.pl\. Wysłanie potwierdzenia przyspiesza całą procedurę/);
      assert.deepEqual(res.choices, ["Wyślę potwierdzenie przelewu", "Proszę o przyspieszenie wysyłki"]);

      assert.match((await say("Zrobiłam przelew wczoraj wieczorem")).reply, /Dziękuję za informację/);
      assert.match((await say("Czy mój przelew już dotarł?")).reply, /nie mamy jeszcze potwierdzonego przelewu/);

      escalate = true;
      const confirmed = await say("Zrobiłam przelew wczoraj");
      assert.equal(confirmed.action, "reply");
      assert.match(confirmed.reply, /zaksięgowany/);
      assert.equal(tickets.length, 0);

      assert.equal((await say("Chcę zwrot wpłaty, proszę o kontakt")).action, "escalate");
    }
  );
  assert.match(await verifiedReply(course("awaiting_transfer", true), "kurs"), /na liście uczestników\. Przepraszam.*nie jest opłacone[\s\S]*plik PDF, JPG lub PNG[\s\S]*sekretariat@ceea\.org\.pl[\s\S]*przyspiesza całą procedurę/);
});

test("verified parcel answers", async () => {
  assert.match(await verifiedReply(orders("paid"), "paczka"), /K-77.*jest opłacone, ale paczka nie została jeszcze wysłana/);
  assert.match(
    await verifiedReply(orders("paid", { shipped_at: "2026-12-22", inpost_status: "ready_to_pickup", tracking_number: "600" }), "paczka"),
    /została wysłana 22 grudnia 2026\. Aktualny status: przesyłka czeka na odbiór\. Śledzenie: .*600/
  );
  assert.match(await verifiedReply(orders("shipped"), "paczka"), /paczka została wysłana/);
  const justCreated = await verifiedReply(orders("shipped", { inpost_status: "confirmed" }), "paczka");
  assert.match(justCreated, /przesyłka została utworzona.*przygotowana do nadania/);
  assert.doesNotMatch(justCreated, /została wysłana/);
  assert.match(await verifiedReply(orders("completed"), "paczka"), /zrealizowane/);
  assert.match(await verifiedReply(orders("awaiting_payment"), "paczka"), /płatność nie została dokończona/);
  assert.match(await verifiedReply({}, "paczka"), /nie znalazłem zamówienia książek.*inny adres/);
});

test("verified course answers", async () => {
  assert.match(await verifiedReply(course("paid", true), "kurs"), /„Neurologia” \(6-8\.05\.2027\): jesteś na liście uczestników, a miejsce jest opłacone/);
  assert.match(await verifiedReply(course("paid", false), "kurs"), /miejsce jest opłacone, ale nie widzę jeszcze aktywnego zapisu/);
  assert.match(await verifiedReply(course(null, true), "kurs"), /jesteś na liście uczestników.*Nie widzę.*płatności/);
  assert.match(await verifiedReply(course("awaiting_payment", false), "kurs"), /płatność nie została dokończona/);
  assert.match(await verifiedReply({}, "kurs"), /nie znalazłem zapisu na kurs/);
});

test("model and chat log never receive the e-mail or code; public tools stay public", async () => {
  const tables = { ...orders("paid"), agent_drafts: [], courses: [{ title: "Neurologia", is_active: true }] };
  let step = 0;
  const model = () => {
    step += 1;
    if (step === 2) return toolCall("lista_kursow");
    if (step === 3) return { content: "Najbliższy kurs to Neurologia." };
    return toolCall("sprawdz_status", { temat: "paczka" });
  };
  await withChat({ tables, model }, async ({ say, seen }) => {
    await say("status paczki");
    await say(OWNER);
    await say("123456");
    assert.equal((await say("Jakie są kursy?")).reply, "Najbliższy kurs to Neurologia.");
    const outside = JSON.stringify(seen) + JSON.stringify(tables.agent_drafts);
    assert.doesNotMatch(outside, /anna@example|123456/);
  });

  let tools;
  await handleInbound({
    supabase: makeDb(),
    openai: { chat: { completions: { create: async (p) => ((tools = p.tools), { choices: [{ message: { content: "ok" } }] }) } } },
    budget: { reserveCall: async () => ({ settle: () => 0, releaseOnError() {} }) },
    fromEmail: OWNER,
    senderVerified: false,
  });
  assert.deepEqual(tools.map((t) => t.function.name), ["szukaj_faq", "eskaluj"]);
});

// ── Potwierdzenie przelewu i prośba o wysyłkę ──

const BANK_TEXT = "Potwierdzenie przelewu\nKwota: 120,00 PLN\nData: 22.12.2026\nRachunek: PL61 1090 1014 0000 0712 1981 2874\nTytuł: zamówienie K-77";
const staff = () => ({
  employees: [
    { name: "Tomasz", surname: "Koszel", email: "tomasz@example.test", is_active: true },
    { name: "Natalia", surname: "Znojkiewicz", email: "natalia@example.test", is_active: true },
  ],
});
const askStatus = () => toolCall("sprawdz_status", { temat: "oba" });

async function verified({ say }) {
  await say("Gdzie moja paczka?");
  await say(OWNER);
  return say("123456");
}

async function withFlag(value, fn) {
  const before = process.env.CHAT_TRANSFER_EMAILS_ENABLED;
  if (value === undefined) delete process.env.CHAT_TRANSFER_EMAILS_ENABLED;
  else process.env.CHAT_TRANSFER_EMAILS_ENABLED = value;
  try {
    await fn();
  } finally {
    if (before === undefined) delete process.env.CHAT_TRANSFER_EMAILS_ENABLED;
    else process.env.CHAT_TRANSFER_EMAILS_ENABLED = before;
  }
}

test("analysis rejects empty, unrelated and vague text", () => {
  const order = { orderNumber: "K-77", amount: 120 };
  const analyze = (text) => confirmations.analyzeConfirmation(text, order);
  for (const text of ["", "   \n ", null]) assert.equal(analyze(text).reason, "empty");
  for (const text of ["Ala ma kota", "Jaka jest pogoda w Poznaniu?", "Urodziłem się 12.05.1980 i mam 100 zł"]) {
    assert.deepEqual([analyze(text).ok, analyze(text).reason], [false, "unrelated"], text);
  }
  assert.equal(analyze("Przelew zrobiony wczoraj").reason, "no_details");
  assert.deepEqual(analyze(BANK_TEXT), { ok: true, checks: { orderNumber: true, account: true, date: true, amount: true, amountMatches: true } });
  assert.equal(analyze("Przelew 1 120,00 zł z dnia 22.12.2026").checks.amountMatches, false);
});

test("confirmation is stored for an admin, stays out of the chat log and the model, and pays nothing", async () => {
  const tables = { ...orders("awaiting_transfer"), ...staff(), agent_drafts: [] };
  await withChat({ tables, model: askStatus }, async (chat) => {
    await verified(chat);
    const ask = await chat.say("Wyślę potwierdzenie przelewu");
    assert.equal(ask.upload, true);
    assert.match(ask.reply, /przyspiesza całą procedurę/);
    assert.match(ask.reply, /dodaj plik PDF, JPG lub PNG.*mailem na sekretariat@ceea\.org\.pl/);
    const byMail = await chat.say("Wysłałam potwierdzenie mailem do sekretariatu");
    assert.match(byMail.reply, /sprawdzi sekretariat/);
    assert.doesNotMatch(byMail.reply, /otrzymaliśmy|Wklej/);
    assert.match((await chat.say("przelew poszedł z banku")).reply, /Wklej tutaj treść potwierdzenia/);
    assert.equal((tables[CONFIRMATIONS] || []).length, 0);

    const got = await chat.say(BANK_TEXT);
    assert.match(got.reply, /otrzymaliśmy potwierdzenie przelewu \(zamówienie K-77\) i teraz je sprawdzamy/);
    assert.doesNotMatch(got.reply, /Tomasz|Natalia|jutro/);
    assert.equal(got.replaceLast, "[potwierdzenie przelewu]");

    const [row] = tables[CONFIRMATIONS];
    assert.deepEqual([row.order_kind, row.order_id, row.order_number, row.status, row.confirmation_text], ["book", "b1", "K-77", "pending", BANK_TEXT]);
    assert.equal(tables.book_orders[0].status, "awaiting_transfer");
    assert.equal(chat.bell.length, 1);

    const again = await chat.say("Jaki jest status zamówienia?");
    assert.match(again.reply, /Mamy już potwierdzenie przelewu/);
    assert.deepEqual(again.choices, []);
    assert.doesNotMatch(JSON.stringify(chat.seen) + JSON.stringify(tables.agent_drafts), /1090|120,00/);
    assert.equal(chat.tickets.length, 0);
  });
});

test("confirmation pasted before verification is not stored or logged", async () => {
  const tables = { ...orders("awaiting_transfer"), agent_drafts: [] };
  await withChat({ tables }, async ({ say, seen }) => {
    const res = await say(BANK_TEXT);
    assert.match(res.reply, /nie zapisałem.*adres e-mail/);
    assert.equal(tables[CONFIRMATIONS], undefined);
    assert.equal(seen.length, 0);
    assert.doesNotMatch(JSON.stringify(tables.agent_drafts), /1090|120,00/);
  });
});

test("attached file needs a verified unpaid order and a real PDF or image", async () => {
  const tables = { ...orders("awaiting_transfer") };
  await withChat({ tables }, async (chat) => {
    const pdf = Buffer.from("%PDF-1.7 test");
    assert.equal((await chat.attach("application/pdf", pdf)).status, 403);
    await verified(chat);
    for (const [type, data] of [["application/pdf", Buffer.from("<script>")], ["application/pdf", Buffer.alloc(0)], ["text/html", pdf]]) {
      assert.match((await (await chat.attach(type, data)).json()).reply, /nie mogę przyjąć/);
    }
    assert.equal(tables[CONFIRMATIONS], undefined);
    assert.match((await (await chat.attach("application/pdf", pdf)).json()).reply, /otrzymaliśmy potwierdzenie/);
    const file = await confirmations.getFile(chat.db, tables[CONFIRMATIONS][0].id);
    assert.deepEqual([file.type, file.data.equals(pdf)], ["application/pdf", true]);
  });
});

test("urging shipment notes a reminder once and promises nothing", async () => {
  const tables = { ...orders("awaiting_transfer") };
  await withChat({ tables }, async (chat) => {
    await verified(chat);
    const res = await chat.say("2");
    assert.match(res.reply, /Zanotowałem prośbę o wysyłkę \(zamówienie K-77\).*po zaksięgowaniu wpłaty.*przyspieszy to całą procedurę/);
    assert.doesNotMatch(res.reply, /jutro|Tomasz|Natalia/);
    assert.match((await chat.say("Proszę o przyspieszenie wysyłki")).reply, /już zanotowana/);
    assert.deepEqual(tables[CONFIRMATIONS].map((r) => [r.kind, r.status]), [["shipping_reminder", "noted"]]);
    assert.equal(chat.tickets.length, 0);
  });
});

test("several unpaid orders: the visitor picks one", async () => {
  const tables = orders("awaiting_transfer");
  tables.book_orders.push({ ...tables.book_orders[0], id: "b2", order_number: "K-78", amount: 50 });
  await withChat({ tables }, async (chat) => {
    await verified(chat);
    const which = await chat.say("Wyślę potwierdzenie przelewu");
    assert.deepEqual(which.choices, ["Zamówienie K-77", "Zamówienie K-78"]);
    assert.equal((await chat.say("Zamówienie K-78")).upload, true);
    await chat.say("Przelew 50,00 zł, data 22.12.2026");
    assert.equal(tables[CONFIRMATIONS][0].order_id, "b2");
  });
});

test("missing table: nothing is claimed, no handoff", async () => {
  await withChat({ tables: orders("awaiting_transfer"), missing: [CONFIRMATIONS] }, async (chat) => {
    assert.match((await verified(chat)).reply, /Co chcesz zrobić/);
    assert.match((await chat.say(BANK_TEXT)).reply, /nie mogę teraz zapisać potwierdzenia.*sekretariat@ceea/);
    assert.match((await chat.say("Proszę o przyspieszenie wysyłki")).reply, /nie mogę teraz zapisać tej prośby/);
    assert.equal(chat.tickets.length, 0);
    assert.equal(await confirmations.handlePaymentApproved({ supabase: chat.db, orderKind: "book", orderId: "b1" }), null);
  });
});

test("approval prepares both reminders, sends none while the flag is off, and the chat claims none", async () => {
  await withFlag(undefined, async () => {
    const tables = { ...orders("awaiting_transfer"), ...staff() };
    const queued = [];
    const sentBefore = outbox.length;
    await withChat({ tables, model: askStatus }, async (chat) => {
      await verified(chat);
      await chat.say(BANK_TEXT);
      const approve = () =>
        confirmations.handlePaymentApproved({ supabase: chat.db, emailQueue: { enqueue: async (m) => queued.push(m) }, orderKind: "book", orderId: "b1", approvedBy: "admin" });
      const result = await approve();
      assert.deepEqual(result.emails.map((e) => [e.to, e.state]), [["Tomasz Koszel", "disabled"], ["Natalia Znojkiewicz", "disabled"]]);
      assert.equal(await approve(), null);
      assert.equal(queued.length, 0);
      assert.equal(outbox.length, sentBefore);

      tables.book_orders[0].status = "paid";
      const res = await chat.say("Jaki jest status zamówienia?");
      assert.match(res.reply, /zostało zatwierdzone/);
      assert.doesNotMatch(res.reply, /Tomasz|Natalia|jutro/);
    });
  });
});

test("flag on: both reminders are queued once and only then the chat names them and the deadline", async () => {
  await withFlag("true", async () => {
    const tables = { ...orders("awaiting_transfer"), ...staff() };
    const queued = [];
    await withChat({ tables, model: askStatus }, async (chat) => {
      await verified(chat);
      await chat.say(BANK_TEXT);
      const args = { supabase: chat.db, emailQueue: { enqueue: async (m) => queued.push(m) }, orderKind: "book", orderId: "b1" };
      await confirmations.handlePaymentApproved(args);
      await confirmations.handlePaymentApproved(args);
      assert.deepEqual(queued.map((m) => [m.recipientEmail, m.templateKey]), [["tomasz@example.test", "transfer_booked"], ["natalia@example.test", "ship_parcel"]]);
      assert.ok(queued.every((m) => m.html.includes("K-77") && !m.html.includes("1090")));

      tables.book_orders[0].status = "paid";
      assert.match((await chat.say("Jaki jest status zamówienia?")).reply, /Tomasz Koszel i Natalia Znojkiewicz dostali przypomnienie, a paczka powinna wyjść najpóźniej jutro/);
      const order = { orderKind: "book", id: "b1", status: "paid", label: "zamówienie K-77" };
      const later = (days) => confirmations.describeProgress(order, tables[CONFIRMATIONS], Date.now() + days * 86_400_000);
      assert.match(later(1), /najpóźniej dzisiaj/);
      assert.doesNotMatch(later(3), /jutro|dzisiaj/);
    });
  });
});

test("missing recipient address stops only that e-mail and the chat claims nothing", async () => {
  await withFlag("true", async () => {
    const tables = { ...orders("paid"), ...staff(), [CONFIRMATIONS]: [{ id: 1, kind: "confirmation", order_kind: "book", order_id: "b1", status: "pending" }] };
    tables.employees[1].email = "";
    const queued = [];
    const result = await confirmations.handlePaymentApproved({ supabase: makeDb(tables), emailQueue: { enqueue: async (m) => queued.push(m) }, orderKind: "book", orderId: "b1" });
    assert.deepEqual(result.emails.map((e) => e.state), ["queued", "missing_address"]);
    assert.equal(queued.length, 1);
    assert.doesNotMatch(await verifiedReply(tables, "paczka"), /Tomasz|Natalia|jutro/);
  });
});

test("rejected confirmation: the visitor is asked for a new one", async () => {
  const tables = { ...orders("awaiting_transfer"), [CONFIRMATIONS]: [{ id: 1, kind: "confirmation", order_kind: "book", order_id: "b1", status: "pending" }] };
  assert.equal((await confirmations.reject(makeDb(tables), 1)).order_id, "b1");
  assert.equal(await confirmations.reject(makeDb(tables), 1), null);
  assert.match(await verifiedReply(tables, "paczka"), /Nie udało się przyjąć.*Wyślij proszę nowe/);
});

test("handoff only for CEEA matters the chat cannot answer", async () => {
  const escalate = (dotyczy_ceea) => () => toolCall("eskaluj", { powod: "x", dotyczy_ceea });
  await withChat({ model: escalate(true) }, async ({ say }) => {
    assert.equal((await say("Chcę zaproponować współpracę przy kursach CEEA")).action, "escalate");
    for (const text of ["Gdzie jest moja paczka?", "Czy jestem zapisana na kurs?", "Czy moja płatność dotarła?"]) {
      const res = await say(text);
      assert.equal(res.action, "reply", text);
      assert.match(res.reply, /adres e-mail/, text);
    }
  });
  await withChat({ model: escalate(false) }, async ({ say, tickets }) => {
    const res = await say("Podaj przepis na sernik");
    assert.equal(res.action, "reply");
    assert.match(res.reply, /pomagam tylko w sprawach CEEA/);
    assert.equal(tickets.length, 0);
  });
});
