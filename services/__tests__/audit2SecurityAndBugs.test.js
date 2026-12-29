const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const ejs = require("ejs");
const speakeasy = require("speakeasy");

const { toCsv } = require("../../utils/csv");
const { sanitizeHttpUrl, sanitizeRelativeOrHttpUrl } = require("../../utils/safeUrl");
const { sanitizeHeaderField, getLogoBuffer } = require("../mailer");
const { isSafeCloudinaryPath } = require("../../admin/server/modules/media");
const { ensureShipmentHandler } = require("../bookOrderOps");
const paymentsAdmin = require("../../admin/server/services/payments");
const invoicesAdmin = require("../../admin/server/services/invoices");
const booksService = require("../books");
const sponsorsService = require("../sponsors");
const coursesService = require("../courses");
const { resolveInvoiceTitle, resolveSellerInfo } = require("../payments");
const { getTemplate } = require("../email");
const { notificationHref } = require("../notificationLinks");
const { TIME_ZONE } = require("../panelCalendar");
const userRouter = require("../../routes/user");
const authRouter = require("../../routes/auth");
const { safeJson } = require("../../admin/server/view-helpers");

const ROOT = path.join(__dirname, "../..");

test("SEC-06: kurs-form-scripts.ejs safely encodes JSON and avoids script breakout", () => {
  const tpl = fs.readFileSync(path.join(ROOT, "views/partials/kurs-form-scripts.ejs"), "utf8");
  const evil = "</script><script>alert(1)</script>";
  const rendered = ejs.render(tpl, {
    safeJson,
    ev: {
      days: [{ date: evil, events: [{ title: evil, speaker: evil }] }],
      prices: [{ name: evil, amount: 100 }],
      meals: [{ name: evil, dishes: [{ name: evil }] }],
      gallery: ["javascript:alert(1)", "https://example.com/ok.jpg"],
    },
    course: { id: "c1", title: evil },
    cloudName: "demo",
    uploadPreset: "preset",
    adminPrefix: "/ceea-poznan-admin",
  });
  assert.doesNotMatch(rendered, /<\/script><script>alert\(1\)<\/script>/i);
  assert.match(rendered, /<script type="application\/json" id="kursFormData">/);
});

