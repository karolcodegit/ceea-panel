const test = require("node:test");
const assert = require("node:assert/strict");

const SUPABASE_MODULE_PATH = require.resolve("../../config/supabase");
const ADMIN_SESSIONS_PATH = require.resolve("../adminSessions");
const ADMINS_SERVICE_PATH = require.resolve("../admins");
const AUTH_MIDDLEWARE_PATH = require.resolve("../../middleware/auth");

function createMockSupabase(initial = {}, options = {}) {
  const tables = {
    admin_users: (initial.admin_users || []).map((r) => ({ ...r })),
    admin_sessions: (initial.admin_sessions || []).map((r) => ({ ...r })),
  };

  const errors = options.errors || {};

  function makeQuery(table) {
    const state = { op: "select", filters: [], patch: null };
    const matches = (row) => state.filters.every((fn) => fn(row));

    const execute = async () => {
      const errKey = `${table}:${state.op}`;
      if (errors[errKey]) {
        return { data: null, error: errors[errKey] };
      }

      const rows = tables[table] || [];
      if (state.op === "select") {
        return { data: rows.filter(matches).map((r) => ({ ...r })), error: null };
      }
      if (state.op === "insert") {
        const items = Array.isArray(state.patch) ? state.patch : [state.patch];
        items.forEach((item) => rows.push({ ...item }));
        return { data: items, error: null };
      }
      if (state.op === "update") {
        const matched = rows.filter(matches);
        matched.forEach((r) => Object.assign(r, state.patch));
        return { data: matched, error: null };
      }
      if (state.op === "delete") {
        const kept = [];
        const removed = [];
        for (const row of rows) {
          if (matches(row)) removed.push(row);
          else kept.push(row);
        }
        tables[table] = kept;
        return { data: removed, error: null };
      }
      return { data: null, error: null };
    };

    const api = {
      select() {
        state.op = "select";
        return api;
      },
      insert(payload) {
        state.op = "insert";
        state.patch = payload;
        return api;
      },
      update(payload) {
        state.op = "update";
        state.patch = payload;
        return api;
      },
      delete() {
        state.op = "delete";
        return api;
      },
      eq(col, val) {
        state.filters.push((row) => row[col] === val);
        return api;
      },
      order() {
        return api;
      },
      async maybeSingle() {
        const res = await execute();
        if (res.error) return { data: null, error: res.error };
        return { data: (res.data && res.data[0]) || null, error: null };
      },
      then(resolve, reject) {
        execute().then(resolve, reject);
      },
    };
    return api;
  }

  return {
    tables,
    from(table) {
      return makeQuery(table);
    },
  };
}

function loadWithMockSupabase(mockSupabase) {
  for (const modPath of [
    AUTH_MIDDLEWARE_PATH,
    ADMINS_SERVICE_PATH,
    ADMIN_SESSIONS_PATH,
    SUPABASE_MODULE_PATH,
  ]) {
    delete require.cache[modPath];
  }

  require.cache[SUPABASE_MODULE_PATH] = {
    id: SUPABASE_MODULE_PATH,
    filename: SUPABASE_MODULE_PATH,
    loaded: true,
    exports: mockSupabase,
  };

  const adminSessions = require(ADMIN_SESSIONS_PATH);
  const adminsService = require(ADMINS_SERVICE_PATH);
  const auth = require(AUTH_MIDDLEWARE_PATH);

  return { adminSessions, adminsService, auth };
}

test.after(() => {
  for (const modPath of [
    AUTH_MIDDLEWARE_PATH,
    ADMINS_SERVICE_PATH,
    ADMIN_SESSIONS_PATH,
    SUPABASE_MODULE_PATH,
  ]) {
    delete require.cache[modPath];
  }
});

function createMockReqRes(app, { cookieToken, bearerToken, acceptsJson = false } = {}) {
  let nextCalled = false;
  let redirectTarget = null;
  let statusCode = null;
  let jsonBody = null;
  const clearedCookies = [];

  const req = {
    app,
    path: "/pulpit",
    headers: bearerToken ? { authorization: `Bearer ${bearerToken}` } : {},
    cookies: cookieToken ? { adminToken: cookieToken } : {},
    xhr: false,
    get(header) {
      if (String(header).toLowerCase() === "accept" && acceptsJson) {
        return "application/json";
      }
      return "";
    },
  };
  const res = {
    locals: {},
    redirect(target) {
      redirectTarget = target;
      return res;
    },
    status(code) {
      statusCode = code;
      return res;
    },
    json(body) {
      jsonBody = body;
      return res;
    },
    clearCookie(name, opts) {
      clearedCookies.push({ name, opts });
    },
  };
  const next = () => {
    nextCalled = true;
  };

  return {
    req,
    res,
    next,
    get nextCalled() {
      return nextCalled;
    },
    get redirectTarget() {
      return redirectTarget;
    },
    get statusCode() {
      return statusCode;
    },
    get jsonBody() {
      return jsonBody;
    },
    clearedCookies,
  };
}

