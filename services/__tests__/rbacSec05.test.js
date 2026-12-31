const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const path = require("node:path");
const ejs = require("ejs");
const express = require("express");

const SUPABASE_PATH = require.resolve("../../config/supabase");
const ADMIN_SESSIONS_PATH = require.resolve("../adminSessions");
const AUTH_PATH = require.resolve("../../middleware/auth");
const MAILER_PATH = require.resolve("../mailer");
const PAYMENTS_PDF_SERVICE_PATH = require.resolve("../payments");
const AGENT_ROUTE_PATH = require.resolve("../../routes/agent");
const ADMIN_PAYMENTS_MODULE_PATH = require.resolve("../../admin/server/modules/payments");
const ADMIN_PAYMENTS_SERVICE_PATH = require.resolve("../../admin/server/services/payments");
const ADMIN_SETTINGS_MODULE_PATH = require.resolve("../../admin/server/modules/settings");
const ADMIN_COURSES_MODULE_PATH = require.resolve("../../admin/server/modules/courses");
const ADMIN_MEDIA_MODULE_PATH = require.resolve("../../admin/server/modules/media");
const ADMIN_ROOT_ROUTER_PATH = require.resolve("../../admin/server/root-router");
const ADMIN_ROUTER_PATH = require.resolve("../../admin/server/router");
const SETTINGS_SERVICE_PATH = require.resolve("../settings");
const COURSES_SERVICE_PATH = require.resolve("../courses");
const BOOK_ORDER_OPS_PATH = require.resolve("../bookOrderOps");
const PAYMENT_NOTIF_PATH = require.resolve("../paymentNotifications");
const ADMIN_ROUTE_PATH = require.resolve("../../routes/admin");

const MODULES_TO_RESET = [
  ADMIN_PAYMENTS_MODULE_PATH,
  ADMIN_PAYMENTS_SERVICE_PATH,
  ADMIN_SETTINGS_MODULE_PATH,
  ADMIN_COURSES_MODULE_PATH,
  ADMIN_MEDIA_MODULE_PATH,
  ADMIN_ROOT_ROUTER_PATH,
  ADMIN_ROUTER_PATH,
  SETTINGS_SERVICE_PATH,
  COURSES_SERVICE_PATH,
  BOOK_ORDER_OPS_PATH,
  PAYMENT_NOTIF_PATH,
  ADMIN_ROUTE_PATH,
  AGENT_ROUTE_PATH,
  PAYMENTS_PDF_SERVICE_PATH,
  MAILER_PATH,
  AUTH_PATH,
  ADMIN_SESSIONS_PATH,
  SUPABASE_PATH,
];

const savedEnv = {
  CLOUDINARY_CLOUD_NAME: process.env.CLOUDINARY_CLOUD_NAME,
  CLOUDINARY_UPLOAD_PRESET: process.env.CLOUDINARY_UPLOAD_PRESET,
  CLOUDINARY_API_KEY: process.env.CLOUDINARY_API_KEY,
  CLOUDINARY_API_SECRET: process.env.CLOUDINARY_API_SECRET,
  CLOUDINARY_ML_USER: process.env.CLOUDINARY_ML_USER,
};

function restoreEnv() {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}

function clearCaches() {
  for (const modPath of MODULES_TO_RESET) {
    delete require.cache[modPath];
  }
}

