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
const V2_PAYMENTS_MODULE_PATH = require.resolve("../../admin-v2/server/modules/payments");
const V2_PAYMENTS_SERVICE_PATH = require.resolve("../../admin-v2/server/services/payments");
const V2_SETTINGS_MODULE_PATH = require.resolve("../../admin-v2/server/modules/settings");
const V2_COURSES_MODULE_PATH = require.resolve("../../admin-v2/server/modules/courses");
const V2_MEDIA_MODULE_PATH = require.resolve("../../admin-v2/server/modules/media");
const SETTINGS_SERVICE_PATH = require.resolve("../settings");
const COURSES_SERVICE_PATH = require.resolve("../courses");
const LEGACY_ADMIN_ROUTE_PATH = require.resolve("../../routes/admin");
const LEGACY_PLATNOSCI_ROUTE_PATH = require.resolve("../../routes/platnosci");
const LEGACY_FIRMA_ROUTE_PATH = require.resolve("../../routes/firma");
const LEGACY_KURSY_ROUTE_PATH = require.resolve("../../routes/kursy");
const LEGACY_MEDIA_ROUTE_PATH = require.resolve("../../routes/media");

const MODULES_TO_RESET = [
  V2_PAYMENTS_MODULE_PATH,
  V2_PAYMENTS_SERVICE_PATH,
  V2_SETTINGS_MODULE_PATH,
  V2_COURSES_MODULE_PATH,
  V2_MEDIA_MODULE_PATH,
  SETTINGS_SERVICE_PATH,
  COURSES_SERVICE_PATH,
  LEGACY_ADMIN_ROUTE_PATH,
  LEGACY_PLATNOSCI_ROUTE_PATH,
  LEGACY_FIRMA_ROUTE_PATH,
  LEGACY_KURSY_ROUTE_PATH,
  LEGACY_MEDIA_ROUTE_PATH,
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

const SEC05_ROUTES = [
  {
    name: "POST /platnosci/:id/usun-uczestnika",
    method: "POST",
    path: "/ceea-poznan-admin/platnosci/pay-1/usun-uczestnika",
    body: "",
    isApi: false,
    expectedSuperStatus: 302,
    expectedSuperLocation: /success=/,
    expectedDbTables: ["payments", "enrollments"],
  },
  {
    name: "POST /ustawienia/firma",
    method: "POST",
    path: "/ceea-poznan-admin/ustawienia/firma",
    body: "name_company=CEEA&bank_account=PL00000000000000000000000000",
    isApi: false,
    expectedSuperStatus: 302,
    expectedSuperLocation: /success=/,
    expectedDbTables: ["company_settings"],
  },
  {
    name: "GET /ustawienia/eksport",
    method: "GET",
    path: "/ceea-poznan-admin/ustawienia/eksport",
    isApi: false,
    expectedSuperStatus: 200,
    expectedDbTables: ["users", "enrollments", "materials"],
  },
  {
    name: "POST /kursy/:id/usun",
    method: "POST",
    path: "/ceea-poznan-admin/kursy/course-1/usun",
    body: "",
    isApi: false,
    expectedSuperStatus: 302,
    expectedSuperLocation: /success=/,
    expectedDbTables: ["courses"],
  },
  {
    name: "GET /api/media/sign",
    method: "GET",
    path: "/ceea-poznan-admin/api/media/sign",
    isApi: true,
    expectedSuperStatus: 200,
    expectedDbTables: [],
  },
];

test("admin-v2: zwykły admin jest blokowany, a super admin ma dostęp do wszystkich tras SEC-05", async () => {
  let mockSupabase;
  const srv = await createAdminApp((app, auth) => {
    mockSupabase = require(SUPABASE_PATH);
    const v2 = express.Router();
    v2.use(auth.requireAdmin);
    v2.use((_req, res, next) => {
      res.locals.v2ModulePrefix = auth.ADMIN_PREFIX;
      next();
    });
    const renderStage = (_req, res, opts) => res.status(200).json({ rendered: opts.pageTitle });
    require(V2_PAYMENTS_MODULE_PATH)(v2, { renderStage });
    require(V2_SETTINGS_MODULE_PATH)(v2, { renderStage });
    require(V2_COURSES_MODULE_PATH)(v2, { renderStage });
    require(V2_MEDIA_MODULE_PATH)(v2, { renderStage });
    app.use(auth.ADMIN_PREFIX, v2);
  });

  try {
    for (const tc of SEC05_ROUTES) {
      mockSupabase.reset();

      // 1) Zwykły admin — żądanie przeglądarkowe (HTML)
      const regularRes = await fetch(`${srv.baseUrl}${tc.path}`, {
        method: tc.method,
        redirect: "manual",
        headers: {
          Authorization: "Bearer regular-token",
          Accept: "text/html",
          ...(tc.method === "POST" ? { "Content-Type": "application/x-www-form-urlencoded" } : {}),
        },
        ...(tc.method === "POST" ? { body: tc.body } : {}),
      });

      if (tc.isApi) {
        assert.equal(regularRes.status, 403, `[v2] ${tc.name} powinien zwrócić 403 dla zwykłego admina`);
        const json = await regularRes.json();
        assert.match(json.error, /super admina/i);
      } else {
        assert.equal(regularRes.status, 302, `[v2] ${tc.name} powinien przekierować zwykłego admina`);
        assert.match(regularRes.headers.get("location") || "", /\/ceea-poznan-admin\/\?error=/);
      }
      assert.equal(mockSupabase.calls.length, 0, `[v2] ${tc.name} nie może wykonać zapytań DB dla zwykłego admina`);

      // 2) Zwykły admin — żądanie JSON (Accept: application/json) -> 403
      const regularJsonRes = await fetch(`${srv.baseUrl}${tc.path}`, {
        method: tc.method,
        redirect: "manual",
        headers: {
          Authorization: "Bearer regular-token",
          Accept: "application/json",
          ...(tc.method === "POST" ? { "Content-Type": "application/x-www-form-urlencoded" } : {}),
        },
        ...(tc.method === "POST" ? { body: tc.body } : {}),
      });
      assert.equal(regularJsonRes.status, 403, `[v2] ${tc.name} z Accept: application/json powinien zwrócić 403`);
      assert.equal(mockSupabase.calls.length, 0, `[v2] ${tc.name} (JSON) nie może dotknąć DB dla zwykłego admina`);

      // 3) Super admin — dostęp dozwolony
      const superRes = await fetch(`${srv.baseUrl}${tc.path}`, {
        method: tc.method,
        redirect: "manual",
        headers: {
          Authorization: "Bearer super-token",
          Accept: tc.isApi ? "application/json" : "text/html",
          ...(tc.method === "POST" ? { "Content-Type": "application/x-www-form-urlencoded" } : {}),
        },
        ...(tc.method === "POST" ? { body: tc.body } : {}),
      });
      assert.equal(superRes.status, tc.expectedSuperStatus, `[v2] ${tc.name} powinien działać dla super admina`);
      if (tc.expectedSuperLocation) {
        assert.match(superRes.headers.get("location") || "", tc.expectedSuperLocation);
      }
      if (tc.path.endsWith("/ustawienia/eksport")) {
        const backup = await superRes.json();
        assert.ok(Array.isArray(backup.users));
        assert.ok(Array.isArray(backup.enrollments));
        assert.ok(Array.isArray(backup.materials));
      }
      if (tc.path.endsWith("/api/media/sign")) {
        const signed = await superRes.json();
        assert.equal(signed.cloudName, "test-cloud");
        assert.equal(signed.username, "owner@ceea.org.pl");
        assert.ok(typeof signed.signature === "string" && signed.signature.length === 40);
      }
      for (const expectedTable of tc.expectedDbTables) {
        assert.ok(
          mockSupabase.calls.some((c) => c.table === expectedTable),
          `[v2] ${tc.name} powinien użyć tabeli ${expectedTable} dla super admina`
        );
      }
    }
  } finally {
    await srv.close();
  }
});

test("legacy routes/*: brak obejścia superOnly na równoległych trasach legacy SEC-05", async () => {
  let mockSupabase;
  const srv = await createAdminApp((app, auth) => {
    mockSupabase = require(SUPABASE_PATH);
    app.use(auth.ADMIN_PREFIX, require(LEGACY_ADMIN_ROUTE_PATH));
  });

  try {
    for (const tc of SEC05_ROUTES) {
      mockSupabase.reset();

      // 1) Zwykły admin — zablokowany (HTML)
      const regularRes = await fetch(`${srv.baseUrl}${tc.path}`, {
        method: tc.method,
        redirect: "manual",
        headers: {
          Authorization: "Bearer regular-token",
          Accept: "text/html",
          ...(tc.method === "POST" ? { "Content-Type": "application/x-www-form-urlencoded" } : {}),
        },
        ...(tc.method === "POST" ? { body: tc.body } : {}),
      });

      if (tc.isApi) {
        assert.equal(regularRes.status, 403, `[legacy] ${tc.name} powinien zwrócić 403 dla zwykłego admina`);
      } else {
        assert.equal(regularRes.status, 302, `[legacy] ${tc.name} powinien przekierować zwykłego admina`);
        assert.match(regularRes.headers.get("location") || "", /\/ceea-poznan-admin\/\?error=/);
      }
      assert.equal(mockSupabase.calls.length, 0, `[legacy] ${tc.name} nie może wykonać zapytań DB dla zwykłego admina`);

      // 2) Zwykły admin — zablokowany (Accept: application/json -> 403)
      const regularJsonRes = await fetch(`${srv.baseUrl}${tc.path}`, {
        method: tc.method,
        redirect: "manual",
        headers: {
          Authorization: "Bearer regular-token",
          Accept: "application/json",
          ...(tc.method === "POST" ? { "Content-Type": "application/x-www-form-urlencoded" } : {}),
        },
        ...(tc.method === "POST" ? { body: tc.body } : {}),
      });
      assert.equal(regularJsonRes.status, 403, `[legacy] ${tc.name} (JSON) powinien zwrócić 403`);
      assert.equal(mockSupabase.calls.length, 0, `[legacy] ${tc.name} (JSON) nie może dotknąć DB`);

      // 3) Super admin — dostęp dozwolony
      const superRes = await fetch(`${srv.baseUrl}${tc.path}`, {
        method: tc.method,
        redirect: "manual",
        headers: {
          Authorization: "Bearer super-token",
          Accept: tc.isApi ? "application/json" : "text/html",
          ...(tc.method === "POST" ? { "Content-Type": "application/x-www-form-urlencoded" } : {}),
        },
        ...(tc.method === "POST" ? { body: tc.body } : {}),
      });
      assert.equal(superRes.status, tc.expectedSuperStatus, `[legacy] ${tc.name} powinien działać dla super admina`);
      if (tc.expectedSuperLocation) {
        assert.match(superRes.headers.get("location") || "", tc.expectedSuperLocation);
      }
      for (const expectedTable of tc.expectedDbTables) {
        assert.ok(
          mockSupabase.calls.some((c) => c.table === expectedTable),
          `[legacy] ${tc.name} powinien użyć tabeli ${expectedTable} dla super admina`
        );
      }
    }
  } finally {
    await srv.close();
  }
});

test("widoki admin-v2 ukrywają akcje SEC-05 przed zwykłym adminem i pokazują super adminowi", async () => {
  const viewHelpers = require("../../admin-v2/server/view-helpers");
  const courseViewPath = path.join(__dirname, "../../admin-v2/features/payments/views/course.ejs");
  const settingsViewPath = path.join(__dirname, "../../admin-v2/features/settings/views/stage.ejs");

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
  assert.doesNotMatch(regularCourseHtml, /\/usun-uczestnika/);

  const superCourseHtml = await ejs.renderFile(courseViewPath, {
    ...courseModel,
    adminUser: { email: "super@ceea.org.pl", isSuper: true },
  });
  assert.match(superCourseHtml, /\/platnosci\/pay-1\/usun-uczestnika/);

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
  assert.doesNotMatch(regularSettingsHtml, /\/ustawienia\/eksport/);
  assert.doesNotMatch(regularSettingsHtml, /action="\/ceea-poznan-admin\/ustawienia\/firma"/);
  assert.match(regularSettingsHtml, /<fieldset disabled/);

  const superSettingsHtml = await ejs.renderFile(settingsViewPath, {
    ...settingsModel,
    isSuperUser: true,
  });
  assert.match(superSettingsHtml, /\/ustawienia\/eksport/);
  assert.match(superSettingsHtml, /action="\/ceea-poznan-admin\/ustawienia\/firma"/);
});
