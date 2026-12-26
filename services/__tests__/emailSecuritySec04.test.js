const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const ejs = require("ejs");

const { sanitizeEmailHtml } = require("../email/sanitizeHtml");
const { renderEmail, safeHref } = require("../email/layout");
const { getTemplate, getTemplateDefaults, renderTemplate } = require("../email");
const { helpers: mailHelpers } = require("../../routes/maile");
const viewHelpers = require("../../admin-v2/server/view-helpers");

const ROOT = path.resolve(__dirname, "../..");
const V2_MAIL_VIEW = path.join(ROOT, "admin-v2/features/mail/views/stage.ejs");
const LEGACY_MAIL_VIEW = path.join(ROOT, "views/admin-maile.ejs");
const V2_MAIL_MODULE = path.join(ROOT, "admin-v2/server/modules/mail.js");
const LEGACY_MAIL_ROUTE = path.join(ROOT, "routes/maile.js");

test("SEC-04 sanitizeEmailHtml: preserves benign Quill and rich email formatting", () => {
  const input = [
    "<h2>Plan spotkania</h2>",
    '<p align="center">Zapraszamy na <strong>kurs</strong> <em>CEEA</em> <u>Poznań</u>!<br>Szczegóły &amp; program:</p>',
    '<ol start="2" type="A"><li>Rejestracja</li><li>Wykłady</li></ol>',
    "<ul><li>Skrypty</li><li>Certyfikat</li></ul>",
    '<p>Link: <a href="https://ceea.org.pl/kurs?a=1&amp;b=2" target="_blank" title="Strona kursu">ceea.org.pl</a></p>',
    '<p>Kontakt: <a href="mailto:sekretariat@ceea.org.pl">Napisz do nas</a></p>',
    '<table width="100%"><thead><tr><th align="left">Dzień</th><th colspan="2">Godziny</th></tr></thead><tbody><tr><td>Sobota</td><td>9:00</td><td>17:00</td></tr></tbody></table>',
    '<p><img src="https://res.cloudinary.com/demo/image/upload/banner.png" alt="Baner CEEA" width="520" height="180" /></p>',
    "<blockquote><p>Ważna uwaga</p></blockquote>",
  ].join("");

  const out = sanitizeEmailHtml(input);

  assert.match(out, /<h2>Plan spotkania<\/h2>/);
  assert.match(out, /<p align="center">Zapraszamy na <strong>kurs<\/strong> <em>CEEA<\/em> <u>Poznań<\/u>!<br \/>Szczegóły &amp; program:<\/p>/);
  assert.match(out, /<ol start="2" type="A"><li>Rejestracja<\/li><li>Wykłady<\/li><\/ol>/);
  assert.match(out, /<ul><li>Skrypty<\/li><li>Certyfikat<\/li><\/ul>/);
  assert.match(
    out,
    /<a href="https:\/\/ceea\.org\.pl\/kurs\?a=1&amp;b=2" target="_blank" rel="noopener noreferrer" title="Strona kursu">ceea\.org\.pl<\/a>/
  );
  assert.match(
    out,
    /<a href="mailto:sekretariat@ceea\.org\.pl" rel="noopener noreferrer">Napisz do nas<\/a>/
  );
  assert.match(out, /<table width="100%"><thead><tr><th align="left">Dzień<\/th><th colspan="2">Godziny<\/th><\/tr><\/thead>/);
  assert.match(
    out,
    /<img src="https:\/\/res\.cloudinary\.com\/demo\/image\/upload\/banner\.png" alt="Baner CEEA" width="520" height="180" \/>/
  );
  assert.match(out, /<blockquote><p>Ważna uwaga<\/p><\/blockquote>/);
});