function createTrackingSupabase() {
  const calls = [];

  function makeQuery(table) {
    const state = { table, op: "select", filters: [], payload: null };

    const execute = async () => {
      calls.push({ table: state.table, op: state.op, filters: [...state.filters] });

      if (table === "payments" && state.op === "select") {
        return {
          data: [
            {
              id: "pay-1",
              user_id: "user-1",
              course_id: "course-1",
              status: "paid",
              users: { name: "Jan", surname: "Kowalski", email: "jan@example.com" },
              courses: { title: "Kurs Testowy" },
            },
          ],
          error: null,
        };
      }
      if (table === "users" && state.op === "select") {
        return { data: [{ id: "u1", email: "jan@example.com" }], error: null };
      }
      if (table === "enrollments" && state.op === "select") {
        return { data: [{ id: "e1", user_id: "u1", course_id: "c1" }], error: null };
      }
      if (table === "materials" && state.op === "select") {
        return { data: [{ id: "m1", course_id: "c1", title: "PDF" }], error: null };
      }
      return { data: [], error: null };
    };

    const api = {
      select() {
        state.op = "select";
        return api;
      },
      delete() {
        state.op = "delete";
        return api;
      },
      upsert(payload) {
        state.op = "upsert";
        state.payload = payload;
        return api;
      },
      update(payload) {
        state.op = "update";
        state.payload = payload;
        return api;
      },
      insert(payload) {
        state.op = "insert";
        state.payload = payload;
        return api;
      },
      eq(col, val) {
        state.filters.push([col, val]);
        return api;
      },
      order() {
        return api;
      },
      limit() {
        return api;
      },
      async single() {
        const res = await execute();
        return { data: (res.data && res.data[0]) || null, error: res.error };
      },
      async maybeSingle() {
        const res = await execute();
        return { data: (res.data && res.data[0]) || null, error: res.error };
      },
      then(resolve, reject) {
        execute().then(resolve, reject);
      },
    };
    return api;
  }

  return {
    calls,
    reset() {
      calls.length = 0;
    },
    from(table) {
      return makeQuery(table);
    },
  };
}

function createHarness() {
  clearCaches();
  process.env.CLOUDINARY_CLOUD_NAME = "test-cloud";
  process.env.CLOUDINARY_UPLOAD_PRESET = "test-preset";
  process.env.CLOUDINARY_API_KEY = "test-api-key";
  process.env.CLOUDINARY_API_SECRET = "test-api-secret";
  process.env.CLOUDINARY_ML_USER = "owner@ceea.org.pl";

  const mockSupabase = createTrackingSupabase();
  const mockSessions = new Map([
    ["regular-token", { email: "staff@ceea.org.pl" }],
    ["super-token", { email: "super@ceea.org.pl" }],
  ]);

  require.cache[SUPABASE_PATH] = {
    id: SUPABASE_PATH,
    filename: SUPABASE_PATH,
    loaded: true,
    exports: mockSupabase,
  };

  require.cache[ADMIN_SESSIONS_PATH] = {
    id: ADMIN_SESSIONS_PATH,
    filename: ADMIN_SESSIONS_PATH,
    loaded: true,
    exports: {
      async getSession(token) {
        return mockSessions.get(token) || null;
      },
      async deleteSession(token) {
        mockSessions.delete(token);
      },
      async deleteSessionsForEmail() {},
    },
  };

  require.cache[MAILER_PATH] = {
    id: MAILER_PATH,
    filename: MAILER_PATH,
    loaded: true,
    exports: {
      sendLabelReadyEmail: async () => {},
      sendShipmentCanceledEmail: async () => {},
      sendShipmentSentEmail: async () => {},
      sendOrderCanceledEmail: async () => {},
      sendCourseRemovedEmail: async () => {},
      SHIPMENT_NOTICE_EMAIL: "notice@example.com",
    },
  };

  require.cache[PAYMENTS_PDF_SERVICE_PATH] = {
    id: PAYMENTS_PDF_SERVICE_PATH,
    filename: PAYMENTS_PDF_SERVICE_PATH,
    loaded: true,
    exports: {
      generateInvoiceNumber: async () => "FV/2026/0001",
      generateInvoicePDF: async () => ({ pdfBuffer: Buffer.from(""), invoice: { invoice_number: "FV/2026/0001" } }),
    },
  };

  require.cache[AGENT_ROUTE_PATH] = {
    id: AGENT_ROUTE_PATH,
    filename: AGENT_ROUTE_PATH,
    loaded: true,
    exports: express.Router(),
  };

  require.cache[PAYMENT_NOTIF_PATH] = {
    id: PAYMENT_NOTIF_PATH,
    filename: PAYMENT_NOTIF_PATH,
    loaded: true,
    exports: { syncPaymentNotifications: async () => {} },
  };

  const auth = require(AUTH_PATH);
  return { auth, mockSupabase };
}