test("SEC-08, SEC-10, SEC-11, SEC-12: user auth ilike escaping, session regenerate, one-time reset, anti-enumeration", () => {
  assert.equal(userRouter._helpers.escapeIlikeLiteral("a%b_c\\d"), "a\\%b\\_c\\\\d");
  assert.equal(userRouter._helpers.normalizeEmail("  Jan@Example.PL "), "jan@example.pl");

  const src = fs.readFileSync(path.join(ROOT, "routes/user.js"), "utf8");
  assert.match(src, /req\.session\.regenerate/);
  assert.match(src, /issuePasswordReset\(user\)/);
  assert.doesNotMatch(src, /sendPasswordEmail\(user\.email, raw\)/);
  // First login without a password still sends the setup link; accounts that
  // already have a password get a reset mail only when reset=true.
  assert.match(src, /const needsSetup = !user\.password_hash/);
  assert.match(src, /if \(!needsSetup && !reset\) return password\(\)/);
  assert.doesNotMatch(src, /if\s*\(!reset\)\s*return password\(\)/);
  // RODO export includes book_orders (INF-02)
  assert.match(src, /\{ user, enrollments, payments, book_orders \}/);
  // book_orders has no paid_at column; selecting it silently empties the export
  const bookOrderSelects = [...src.matchAll(/\.from\("book_orders"\)\s*\.select\("([^"]*)"\)/g)];
  assert.ok(bookOrderSelects.length > 0);
  for (const [, columns] of bookOrderSelects) assert.doesNotMatch(columns, /\bpaid_at\b/);
});

test("SEC-09: ensureShipmentHandler fails closed, validates dedicated secret, hides 500 details", async () => {
  const prevDedicated = process.env.BOOK_ORDER_INTERNAL_SECRET;
  const prevLegacy = process.env.CEEA_ADMIN_KEY;
  try {
    delete process.env.BOOK_ORDER_INTERNAL_SECRET;
    delete process.env.CEEA_ADMIN_KEY;

    const run = async (headers = {}, body = {}) => {
      let statusCode = 200;
      let payload = null;
      const req = {
        headers,
        body,
        get(name) {
          return headers[String(name).toLowerCase()] || headers[name] || "";
        },
      };
      const res = {
        status(code) {
          statusCode = code;
          return this;
        },
        json(obj) {
          payload = obj;
          return this;
        },
      };
      await ensureShipmentHandler(req, res);
      return { statusCode, payload };
    };

    const r503 = await run({}, { orderId: "1" });
    assert.equal(r503.statusCode, 503);

    process.env.BOOK_ORDER_INTERNAL_SECRET = "k".repeat(36);
    const r401 = await run({ "x-internal-secret": "wrong" }, { orderId: "1" });
    assert.equal(r401.statusCode, 401);

    const r400 = await run({ "x-internal-secret": "k".repeat(36) }, {});
    assert.equal(r400.statusCode, 400);
  } finally {
    if (prevDedicated === undefined) delete process.env.BOOK_ORDER_INTERNAL_SECRET;
    else process.env.BOOK_ORDER_INTERNAL_SECRET = prevDedicated;
    if (prevLegacy === undefined) delete process.env.CEEA_ADMIN_KEY;
    else process.env.CEEA_ADMIN_KEY = prevLegacy;
  }
});

test("SEC-13: CSV export neutralizes spreadsheet formulas across all services", () => {
  const rows = [{ A: "=HYPERLINK(\"http://evil\")", B: "+1+1", C: "-2", D: "@SUM(A1)", E: "\t=cmd", F: "normal;semi" }];
  for (const fn of [toCsv, paymentsAdmin.toCsv, invoicesAdmin.toCsv, booksService.toCsv, sponsorsService.toCsv]) {
    const out = fn(rows);
    assert.match(out, /'=HYPERLINK/);
    assert.match(out, /'\+1\+1/);
    assert.match(out, /'-2/);
    assert.match(out, /'@SUM\(A1\)/);
    assert.match(out, /"normal;semi"/);
  }
});

test("SEC-14: URL sanitization rejects javascript:/data:/protocol-relative URLs", async () => {
  assert.equal(sanitizeHttpUrl("javascript:alert(1)"), null);
  assert.equal(sanitizeHttpUrl("data:text/html,<h1>x</h1>"), null);
  assert.equal(sanitizeHttpUrl("//evil.example/x"), null);
  assert.equal(sanitizeHttpUrl("https://ceea.org.pl/ok"), "https://ceea.org.pl/ok");

  assert.equal(sanitizeRelativeOrHttpUrl("//evil.example"), null);
  assert.equal(sanitizeRelativeOrHttpUrl("javascript:alert(1)"), null);
  assert.equal(sanitizeRelativeOrHttpUrl("/platnosci/1"), "/platnosci/1");
  assert.equal(notificationHref({ type: "payment", link: "javascript:alert(1)" }, "/admin"), "/admin/platnosci");

  await assert.rejects(
    () => coursesService.addMaterial({}, "c1", { title: "Bad", url: "javascript:alert(1)" }),
    /URL/i
  );
  await assert.rejects(
    () => sponsorsService.saveSponsor({}, { name: "Sp", website_url: "javascript:alert(1)" }),
    /URL/i
  );
  await assert.rejects(
    () => booksService.saveBook({}, { name: "Book", author: "Autor", price: "50", image_url: "javascript:alert(1)" }),
    /URL/i
  );
});

test("SEC-16: pinned CDN assets include SRI integrity + crossorigin and key reveal uses POST + no-store", () => {
  const mailStage = fs.readFileSync(path.join(ROOT, "admin/features/mail/views/stage.ejs"), "utf8");
  assert.match(mailStage, /quill\.snow\.css" rel="stylesheet" integrity="sha384-[^"]+" crossorigin="anonymous"/);
  assert.match(mailStage, /quill\.min\.js" integrity="sha384-[^"]+" crossorigin="anonymous"/);

  const legacy = fs.readFileSync(path.join(ROOT, "admin/features/home/views/legacy.ejs"), "utf8");
  assert.match(legacy, /chart\.umd\.min\.js" integrity="sha384-[^"]+" crossorigin="anonymous"/);

  for (const rel of [
    "admin/features/sponsors/views/stage.ejs",
    "admin/features/books/views/stage.ejs",
    "admin/features/invoices/views/stage.ejs",
    "admin/features/payments/views/list.ejs",
  ]) {
    const html = fs.readFileSync(path.join(ROOT, rel), "utf8");
    assert.match(html, /script\.integrity = 'sha384-[^']+'/);
    assert.match(html, /script\.crossOrigin = 'anonymous'/);
  }

  const settingsMod = fs.readFileSync(path.join(ROOT, "admin/server/modules/settings.js"), "utf8");
  assert.match(settingsMod, /router\.post\("\/ustawienia\/klucze\/:id\/wartosc"/);
  assert.match(settingsMod, /no-store/);
});

test("SEC-17: TOTP replay protection accepts a code once and blocks immediate replay", () => {
  const secret = speakeasy.generateSecret({ length: 20 }).base32;
  const token = speakeasy.totp({ secret, encoding: "base32" });
  const admin = { email: `totp-test-${Date.now()}@ceea.org.pl`, secret };
  const { verifyTotpWithReplayProtection } = authRouter._helpers;

  const first = verifyTotpWithReplayProtection(admin, token);
  assert.equal(first, true);
  const second = verifyTotpWithReplayProtection(admin, token);
  assert.equal(second, false);
});

test("SEC-18, SEC-19, NEW-10: header CRLF stripping, Cloudinary path traversal block, local logo, timeouts, no personal emails", async () => {
  assert.equal(sanitizeHeaderField('Jan\r\nBcc: evil@x.com "quote"'), "Jan Bcc: evil@x.com quote");

  assert.equal(isSafeCloudinaryPath("books/cover-1.jpg"), true);
  assert.equal(isSafeCloudinaryPath("books/../private/secret"), false);
  assert.equal(isSafeCloudinaryPath("books//cover.jpg"), false);
  assert.equal(isSafeCloudinaryPath("books\\cover.jpg"), false);
  assert.equal(isSafeCloudinaryPath("other/file.jpg"), false);

  const logo = await getLogoBuffer();
  assert.ok(Buffer.isBuffer(logo) && logo.length > 100);

  for (const rel of [
    "services/mailer.js",
    "services/mailHelpers.js",
    "routes/admin.js",
    "admin/server/root-router.js",
    "admin/server/router.js",
  ]) {
    const src = fs.readFileSync(path.join(ROOT, rel), "utf8");
    assert.doesNotMatch(src, /natalia\.znojkiewicz@gmail\.com/);
    assert.doesNotMatch(src, /karol\.znojkiewicz@outlook\.com/);
  }

  assert.match(fs.readFileSync(path.join(ROOT, "services/inpost.js"), "utf8"), /AbortSignal\.timeout/);
  assert.match(fs.readFileSync(path.join(ROOT, "admin/server/services/polpoMail.js"), "utf8"), /AbortSignal\.timeout/);
  assert.match(fs.readFileSync(path.join(ROOT, "admin/server/modules/media.js"), "utf8"), /AbortSignal\.timeout/);
});

test("NEW-05 & NEW-08: tickets checks DB errors safely and command-center validates nav hrefs", () => {
  const ticketsSrc = fs.readFileSync(path.join(ROOT, "admin/server/modules/tickets.js"), "utf8");
  assert.doesNotMatch(ticketsSrc, /error:\s*err\.message/);
  assert.match(ticketsSrc, /const \{ error \} = await supabase/);

  const ccSrc = fs.readFileSync(path.join(ROOT, "admin/features/home/scripts/command-center.js"), "utf8");
  assert.match(ccSrc, /function normalizeNavHref/);
});

test("BUG-03 & BUG-08: cancelCoursePayment rejects already paid & cancels enrollment; cancelOrder marks shipped/completed as wasPaid", async () => {
  // BUG-03: already paid payment rejected
  const paidDb = {
    from(table) {
      if (table === "payments") {
        return {
          select: () => ({ eq: () => ({ single: async () => ({ data: { id: "p1", status: "paid" }, error: null }) }) }),
        };
      }
      throw new Error(`Unexpected table ${table}`);
    },
  };
  await assert.rejects(() => paymentsAdmin.cancelCoursePayment(paidDb, "p1"), /Opłaconej płatności nie można anulować/);

  // BUG-03: awaiting_transfer payment canceled + enrollment canceled when no other paid payment exists
  let enrollmentCanceled = false;
  const awaitingDb = {
    from(table) {
      if (table === "payments") {
        return {
          select(cols) {
            if (cols === "id") {
              return {
                eq: () => ({
                  eq: () => ({
                    eq: () => ({
                      limit: () => ({ maybeSingle: async () => ({ data: null, error: null }) }),
                    }),
                  }),
                }),
              };
            }
            return {
              eq: () => ({
                single: async () => ({
                  data: { id: "p2", status: "awaiting_transfer", user_id: "u1", course_id: "c1" },
                  error: null,
                }),
              }),
            };
          },
          update() {
            return {
              eq: () => ({
                in: () => ({
                  select: () => ({ maybeSingle: async () => ({ data: { id: "p2" }, error: null }) }),
                }),
              }),
            };
          },
        };
      }
      if (table === "enrollments") {
        return {
          update() {
            enrollmentCanceled = true;
            return { eq: () => ({ eq: async () => ({ error: null }) }) };
          },
        };
      }
      return {};
    },
  };
  await paymentsAdmin.cancelCoursePayment(awaitingDb, "p2");
  assert.equal(enrollmentCanceled, true);

  // BUG-08: cancelOrder treats shipped/completed as wasPaid = true
  const mailerMod = require("../mailer");
  const origSend = mailerMod.sendOrderCanceledEmail;
  let capturedOpts = null;
  mailerMod.sendOrderCanceledEmail = async (_to, _order, opts) => {
    capturedOpts = opts;
  };
  try {
    const shippedDb = {
      from(table) {
        if (table === "book_orders") {
          return {
            select: () => ({
              eq: () => ({
                single: async () => ({
                  data: { id: "o1", status: "shipped", email: "jan@example.com", inpost_shipment_id: null },
                  error: null,
                }),
              }),
            }),
            update: () => ({ eq: async () => ({ error: null }) }),
          };
        }
        return {};
      },
    };
    await paymentsAdmin.cancelOrder(shippedDb, "o1");
    assert.equal(capturedOpts?.wasPaid, true);
  } finally {
    mailerMod.sendOrderCanceledEmail = origSend;
  }
});

test("BUG-04, BUG-05, BUG-06, BUG-07, BUG-09: manual enrollment visible, invoice title/seller, PLN amount, Warsaw TZ, materials link", async () => {
  // BUG-04
  const merged = coursesService.mergeParticipants(
    [
      { id: "e-manual", user_id: "u-manual", status: "active", enrolled_at: "2026-12-01", users: { email: "m@x.pl", name: "Manual" } },
      { id: "e-unpaid", user_id: "u-unpaid", status: "active", enrolled_at: "2026-12-01", users: { email: "u@x.pl", name: "Unpaid" } },
      { id: "e-paid", user_id: "u-paid", status: "active", enrolled_at: "2026-12-01", users: { email: "p@x.pl", name: "Paid" } },
    ],
    [
      { id: "p-unpaid", user_id: "u-unpaid", status: "awaiting_transfer", created_at: "2026-12-01" },
      { id: "p-paid", user_id: "u-paid", status: "paid", amount: 500, created_at: "2026-12-01" },
    ]
  );
  const emails = merged.map((r) => r.email).sort();
  assert.deepEqual(emails, ["m@x.pl", "p@x.pl"]);

  // BUG-05
  const titleCourse = await resolveInvoiceTitle(
    {
      from: () => ({
        select: () => ({
          eq: () => ({ maybeSingle: async () => ({ data: { courses: { title: "Kurs I" } } }) }),
        }),
      }),
    },
    { payment_id: "pay-1" }
  );
  assert.equal(titleCourse, "Kurs I");
  const titleBook = await resolveInvoiceTitle(
    {
      from: () => ({
        select: () => ({
          eq: () => ({ maybeSingle: async () => ({ data: { order_number: "KS-2026-001" } }) }),
        }),
      }),
    },
    { book_order_id: "bo-1" }
  );
  assert.equal(titleBook, "Zamówienie książek KS-2026-001");
  const seller = resolveSellerInfo({
    name_company: "Fundacja Test",
    street: "Testowa",
    number_home: "1",
    zip_code: "60-001",
    city: "Poznań",
    nip: "1234567890",
  });
  assert.equal(seller.name, "Fundacja Test");
  assert.equal(seller.nip, "1234567890");
  assert.equal(seller.address, "Testowa 1, 60-001 Poznań");

  // BUG-06
  const accessSrc = fs.readFileSync(path.join(ROOT, "services/access.js"), "utf8");
  assert.doesNotMatch(accessSrc, /amountPln\)\s*\*\s*100/);

  // BUG-07
  assert.equal(TIME_ZONE, "Europe/Warsaw");

  // BUG-09
  const matTpl = getTemplate("materials");
  assert.match(matTpl.defaults({ course: { title: "Kurs I" } }).values.ctaUrl, /\/kursy$/);
  const mailModSrc = fs.readFileSync(path.join(ROOT, "admin/server/modules/mail.js"), "utf8");
  assert.match(mailModSrc, /seenEmails/);
});