test("SEC-04 sanitizeEmailHtml: strips script, iframe, object, embed, style, svg, math, and comments", () => {
  const payloads = [
    '<p>Ok</p><script>alert("xss")</script>',
    '<script type="text/javascript">fetch("/ceea-poznan-admin/ustawienia")</script><p>After</p>',
    "<scr<script>ipt>alert(1)</script>",
    '<iframe srcdoc="<script>alert(1)</script>" src="https://evil.example"></iframe>',
    '<object data="javascript:alert(1)"><param name="x" value="y">fallback</object>',
    '<embed src="https://evil.example/a.swf" type="application/x-shockwave-flash">',
    "<style>body { background: url(javascript:alert(1)); display: none; }</style><p>Safe</p>",
    '<svg onload="alert(1)"><svg></svg><script>alert(2)</script></svg><p>AfterSvg</p>',
    "<svg/onload=alert(1) /><b>Bold</b>",
    "<math><mtext><script>alert(1)</script></mtext></math>",
    '<noscript><img src=x onerror=alert(1)></noscript>',
    '<template><script>alert(1)</script></template>',
    "<!--><script>alert(1)</script><!-- secret --><span>Text</span>",
    '<form action="https://evil.example"><input name="x"><button onclick="alert(1)">Go</button></form>',
  ];

  for (const payload of payloads) {
    const out = sanitizeEmailHtml(payload);
    assert.equal(/<(?:script|iframe|object|embed|style|svg|math|noscript|template|form|input|button)\b/i.test(out), false, `disallowed tag leaked for: ${payload} -> ${out}`);
    assert.equal(/alert\(/i.test(out) && /<script/i.test(out), false, `script leaked for: ${payload}`);
    assert.equal(/\bon[a-z]+\s*=/i.test(out), false, `event handler leaked for: ${payload} -> ${out}`);
    assert.equal(/<!--/.test(out), false, `comment leaked for: ${payload}`);
  }

  assert.equal(sanitizeEmailHtml('<p>Ok</p><script>alert("xss")</script>'), "<p>Ok</p>");
  assert.equal(
    sanitizeEmailHtml("<style>body{display:none}</style><p>Safe</p>"),
    "<p>Safe</p>"
  );
  assert.equal(
    sanitizeEmailHtml('<svg onload="alert(1)"><svg></svg><script>alert(2)</script></svg><p>AfterSvg</p>'),
    "<p>AfterSvg</p>"
  );
  assert.equal(
    sanitizeEmailHtml("<svg/onload=alert(1) /><b>Bold</b>"),
    "<b>Bold</b>"
  );
  assert.equal(
    sanitizeEmailHtml("<!--><script>alert(1)</script><!-- comment --><span>Text</span>"),
    "<span>Text</span>"
  );
});

test("SEC-04 sanitizeEmailHtml: blocks event handlers, style/class injection, and dangerous URL schemes", () => {
  const dirty = [
    '<p onclick="alert(1)" onmouseover=alert(2) style="position:fixed;inset:0" class="card" id="x">Hello</p>',
    '<a href="javascript:alert(1)" target="_top">JS</a>',
    '<a href="JaVaScRiPt:alert(1)">JS2</a>',
    '<a href="&#106;avascript:alert(1)">EntityDec</a>',
    '<a href="&#0000000106avascript:alert(1)">EntityPadded</a>',
    '<a href="&#x6a;avascript:alert(1)">EntityHex</a>',
    '<a href="java&#x09;script:alert(1)">TabObf</a>',
    '<a href="java\nscript:alert(1)">NewlineObf</a>',
    '<a href="vbscript:msgbox(1)">VBS</a>',
    '<a href="data:text/html,<script>alert(1)</script>">DataLink</a>',
    '<a href="//evil.example/phish">ProtoRel</a>',
    '<img src="x" onerror="alert(1)">',
    '<img src="javascript:alert(1)" alt="bad">',
    '<img src="data:image/svg+xml;base64,PHN2ZyBvbmxvYWQ9YWxlcnQoMSk+PC9zdmc+" alt="svgdata">',
    '<img src="mailto:test@example.com" alt="mailtoimg">',
    '<img src="https://ceea.org.pl/ok.png" onerror=alert(1) style="width:100%" />',
  ].join("");

  const out = sanitizeEmailHtml(dirty);

  assert.equal(/\bon[a-z]+\s*=/i.test(out), false, `event handler found in: ${out}`);
  assert.equal(/\bstyle\s*=/i.test(out), false, `style attr found in: ${out}`);
  assert.equal(/\bclass\s*=/i.test(out), false, `class attr found in: ${out}`);
  assert.equal(/\bid\s*=/i.test(out), false, `id attr found in: ${out}`);
  assert.equal(/javascript:/i.test(out), false, `javascript: leaked in: ${out}`);
  assert.equal(/vbscript:/i.test(out), false, `vbscript: leaked in: ${out}`);
  assert.equal(/data:/i.test(out), false, `data: leaked in: ${out}`);
  assert.equal(/target="_top"/i.test(out), false, `unsafe target leaked in: ${out}`);
  assert.equal(/evil\.example/i.test(out), false, `protocol-relative URL leaked in: ${out}`);
  assert.match(out, /<p>Hello<\/p>/);
  assert.match(out, /<a>JS<\/a>/);
  assert.match(out, /<img src="https:\/\/ceea\.org\.pl\/ok\.png" \/>/);
});

test("SEC-04 sanitizeEmailHtml: balances tags and prevents layout breakout via stray closing tags", () => {
  const out = sanitizeEmailHtml("</div></div><p>Start <b>unclosed");
  assert.equal(out, "<p>Start <b>unclosed</b></p>");

  const textEscaped = sanitizeEmailHtml("<p>2 < 3 & 4 > 1</p>");
  assert.equal(textEscaped, "<p>2 &lt; 3 &amp; 4 &gt; 1</p>");
});

test("SEC-04 custom template: sanitizes body HTML and escapes heading, preheader, subject, and recipient", () => {
  const rendered = renderTemplate("custom", {
    subject: "Temat\r\nBcc: evil@example.com",
    preheader: "Podgląd <script>alert(1)</script>\nlinia2",
    values: {
      heading: 'Nagłówek <img src=x onerror="alert(2)">',
      body: '<p>Cześć <strong>Anna</strong>!</p><script>alert(3)</script><a href="javascript:alert(4)">Klik</a><a href="https://ceea.org.pl">Strona</a>',
    },
    recipient: { firstName: 'Anna<script>alert(5)</script>', email: "anna@example.com" },
  });

  assert.equal(rendered.subject, "Temat Bcc: evil@example.com");
  assert.equal(/[\r\n]/.test(rendered.subject), false);
  assert.equal(/[\r\n]/.test(rendered.preheader), false);

  assert.equal(/<script\b/i.test(rendered.html), false);
  assert.equal(/<[^>]*\bon[a-z]+\s*=/i.test(rendered.html), false);
  assert.equal(/javascript:/i.test(rendered.html), false);

  assert.match(rendered.html, /Dzień dobry Anna&lt;script&gt;alert\(5\)&lt;\/script&gt;,/);
  assert.match(rendered.html, /<h1>Nagłówek &lt;img src=x onerror="alert\(2\)"&gt;<\/h1>/);
  assert.match(rendered.html, /<p>Cześć <strong>Anna<\/strong>!<\/p>/);
  assert.match(rendered.html, /<a href="https:\/\/ceea\.org\.pl\/" rel="noopener noreferrer">Strona<\/a>/);
});

test("SEC-04 other templates & layout: escape inputs, reject unsafe CTA URLs, and escape footerNote", () => {
  const invite = renderTemplate("invite", {
    subject: "Zaproszenie\r\nInjected: yes",
    preheader: "Pre <b>bold</b>",
    values: {
      heading: "Kurs <script>x()</script>",
      intro: "Witamy <img src=x onerror=alert(1)>",
      details: "Punkt <svg onload=alert(2)>",
      ctaLabel: "Kliknij <script>z()</script>",
      ctaUrl: "javascript:alert(9)",
    },
    course: { title: "Kurs <script>c()</script>", dateLabel: "10 maja", location: "Poznań <b>1</b>" },
    recipient: { firstName: "Jan" },
  });

  assert.equal(/<script\b/i.test(invite.html), false);
  assert.equal(/<[^>]*\bon[a-z]+\s*=/i.test(invite.html), false);
  assert.equal(/javascript:/i.test(invite.html), false);
  assert.match(invite.html, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.match(invite.html, /href="https:\/\/panel\.ceea\.org\.pl" target="_blank" rel="noopener noreferrer"/);
  assert.equal(invite.subject, "Zaproszenie Injected: yes");

  assert.equal(safeHref("javascript:alert(1)"), "https://panel.ceea.org.pl");
  assert.equal(safeHref("vbscript:msgbox(1)"), "https://panel.ceea.org.pl");
  assert.equal(safeHref("data:text/html,<script>1</script>"), "https://panel.ceea.org.pl");
  assert.equal(safeHref("https://ceea.org.pl/kurs?a=1&b=2"), "https://ceea.org.pl/kurs?a=1&amp;b=2");

  const { html } = renderEmail({
    title: "Tytuł",
    content: "<p>OK</p>",
    footerNote: "<script>alert(1)</script>",
  });
  assert.equal(/<script\b/i.test(html), false);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
});

test("SEC-04 template access control: public renderTemplate/getTemplateDefaults block transactional templates", async () => {
  const blocked = [
    "password",
    "haslo",
    "hasło",
    "password_reset",
    "password-reset",
    "reset",
    "admin_setup",
    "setup2fa",
    "label_ready",
    "shipment_sent",
    "shipment_canceled",
    "order_canceled",
    "course_removed",
    "constructor",
    "__proto__",
  ];

  for (const key of blocked) {
    assert.throws(
      () => renderTemplate(key, { values: {} }),
      /Nieznany szablon maila/,
      `renderTemplate should reject transactional/invalid key: ${key}`
    );
    await assert.rejects(
      () => getTemplateDefaults(key, "all"),
      /Nieznany szablon maila/,
      `getTemplateDefaults should reject transactional/invalid key: ${key}`
    );
  }

  // Internal mailer callers can still resolve transactional templates explicitly.
  assert.equal(getTemplate("password").key, "password");
  assert.equal(getTemplate("admin_setup").key, "admin_setup");
  assert.equal(getTemplate("label_ready").key, "label_ready");
  assert.throws(() => getTemplate("password", { allowTransactional: false }), /Nieznany szablon maila/);
});

test("SEC-04 preview iframes: both admin-v2 and legacy views lock previewFrame with strict sandbox", async () => {
  const v2Html = await ejs.renderFile(V2_MAIL_VIEW, {
    templates: [
      { key: "invite", name: "Zaproszenie", description: "Opis", icon: "✉️" },
      { key: "custom", name: "Własna treść", description: "HTML", icon: "✏️" },
    ],
    courses: [{ id: 1, title: "Kurs 1", is_active: true }],
    stats: { pending: 0, sentToday: 0, remaining: 200, failed: 0, limit: 200 },
    polpoLimits: { mailboxHour: 50, mailboxDay: 200, domainDay: 1000, domain: "ceea.org.pl" },
    logs: [],
    activity: { items: [], errorCount: 0, sentCount: 0, sentLimit: 10 },
    sent: null,
    retried: null,
    info: null,
    error: null,
    modulePrefix: "/ceea-poznan-admin",
    csrfToken: "csrf-test",
    adminUser: { email: "admin@ceea.org.pl", isSuper: true },
    h: viewHelpers,
  });

  const v2IframeMatch = v2Html.match(/<iframe\b[^>]*id="previewFrame"[^>]*>/i);
  assert.ok(v2IframeMatch, "expected #previewFrame in admin-v2 mail stage view");
  const v2IframeTag = v2IframeMatch[0];
  assert.match(v2IframeTag, /\bsandbox=""/);
  assert.match(v2IframeTag, /\breferrerpolicy="no-referrer"/);
  assert.equal(/allow-scripts/i.test(v2IframeTag), false);
  assert.equal(/allow-same-origin/i.test(v2IframeTag), false);
  assert.match(v2Html, /frame\.setAttribute\("sandbox",\s*""\)/);

  const legacySource = fs.readFileSync(LEGACY_MAIL_VIEW, "utf8");
  const legacyIframeMatch = legacySource.match(/<iframe\b[\s\S]*?id="previewFrame"[\s\S]*?>/i);
  assert.ok(legacyIframeMatch, "expected #previewFrame in legacy views/admin-maile.ejs");
  const legacyIframeTag = legacyIframeMatch[0];
  assert.match(legacyIframeTag, /\bsandbox=""/);
  assert.match(legacyIframeTag, /\breferrerpolicy="no-referrer"/);
  assert.equal(/allow-scripts/i.test(legacyIframeTag), false);
  assert.equal(/allow-same-origin/i.test(legacyIframeTag), false);
  assert.match(legacySource, /frame\.setAttribute\("sandbox",\s*""\)/);
});

test("SEC-04 mail routes: parseValues is safe and both mail routers enforce allowTransactional: false", () => {
  assert.deepEqual(mailHelpers.parseValues({ values: { body: "<p>ok</p>" } }), { body: "<p>ok</p>" });
  assert.deepEqual(mailHelpers.parseValues({ values: '{"body":"<p>ok</p>"}' }), { body: "<p>ok</p>" });
  assert.deepEqual(mailHelpers.parseValues({ values: "[1,2,3]" }), {});
  assert.deepEqual(mailHelpers.parseValues({ values: ["a"] }), {});
  assert.deepEqual(mailHelpers.parseValues({ values: '"scalar"' }), {});
  assert.deepEqual(mailHelpers.parseValues({ values: "{invalid" }), {});

  const v2RouteSrc = fs.readFileSync(V2_MAIL_MODULE, "utf8");
  const legacyRouteSrc = fs.readFileSync(LEGACY_MAIL_ROUTE, "utf8");

  for (const [name, src] of [
    ["admin-v2/server/modules/mail.js", v2RouteSrc],
    ["routes/maile.js", legacyRouteSrc],
  ]) {
    assert.match(src, /getTemplateDefaults\([^)]*\{\s*allowTransactional:\s*false\s*\}/, `${name} template-data must disallow transactional templates`);
    assert.match(src, /getTemplate\([^)]*\{\s*allowTransactional:\s*false\s*\}/, `${name} POST /maile must disallow transactional templates`);
    const previewAllowMatches = src.match(/allowTransactional:\s*false/g) || [];
    assert.ok(previewAllowMatches.length >= 4, `${name} should enforce allowTransactional: false across template-data, preview, and send`);
  }
});