test("removeAdmin usuwa konto z DB i cache oraz natychmiast unieważnia wszystkie sesje tego admina", async () => {
  const mockSupabase = createMockSupabase({
    admin_users: [
      { email: "super@ceea.org.pl", name: "Super", totp_secret: "S1", qr_setup: true, is_super: true },
      { email: "staff@ceea.org.pl", name: "Staff", totp_secret: "S2", qr_setup: true, is_super: false },
    ],
  });
  const { adminSessions, adminsService } = loadWithMockSupabase(mockSupabase);

  const app = { locals: { admins: new Map() } };
  await adminsService.loadAdminsIntoMemory(app);

  const superToken = await adminSessions.createSession("super@ceea.org.pl");
  const staffToken1 = await adminSessions.createSession("staff@ceea.org.pl");
  const staffToken2 = await adminSessions.createSession("staff@ceea.org.pl");
  assert.equal(mockSupabase.tables.admin_sessions.length, 3);

  await adminsService.removeAdmin("Staff@ceea.org.pl", "super@ceea.org.pl", app);

  assert.equal(app.locals.admins.has("staff@ceea.org.pl"), false);
  assert.equal(mockSupabase.tables.admin_users.length, 1);
  assert.equal(await adminSessions.getSession(staffToken1), null);
  assert.equal(await adminSessions.getSession(staffToken2), null);
  assert.ok(await adminSessions.getSession(superToken), "Sesja innego admina musi pozostać aktywna");
});

test("reset2fa unieważnia wszystkie aktywne sesje admina, zeruje qrSetup i zwraca nowy setupToken", async () => {
  const mockSupabase = createMockSupabase({
    admin_users: [
      { email: "super@ceea.org.pl", name: "Super", totp_secret: "OLD_SECRET", qr_setup: true, is_super: true },
      { email: "other@ceea.org.pl", name: "Other", totp_secret: "OTHER_SECRET", qr_setup: true, is_super: false },
    ],
  });
  const { adminSessions, adminsService } = loadWithMockSupabase(mockSupabase);

  const app = { locals: { admins: new Map() } };
  await adminsService.loadAdminsIntoMemory(app);

  const targetToken1 = await adminSessions.createSession("super@ceea.org.pl");
  const targetToken2 = await adminSessions.createSession("super@ceea.org.pl");
  const otherToken = await adminSessions.createSession("other@ceea.org.pl");

  const { setupToken } = await adminsService.reset2fa("super@ceea.org.pl", app);

  assert.ok(setupToken && setupToken.length >= 32);
  assert.equal(app.locals.admins.get("super@ceea.org.pl").qrSetup, false);
  assert.notEqual(app.locals.admins.get("super@ceea.org.pl").secret, "OLD_SECRET");
  assert.equal(await adminSessions.getSession(targetToken1), null);
  assert.equal(await adminSessions.getSession(targetToken2), null);
  assert.ok(await adminSessions.getSession(otherToken), "Sesja innego admina nie powinna zostać usunięta");
});

test("deleteSessionsForEmail propaguje błąd bazy zamiast cicho go połykać", async () => {
  const mockSupabase = createMockSupabase(
    {
      admin_users: [
        { email: "super@ceea.org.pl", name: "Super", totp_secret: "S1", qr_setup: true, is_super: true },
        { email: "staff@ceea.org.pl", name: "Staff", totp_secret: "S2", qr_setup: true, is_super: false },
      ],
    },
    { errors: { "admin_sessions:delete": new Error("DB delete failed") } }
  );
  const { adminsService } = loadWithMockSupabase(mockSupabase);

  const app = { locals: { admins: new Map() } };
  await adminsService.loadAdminsIntoMemory(app);

  await assert.rejects(
    () => adminsService.removeAdmin("staff@ceea.org.pl", "super@ceea.org.pl", app),
    /DB delete failed/
  );
  // Nawet przy błędzie czyszczenia admin_sessions konto jest już usunięte z cache
  assert.equal(app.locals.admins.has("staff@ceea.org.pl"), false);

  await assert.rejects(
    () => adminsService.reset2fa("super@ceea.org.pl", app),
    /DB delete failed/
  );
  assert.equal(app.locals.admins.get("super@ceea.org.pl").qrSetup, false);
});