function createAdminApp(mountRouter) {
  const { auth } = createHarness();
  const app = express();
  app.locals.admins = new Map([
    ["staff@ceea.org.pl", { email: "staff@ceea.org.pl", name: "Staff", isSuper: false, qrSetup: true }],
    ["super@ceea.org.pl", { email: "super@ceea.org.pl", name: "Super", isSuper: true, qrSetup: true }],
  ]);
  app.use(express.urlencoded({ extended: true }));
  app.use(express.json());
  app.use((req, _res, next) => {
    req.cookies = {};
    next();
  });
  app.use(auth.setAdminPathFlag);
  mountRouter(app, auth);

  return new Promise((resolve) => {
    const server = http.createServer(app);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({
        baseUrl: `http://127.0.0.1:${port}`,
        close: () => new Promise((done) => server.close(done)),
      });
    });
  });
}

test.after(() => {
  clearCaches();
  restoreEnv();
});

const RESTORED_ADMIN_ROUTES = [
  {
    name: "POST /platnosci/:id/usun-uczestnika",
    method: "POST",
    path: "/ceea-poznan-admin/platnosci/pay-1/usun-uczestnika",
    body: "",
    isApi: false,
    expectedStatus: 302,
    expectedLocation: /success=/,
    expectedDbTables: ["payments", "enrollments"],
  },
  {
    name: "POST /ustawienia/firma",
    method: "POST",
    path: "/ceea-poznan-admin/ustawienia/firma",
    body: "name_company=CEEA&bank_account=PL00000000000000000000000000",
    isApi: false,
    expectedStatus: 302,
    expectedLocation: /success=/,
    expectedDbTables: ["company_settings"],
  },
  {
    name: "GET /ustawienia/eksport",
    method: "GET",
    path: "/ceea-poznan-admin/ustawienia/eksport",
    isApi: false,
    expectedStatus: 200,
    expectedDbTables: ["users", "enrollments", "materials"],
  },
  {
    name: "POST /kursy/:id/usun",
    method: "POST",
    path: "/ceea-poznan-admin/kursy/course-1/usun",
    body: "",
    isApi: false,
    expectedStatus: 302,
    expectedLocation: /success=/,
    expectedDbTables: ["courses"],
  },
  {
    name: "GET /api/media/sign",
    method: "GET",
    path: "/ceea-poznan-admin/api/media/sign",
    isApi: true,
    expectedStatus: 200,
    expectedDbTables: [],
  },
];

const API_KEY_ROUTES = [
  {
    name: "POST /ustawienia/klucze",
    method: "POST",
    path: "/ceea-poznan-admin/ustawienia/klucze",
    body: "service=Cloudinary&key_name=API_KEY&value=secret",
    isApi: false,
  },
  {
    name: "POST /ustawienia/klucze/:id/usun",
    method: "POST",
    path: "/ceea-poznan-admin/ustawienia/klucze/key-1/usun",
    body: "",
    isApi: false,
  },
  {
    name: "POST /ustawienia/klucze/:id/wartosc",
    method: "POST",
    path: "/ceea-poznan-admin/ustawienia/klucze/key-1/wartosc",
    body: "",
    isApi: true,
  },
];

async function callRoute(baseUrl, tc, { token, accept }) {
  return fetch(`${baseUrl}${tc.path}`, {
    method: tc.method,
    redirect: "manual",
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      Accept: accept || (tc.isApi ? "application/json" : "text/html"),
      ...(tc.method === "POST" ? { "Content-Type": "application/x-www-form-urlencoded" } : {}),
    },
    ...(tc.method === "POST" ? { body: tc.body || "" } : {}),
  });
}

