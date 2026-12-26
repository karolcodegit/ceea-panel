const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const ejs = require("ejs");
const viewHelpers = require("../../view-helpers");

const ROOT = path.resolve(__dirname, "../../../..");
const PENDING_VIEW = path.join(ROOT, "admin-v2/features/invoices/views/pending.ejs");
const STAGE_VIEW = path.join(ROOT, "admin-v2/features/invoices/views/stage.ejs");
const LEGACY_VIEW = path.join(ROOT, "views/admin-faktury.ejs");
const MODAL_SCRIPT = path.join(ROOT, "admin-v2/shared/scripts/invoice-modal.js");

const XSS_ITEM = {
  id: "11111111-2222-3333-4444-555555555555",
  orderNumber: "ORD-1'\"<img src=x onerror=alert(9)>",
  participant: "Jan'\"><img src=x onerror=alert(1)>",
  email: "jan'\"@example.com",
  buyerName: "ACME'); alert(1); //</script><script>alert(2)</script>\" onmouseover=\"alert(3)",
  nip: "123'\"><svg/onload=alert(4)>",
  address: "ul. Testowa 1' \" </script><script>alert(5)</script>",
  course: "Kurs 1 <script>alert(6)</script>",
  courseId: "kurs-1",
  amount: 500,
  status: "paid",
  invoice: null,
  ksef: "not_sent",
  invoiceStatus: "missing",
  invoiceStatusLabel: "do wystawienia",
  href: "/platnosci/kursy/11111111-2222-3333-4444-555555555555",
  createAction: "/faktury/11111111-2222-3333-4444-555555555555/faktura",
};

