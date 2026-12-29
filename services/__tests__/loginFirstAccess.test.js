const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const express = require("express");

process.env.PANEL_URL = process.env.PANEL_URL || "https://panel.example.test";

const SUPABASE_PATH = require.resolve("../../config/supabase");
const MAILER_PATH = require.resolve("../mailer");
const USER_ROUTER_PATH = require.resolve("../../routes/user");

const tables = {
  users: [],
  payments: [],
  enrollments: [],
};

const sentMails = [];

function createMockSupabase(db) {
  return {
    from(table) {
      const state = { filters: [], patch: null, mode: "select", limitN: null };
      const rows = () => db[table] || [];
      const match = (row) => state.filters.every((fn) => fn(row));
      const api = {
        select() {
          state.mode = "select";
          return api;
        },
        update(patch) {
          state.mode = "update";
          state.patch = patch;
          return api;
        },
        eq(col, val) {
          state.filters.push((row) => row[col] === val);
          return api;
        },
        ilike(col, val) {
          const needle = String(val || "")
            .replace(/\\([\\%_])/g, "$1")
            .toLowerCase();
          state.filters.push((row) => String(row[col] || "").toLowerCase() === needle);
          return api;
        },
        limit(n) {
          state.limitN = n;
          return api;
        },
        async maybeSingle() {
          let found = rows().filter(match);
          if (state.limitN != null) found = found.slice(0, state.limitN);
          return { data: found[0] ? { ...found[0] } : null, error: null };
        },
        then(resolve, reject) {
          try {
            const found = rows().filter(match);
            if (state.mode === "update") {
              found.forEach((row) => Object.assign(row, state.patch));
            }
            resolve({ data: found, error: null });
          } catch (err) {
            reject(err);
          }
        },
      };
      return api;
    },
  };
}

require.cache[SUPABASE_PATH] = {
  id: SUPABASE_PATH,
  filename: SUPABASE_PATH,
  loaded: true,
  exports: createMockSupabase(tables),
};
require.cache[MAILER_PATH] = {
  id: MAILER_PATH,
  filename: MAILER_PATH,
  loaded: true,
  exports: {
    sendPasswordResetEmail: async (to, payload) => {
      sentMails.push({ to, payload });
    },
  },
};
delete require.cache[USER_ROUTER_PATH];
const userRouter = require("../../routes/user");

function resetDb({ users = [], payments = [], enrollments = [] } = {}) {
  tables.users = users.map((row) => ({ ...row }));
  tables.payments = payments.map((row) => ({ ...row }));
  tables.enrollments = enrollments.map((row) => ({ ...row }));
  sentMails.length = 0;
}

async function withServer(fn) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.isAdminPath = false;
    next();
  });
  app.use(userRouter);
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  try {
    await fn(port);
  } finally {
    await new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  }
}

async function postSprawdz(port, body) {
  const res = await fetch(`http://127.0.0.1:${port}/login/sprawdz`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return { statusCode: res.status, body: await res.json() };
}

test("first login without a password sends the setup email instead of asking for a password", async () => {
  await withServer(async (port) => {
    resetDb({
      users: [{ id: "u-new", email: "nowy@example.test", name: "Nowy", password_hash: null }],
      payments: [{ id: "p1", user_id: "u-new", status: "awaiting_transfer" }],
    });

    const firstLogin = await postSprawdz(port, { email: "Nowy@Example.TEST" });
    assert.equal(firstLogin.statusCode, 200);
    assert.deepEqual(firstLogin.body, { status: "sent" });
    assert.equal(sentMails.length, 1);
    assert.equal(sentMails[0].to, "nowy@example.test");
    assert.match(String(sentMails[0].payload.resetLink), /\/reset-hasla\?token=/);
    assert.ok(tables.users[0].reset_token_hash);

    resetDb({
      users: [{ id: "u-has", email: "staly@example.test", name: "Staly", password_hash: "hash" }],
      enrollments: [{ id: "e1", user_id: "u-has", status: "active" }],
    });
    const existing = await postSprawdz(port, { email: "staly@example.test" });
    assert.equal(existing.statusCode, 200);
    assert.deepEqual(existing.body, { status: "password" });
    assert.equal(sentMails.length, 0);

    resetDb();
    const unknown = await postSprawdz(port, { email: "brak@example.test" });
    assert.equal(unknown.statusCode, 200);
    assert.deepEqual(unknown.body, { status: "password" });
    assert.equal(sentMails.length, 0);
  });
});