async function assertRestoredAccess(res, tc, label) {
  assert.equal(res.status, tc.expectedStatus, `[${label}] ${tc.name} powinien działać dla zalogowanego admina`);
  if (tc.expectedLocation) {
    const location = decodeURIComponent(res.headers.get("location") || "");
    assert.match(location, tc.expectedLocation);
    assert.doesNotMatch(location, /uprawnień super admina/);
  }
  if (tc.path.endsWith("/ustawienia/eksport")) {
    const backup = await res.json();
    assert.ok(Array.isArray(backup.users));
    assert.ok(Array.isArray(backup.enrollments));
    assert.ok(Array.isArray(backup.materials));
  }
  if (tc.path.endsWith("/api/media/sign")) {
    const signed = await res.json();
    assert.equal(signed.cloudName, "test-cloud");
    assert.equal(signed.username, "owner@ceea.org.pl");
    assert.ok(typeof signed.signature === "string" && signed.signature.length === 40);
  }
}

function assertDbTables(mockSupabase, tc, label) {
  for (const expectedTable of tc.expectedDbTables) {
    assert.ok(
      mockSupabase.calls.some((c) => c.table === expectedTable),
      `[${label}] ${tc.name} powinien użyć tabeli ${expectedTable}`
    );
  }
}

async function assertKeyRouteBlocked(res, tc, label) {
  if (tc.isApi) {
    assert.equal(res.status, 403, `[${label}] ${tc.name} powinien zwrócić 403 dla zwykłego admina`);
    const json = await res.json();
    assert.match(json.error, /super admina/i);
  } else {
    assert.equal(res.status, 302, `[${label}] ${tc.name} powinien przekierować zwykłego admina`);
    assert.match(decodeURIComponent(res.headers.get("location") || ""), /uprawnień super admina/);
  }
}

test("admin modules: zwykły admin ma dostęp do dawnych tras SEC-05 poza kluczami API", async () => {
  let mockSupabase;
  const srv = await createAdminApp((app, auth) => {
    mockSupabase = require(SUPABASE_PATH);
    const adminMod = express.Router();
    adminMod.use(auth.requireAdmin);
    adminMod.use((_req, res, next) => {
      res.locals.adminModulePrefix = auth.ADMIN_PREFIX;
      next();
    });
    const renderStage = (_req, res, opts) => res.status(200).json({ rendered: opts.pageTitle });
    require(ADMIN_PAYMENTS_MODULE_PATH)(adminMod, { renderStage });
    require(ADMIN_SETTINGS_MODULE_PATH)(adminMod, { renderStage });
    require(ADMIN_COURSES_MODULE_PATH)(adminMod, { renderStage });
    require(ADMIN_MEDIA_MODULE_PATH)(adminMod, { renderStage });
    app.use(auth.ADMIN_PREFIX, adminMod);
  });

  try {
    for (const tc of RESTORED_ADMIN_ROUTES) {
      mockSupabase.reset();
      const regularRes = await callRoute(srv.baseUrl, tc, { token: "regular-token" });
      await assertRestoredAccess(regularRes, tc, "admin");
      assertDbTables(mockSupabase, tc, "admin");

      mockSupabase.reset();
      const superRes = await callRoute(srv.baseUrl, tc, { token: "super-token" });
      await assertRestoredAccess(superRes, tc, "admin-super");
      assertDbTables(mockSupabase, tc, "admin-super");
    }
  } finally {
    await srv.close();
  }
});

test("routes/admin.js: zwykły admin ma dostęp do dawnych tras SEC-05 poza kluczami API", async () => {
  let mockSupabase;
  const srv = await createAdminApp((app, auth) => {
    mockSupabase = require(SUPABASE_PATH);
    app.use(auth.ADMIN_PREFIX, require(ADMIN_ROUTE_PATH));
  });

  try {
    for (const tc of RESTORED_ADMIN_ROUTES) {
      mockSupabase.reset();
      const regularRes = await callRoute(srv.baseUrl, tc, { token: "regular-token" });
      await assertRestoredAccess(regularRes, tc, "routes/admin");
      assertDbTables(mockSupabase, tc, "routes/admin");

      mockSupabase.reset();
      const superRes = await callRoute(srv.baseUrl, tc, { token: "super-token" });
      await assertRestoredAccess(superRes, tc, "routes/admin-super");
      assertDbTables(mockSupabase, tc, "routes/admin-super");
    }
  } finally {
    await srv.close();
  }
});