test("requireAdmin wpuszcza legalnego aktywnego admina (zwykłego i super admina)", async () => {
  const mockSupabase = createMockSupabase({
    admin_users: [
      { email: "super@ceea.org.pl", name: "Super", totp_secret: "S1", qr_setup: true, is_super: true },
      { email: "staff@ceea.org.pl", name: "Staff", totp_secret: "S2", qr_setup: true, is_super: false },
    ],
  });
  const { adminSessions, adminsService, auth } = loadWithMockSupabase(mockSupabase);

  const app = { locals: { admins: new Map() } };
  await adminsService.loadAdminsIntoMemory(app);

  const superToken = await adminSessions.createSession("super@ceea.org.pl");
  const ctx1 = createMockReqRes(app, { cookieToken: superToken });
  await auth.requireAdmin(ctx1.req, ctx1.res, ctx1.next);

  assert.equal(ctx1.nextCalled, true);
  assert.equal(ctx1.redirectTarget, null);
  assert.equal(ctx1.res.locals.adminUser.email, "super@ceea.org.pl");
  assert.equal(ctx1.res.locals.adminUser.isSuper, true);
  assert.equal(ctx1.req.admin.email, "super@ceea.org.pl");

  const staffToken = await adminSessions.createSession("staff@ceea.org.pl");
  const ctx2 = createMockReqRes(app, { bearerToken: staffToken });
  await auth.requireAdmin(ctx2.req, ctx2.res, ctx2.next);

  assert.equal(ctx2.nextCalled, true);
  assert.equal(ctx2.res.locals.adminUser.email, "staff@ceea.org.pl");
  assert.equal(ctx2.res.locals.adminUser.isSuper, false);
});

test("requireAdmin odrzuca usuniętego admina mimo ważnego wiersza w admin_sessions i usuwa osieroconą sesję", async () => {
  const mockSupabase = createMockSupabase({
    admin_users: [
      { email: "super@ceea.org.pl", name: "Super", totp_secret: "S1", qr_setup: true, is_super: true },
    ],
  });
  const { adminSessions, adminsService, auth } = loadWithMockSupabase(mockSupabase);

  const app = { locals: { admins: new Map() } };
  await adminsService.loadAdminsIntoMemory(app);

  // Symulacja osieroconej sesji po usuniętym adminie
  const orphanToken = await adminSessions.createSession("deleted@ceea.org.pl");
  assert.ok(await adminSessions.getSession(orphanToken));

  const ctx = createMockReqRes(app, { cookieToken: orphanToken });
  await auth.requireAdmin(ctx.req, ctx.res, ctx.next);

  assert.equal(ctx.nextCalled, false);
  assert.equal(ctx.redirectTarget, `${auth.ADMIN_PREFIX}/`);
  assert.equal(ctx.res.locals.adminUser, undefined);
  assert.equal(ctx.clearedCookies.length, 1);
  assert.equal(ctx.clearedCookies[0].name, "adminToken");
  assert.equal(await adminSessions.getSession(orphanToken), null);
});

test("requireAdmin odrzuca admina z qrSetup=false (po resecie 2FA) nawet przy starej sesji w DB", async () => {
  const mockSupabase = createMockSupabase({
    admin_users: [
      { email: "reset@ceea.org.pl", name: "Reset", totp_secret: "S1", qr_setup: false, is_super: true },
    ],
  });
  const { adminSessions, adminsService, auth } = loadWithMockSupabase(mockSupabase);

  const app = { locals: { admins: new Map() } };
  await adminsService.loadAdminsIntoMemory(app);

  const staleToken = await adminSessions.createSession("reset@ceea.org.pl");
  const ctx = createMockReqRes(app, { cookieToken: staleToken });
  await auth.requireAdmin(ctx.req, ctx.res, ctx.next);

  assert.equal(ctx.nextCalled, false);
  assert.equal(ctx.redirectTarget, `${auth.ADMIN_PREFIX}/`);
  assert.equal(ctx.clearedCookies[0].name, "adminToken");
  assert.equal(await adminSessions.getSession(staleToken), null);
});

test("requireAdmin i superOnly natychmiast respektują degradację roli isSuper oraz currentSession odrzuca nieaktywne konta", async () => {
  const mockSupabase = createMockSupabase({
    admin_users: [
      { email: "owner@ceea.org.pl", name: "Owner", totp_secret: "S1", qr_setup: true, is_super: true },
    ],
  });
  const { adminSessions, adminsService, auth } = loadWithMockSupabase(mockSupabase);

  const app = { locals: { admins: new Map() } };
  await adminsService.loadAdminsIntoMemory(app);

  const token = await adminSessions.createSession("owner@ceea.org.pl");

  // Degradacja roli w cache bez ponownego logowania
  app.locals.admins.get("owner@ceea.org.pl").isSuper = false;

  const ctx = createMockReqRes(app, { cookieToken: token, acceptsJson: true });
  await auth.requireAdmin(ctx.req, ctx.res, ctx.next);
  assert.equal(ctx.nextCalled, true);
  assert.equal(ctx.res.locals.adminUser.isSuper, false);

  let superNextCalled = false;
  auth.superOnly(ctx.req, ctx.res, () => {
    superNextCalled = true;
  });
  assert.equal(superNextCalled, false);
  assert.equal(ctx.statusCode, 403);

  // currentSession działa dla aktywnego admina i zwraca null po usunięciu
  const active = await auth.currentSession(ctx.req, app);
  assert.ok(active && active.email === "owner@ceea.org.pl");

  app.locals.admins.delete("owner@ceea.org.pl");
  assert.equal(await auth.currentSession(ctx.req, app), null);
});