function decodeHtmlAttr(value) {
  return value
    .replace(/&#34;|&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

function readAttr(tagHtml, name) {
  const match = tagHtml.match(new RegExp(`${name}="([^"]*)"`));
  assert.ok(match, `expected attribute ${name} in ${tagHtml}`);
  return decodeHtmlAttr(match[1]);
}

function assertSafeInvoiceHtml(html) {
  assert.equal(/\bonclick\s*=/i.test(html), false, "rendered view must not use inline onclick handlers");
  assert.equal(/<script>alert\(/i.test(html), false, "payload script tag must be escaped");
  assert.equal(/<img src=x/i.test(html), false, "payload img tag must be escaped");
  assert.equal(/<svg\/onload=/i.test(html), false, "payload svg tag must be escaped");
  assert.equal(/\sonmouseover="alert\(/i.test(html), false, "payload event attribute must not break out");
  assert.match(html, /<script src="\/v2\/assets\/shared\/scripts\/invoice-modal\.js" defer><\/script>/);

  const buttonMatch = html.match(/<button\b[^>]*data-open-invoice-modal[\s\S]*?>Generuj<\/button>/);
  assert.ok(buttonMatch, "expected Generuj button with data-open-invoice-modal");
  const buttonTag = buttonMatch[0];

  assert.equal(readAttr(buttonTag, "data-payment-id"), XSS_ITEM.id);
  assert.equal(
    readAttr(buttonTag, "data-action"),
    `/ceea-poznan-admin/faktury/${XSS_ITEM.id}/faktura`
  );
  assert.equal(readAttr(buttonTag, "data-buyer-name"), XSS_ITEM.buyerName);
  assert.equal(readAttr(buttonTag, "data-nip"), XSS_ITEM.nip);
  assert.equal(readAttr(buttonTag, "data-address"), XSS_ITEM.address);
}

test("SEC-01: admin-v2 pending.ejs escapes registration/invoice data and removes inline JSON onclick", async () => {
  const html = await ejs.renderFile(PENDING_VIEW, {
    items: [XSS_ITEM],
    courses: [{ course_id: "kurs-1", title: "Kurs 1" }],
    summary: { count: 1, amount: 500 },
    query: {},
    modulePrefix: "/ceea-poznan-admin",
    csrfToken: "csrf-test-token",
    h: viewHelpers,
  });

  assertSafeInvoiceHtml(html);
});

test("SEC-01: admin-v2 stage.ejs escapes registration/invoice data and removes inline JSON onclick", async () => {
  const html = await ejs.renderFile(STAGE_VIEW, {
    items: [XSS_ITEM],
    courses: [{ course_id: "kurs-1", title: "Kurs 1" }],
    query: {},
    modulePrefix: "/ceea-poznan-admin",
    csrfToken: "csrf-test-token",
    h: viewHelpers,
  });

  assertSafeInvoiceHtml(html);
});

test("SEC-01: legacy views/admin-faktury.ejs embeds JSON safely and avoids inline modal onclick", () => {
  const source = fs.readFileSync(LEGACY_VIEW, "utf8");
  assert.equal(/\bonclick\s*=\s*["']openModal\(/i.test(source), false);
  assert.equal(/\bonclick\s*=\s*["']closeModal\(/i.test(source), false);
  assert.match(source, /<script type="application\/json" id="invoicesData">/);

  // Verify the template's JSON escaping prevents </script> breakout.
  const snippet = source.match(/<% const safeJson[\s\S]*?<script type="application\/json" id="invoicesData"><%- safeJson\(invoices\) %><\/script>/);
  assert.ok(snippet, "expected safeJson script block in admin-faktury.ejs");
  const rendered = ejs.render(snippet[0], {
    invoices: [{ id: XSS_ITEM.id, invoiceData: { name: XSS_ITEM.buyerName, nip: XSS_ITEM.nip } }],
  });
  assert.equal(/<\/script><script>/i.test(rendered), false);
  const jsonText = rendered.match(/<script type="application\/json" id="invoicesData">([\s\S]*)<\/script>/)[1];
  const parsed = JSON.parse(jsonText);
  assert.equal(parsed[0].invoiceData.name, XSS_ITEM.buyerName);
});

test("SEC-01: invoice-modal.js safely populates inputs from data-* attributes, blocks unsafe actions, and closes", () => {
  const scriptCode = fs.readFileSync(MODAL_SCRIPT, "utf8");
  const listeners = {};
  const classSet = new Set(["v2-preview-modal", "hidden"]);
  const formAttrs = {};
  const inputs = {
    mName: { value: "", focused: false, focus() { this.focused = true; } },
    mNip: { value: "" },
    mAddress: { value: "" },
  };
  const modal = {
    classList: {
      add(c) { classSet.add(c); },
      remove(c) { classSet.delete(c); },
      contains(c) { return classSet.has(c); },
    },
    querySelector(sel) {
      if (sel === "form") {
        return {
          setAttribute(k, v) { formAttrs[k] = v; },
        };
      }
      return null;
    },
  };

  const sandbox = {
    window: {},
    document: {
      getElementById(id) {
        if (id === "invoiceModal") return modal;
        return inputs[id] || null;
      },
      addEventListener(type, fn) {
        listeners[type] = listeners[type] || [];
        listeners[type].push(fn);
      },
    },
  };

  vm.runInNewContext(scriptCode, sandbox);
  assert.equal(typeof listeners.click?.[0], "function");
  assert.equal(typeof listeners.keydown?.[0], "function");

  const makeButton = (attrs) => ({
    getAttribute(name) { return Object.prototype.hasOwnProperty.call(attrs, name) ? attrs[name] : null; },
    closest(selector) { return selector === "[data-open-invoice-modal]" ? this : null; },
  });

  // Unsafe action must be rejected.
  const badButton = makeButton({
    "data-action": "javascript:alert(1)",
    "data-buyer-name": XSS_ITEM.buyerName,
  });
  listeners.click[0]({ target: badButton });
  assert.equal(classSet.has("hidden"), true);
  assert.equal(formAttrs.action, undefined);

  // Protocol-relative action must be rejected.
  const protoRelButton = makeButton({
    "data-action": "//evil.example/faktura",
    "data-buyer-name": XSS_ITEM.buyerName,
  });
  listeners.click[0]({ target: protoRelButton });
  assert.equal(classSet.has("hidden"), true);
  assert.equal(formAttrs.action, undefined);

  // Safe relative action populates plain input values and opens modal.
  const goodButton = makeButton({
    "data-action": `/ceea-poznan-admin/faktury/${XSS_ITEM.id}/faktura`,
    "data-buyer-name": XSS_ITEM.buyerName,
    "data-nip": XSS_ITEM.nip,
    "data-address": XSS_ITEM.address,
  });
  listeners.click[0]({ target: goodButton });
  assert.equal(classSet.has("hidden"), false);
  assert.equal(formAttrs.action, `/ceea-poznan-admin/faktury/${XSS_ITEM.id}/faktura`);
  assert.equal(inputs.mName.value, XSS_ITEM.buyerName);
  assert.equal(inputs.mNip.value, XSS_ITEM.nip);
  assert.equal(inputs.mAddress.value, XSS_ITEM.address);
  assert.equal(inputs.mName.focused, true);

  // Escape closes the modal.
  listeners.keydown[0]({ key: "Escape" });
  assert.equal(classSet.has("hidden"), true);

  // Reopen and close via close button / backdrop.
  listeners.click[0]({ target: goodButton });
  assert.equal(classSet.has("hidden"), false);
  listeners.click[0]({
    target: {
      closest(selector) { return selector === "[data-close-invoice-modal]" ? this : null; },
    },
  });
  assert.equal(classSet.has("hidden"), true);
});