test("klucze API zostają tylko dla super admina", async () => {
  let mockSupabase;
  const srv = await createAdminApp((app, auth) => {
    mockSupabase = require(SUPABASE_PATH);
    const adminMod = express.Router();
    adminMod.use(auth.requireAdmin);
    adminMod.use((_req, res, next) => {
      res.locals.adminModulePrefix = auth.ADMIN_PREFIX;
      next();
    });
    const renderStage = (_req, res, opts) => res.status(200).json({
      keys: opts.extras?.keys,
      isSuperUser: opts.extras?.isSuperUser,
    });
    require(ADMIN_SETTINGS_MODULE_PATH)(adminMod, { renderStage });
    app.use(auth.ADMIN_PREFIX, adminMod);
  });

  try {
    for (const tc of API_KEY_ROUTES) {
      mockSupabase.reset();
      const loggedOut = await callRoute(srv.baseUrl, tc, {});
      assert.equal(loggedOut.status, 302, `${tc.name} bez logowania powinien przekierować`);
      assert.equal(loggedOut.headers.get("location"), "/ceea-poznan-admin/");
      assert.equal(mockSupabase.calls.length, 0, `${tc.name} bez logowania nie może ruszać bazy`);

      mockSupabase.reset();
      const regularHtml = await callRoute(srv.baseUrl, tc, { token: "regular-token", accept: "text/html" });
      await assertKeyRouteBlocked(regularHtml, { ...tc, isApi: false }, "admin");
      assert.equal(
        mockSupabase.calls.filter((c) => c.table === "admin_api_keys").length,
        0,
        `[admin] ${tc.name} nie może ruszać kluczy API dla zwykłego admina`
      );

      mockSupabase.reset();
      const regularJson = await callRoute(srv.baseUrl, tc, { token: "regular-token", accept: "application/json" });
      await assertKeyRouteBlocked(regularJson, { ...tc, isApi: true }, "admin-json");
      assert.equal(mockSupabase.calls.filter((c) => c.table === "admin_api_keys").length, 0);

      mockSupabase.reset();
      const superRes = await callRoute(srv.baseUrl, tc, {
        token: "super-token",
        accept: tc.isApi ? "application/json" : "text/html",
      });
      if (tc.isApi) {
        assert.notEqual(superRes.status, 403, `[admin] ${tc.name} nie może odrzucić super admina przez RBAC`);
      } else {
        assert.equal(superRes.status, 302, `[admin] ${tc.name} powinien dojść do obsługi dla super admina`);
        assert.doesNotMatch(
          decodeURIComponent(superRes.headers.get("location") || ""),
          /uprawnień super admina/
        );
      }
      if (!tc.path.endsWith("/ustawienia/klucze")) {
        assert.ok(
          mockSupabase.calls.some((c) => c.table === "admin_api_keys"),
          `[admin] ${tc.name} powinien dojść do tabeli kluczy dla super admina`
        );
      }
    }

    mockSupabase.reset();
    const regularSettings = await fetch(`${srv.baseUrl}/ceea-poznan-admin/ustawienia`, {
      headers: { Authorization: "Bearer regular-token", Accept: "application/json" },
    });
    assert.equal(regularSettings.status, 200);
    const regularBody = await regularSettings.json();
    assert.equal(regularBody.isSuperUser, false);
    assert.deepEqual(regularBody.keys, []);
    assert.equal(mockSupabase.calls.some((c) => c.table === "admin_api_keys"), false);

    mockSupabase.reset();
    const superSettings = await fetch(`${srv.baseUrl}/ceea-poznan-admin/ustawienia`, {
      headers: { Authorization: "Bearer super-token", Accept: "application/json" },
    });
    assert.equal(superSettings.status, 200);
    const superBody = await superSettings.json();
    assert.equal(superBody.isSuperUser, true);
    assert.equal(mockSupabase.calls.some((c) => c.table === "admin_api_keys"), true);
  } finally {
    await srv.close();
  }
});

test("widoki admin pokazują zwykłemu adminowi przywrócone akcje i ukrywają klucze API", async () => {
  const viewHelpers = require("../../admin/server/view-helpers");
  const courseViewPath = path.join(__dirname, "../../admin/features/payments/views/course.ejs");
  const settingsViewPath = path.join(__dirname, "../../admin/features/settings/views/stage.ejs");
  const mailViewPath = path.join(__dirname, "../../admin/features/mail/views/stage.ejs");

  const courseModel = {
    payment: {
      id: "pay-1",
      order_number: "ORD-1",
      amount: 500,
      status: "paid",
      method: "transfer",
      created_at: "2026-12-01T10:00:00Z",
      paid_at: "2026-12-02T10:00:00Z",
      users: { name: "Jan", surname: "Kowalski", email: "jan@example.com", phone: "123456789" },
      courses: { title: "Kurs Testowy" },
      payload: {},
    },
    invoice: null,
    enrolled: true,
    query: {},
    modulePrefix: "/ceea-poznan-admin",
    csrfToken: "csrf-test",
    h: viewHelpers,
  };

  const regularCourseHtml = await ejs.renderFile(courseViewPath, {
    ...courseModel,
    adminUser: { email: "staff@ceea.org.pl", isSuper: false },
  });
  assert.match(regularCourseHtml, /\/platnosci\/pay-1\/usun-uczestnika/);

  const superCourseHtml = await ejs.renderFile(courseViewPath, {
    ...courseModel,
    adminUser: { email: "super@ceea.org.pl", isSuper: true },
  });
  assert.match(superCourseHtml, /\/platnosci\/pay-1\/usun-uczestnika/);

  const unpaidCourse = {
    ...courseModel,
    payment: { ...courseModel.payment, status: "awaiting_transfer", paid_at: null },
  };
  const regularUnpaidHtml = await ejs.renderFile(courseViewPath, {
    ...unpaidCourse,
    adminUser: { email: "staff@ceea.org.pl", isSuper: false },
  });
  assert.match(regularUnpaidHtml, /\/platnosci\/pay-1\/zaplacono/);
  assert.match(regularUnpaidHtml, /Zaksięguj wpłatę/);
  assert.match(regularUnpaidHtml, /\/platnosci\/pay-1\/anuluj/);

  const superUnpaidHtml = await ejs.renderFile(courseViewPath, {
    ...unpaidCourse,
    adminUser: { email: "super@ceea.org.pl", isSuper: true },
  });
  assert.match(superUnpaidHtml, /\/platnosci\/pay-1\/zaplacono/);
  assert.match(superUnpaidHtml, /\/platnosci\/pay-1\/anuluj/);

  const settingsModel = {
    company: { name_company: "CEEA Poznań", bank_account: "PL123" },
    keys: [],
    query: {},
    modulePrefix: "/ceea-poznan-admin",
    csrfToken: "csrf-test",
    h: viewHelpers,
  };

  const regularSettingsHtml = await ejs.renderFile(settingsViewPath, {
    ...settingsModel,
    isSuperUser: false,
  });
  assert.match(regularSettingsHtml, /\/ustawienia\/eksport/);
  assert.match(regularSettingsHtml, /action="\/ceea-poznan-admin\/ustawienia\/firma"/);
  assert.doesNotMatch(regularSettingsHtml, /<fieldset disabled/);
  assert.doesNotMatch(regularSettingsHtml, /Klucze API/);
  assert.doesNotMatch(regularSettingsHtml, /\/ustawienia\/klucze/);
  assert.doesNotMatch(regularSettingsHtml, /keyRevealModal/);

  const superSettingsHtml = await ejs.renderFile(settingsViewPath, {
    ...settingsModel,
    isSuperUser: true,
  });
  assert.match(superSettingsHtml, /\/ustawienia\/eksport/);
  assert.match(superSettingsHtml, /action="\/ceea-poznan-admin\/ustawienia\/firma"/);
  assert.match(superSettingsHtml, /Klucze API/);
  assert.match(superSettingsHtml, /action="\/ceea-poznan-admin\/ustawienia\/klucze"/);
  assert.match(superSettingsHtml, /keyRevealModal/);

  const mailModel = {
    stats: { pending: 0, sentToday: 0, remaining: 200, failed: 1, limit: 200 },
    logs: [{ id: "mail-1", status: "failed", to: "jan@example.com", subject: "Test", created_at: "2026-12-01T10:00:00Z" }],
    activity: { items: [], errorCount: 1, sentCount: 0, sentLimit: 10 },
    templates: [],
    courses: [],
    query: {},
    sent: null,
    error: null,
    modulePrefix: "/ceea-poznan-admin",
    csrfToken: "csrf-test",
    h: viewHelpers,
    polpoLimits: {},
  };
  const regularMailHtml = await ejs.renderFile(mailViewPath, {
    ...mailModel,
    adminUser: { email: "staff@ceea.org.pl", isSuper: false },
  });
  assert.match(regularMailHtml, /id="btnSend"/);
  assert.match(regularMailHtml, /\/maile\/retry-all/);
});

test("zwykły admin może zaksięgować i anulować wpłatę, a wylogowany POST wraca do logowania", async () => {
  let mockSupabase;
  const srv = await createAdminApp((app, auth) => {
    mockSupabase = require(SUPABASE_PATH);
    const adminMod = express.Router();
    adminMod.use(auth.requireAdmin);
    adminMod.use((_req, res, next) => {
      res.locals.adminModulePrefix = auth.ADMIN_PREFIX;
      next();
    });
    const renderStage = (_req, res, opts) => res.status(200).json({ rendered: opts.pageTitle });
    require(ADMIN_PAYMENTS_MODULE_PATH)(adminMod, { renderStage });
    app.use(auth.ADMIN_PREFIX, adminMod);
  });

  const paymentPaths = [
    "/ceea-poznan-admin/platnosci/pay-1/zaplacono",
    "/ceea-poznan-admin/platnosci/ksiazki/order-1/zaplacono",
    "/ceea-poznan-admin/platnosci/pay-1/anuluj",
    "/ceea-poznan-admin/platnosci/ksiazki/order-1/anuluj",
  ];

  try {
    for (const paymentPath of paymentPaths) {
      mockSupabase.reset();
      const loggedOut = await fetch(`${srv.baseUrl}${paymentPath}`, {
        method: "POST",
        redirect: "manual",
        headers: { Accept: "text/html", "Content-Type": "application/x-www-form-urlencoded" },
        body: "",
      });
      assert.equal(loggedOut.status, 302, `${paymentPath} bez logowania powinien przekierować`);
      assert.equal(loggedOut.headers.get("location"), "/ceea-poznan-admin/");
      assert.equal(mockSupabase.calls.length, 0, `${paymentPath} bez logowania nie może ruszać bazy`);

      mockSupabase.reset();
      const regularRes = await fetch(`${srv.baseUrl}${paymentPath}`, {
        method: "POST",
        redirect: "manual",
        headers: {
          Authorization: "Bearer regular-token",
          Accept: "text/html",
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: "",
      });
      assert.equal(regularRes.status, 302, `${paymentPath} powinien przyjąć zwykłego admina`);
      assert.doesNotMatch(
        decodeURIComponent(regularRes.headers.get("location") || ""),
        /uprawnień super admina/
      );
      assert.ok(mockSupabase.calls.length > 0, `${paymentPath} powinien dojść do obsługi płatności dla zwykłego admina`);
    }
  } finally {
    await srv.close();
  }
});
