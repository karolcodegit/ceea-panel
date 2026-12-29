const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const { execFileSync } = require("node:child_process");
const ejs = require("ejs");
const speakeasy = require("speakeasy");

const EmailQueue = require("../emailQueue");
const { generateInvoiceNumber, insertInvoiceWithNumber } = require("../payments");
const { createAgentBudget, BudgetExceededError } = require("../agent/budget");
const {
  recordAuditEvent,
  sanitizeMetadata,
  isMissingSchemaError,
  resetAuditLogWarningsForTests,
} = require("../auditLog");
const authRouter = require("../../routes/auth");

const ROOT = path.join(__dirname, "../..");

function listFilesRecursive(dir, ext) {
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...listFilesRecursive(full, ext));
    } else if (entry.isFile() && full.endsWith(ext)) {
      results.push(full);
    }
  }
  return results;
}

function makeTempBudgetFile(name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ceea-inf01-test-"));
  return { dir, filePath: path.join(dir, `${name}.json`) };
}

// ---------------------------------------------------------------------------
// 1. SEC-16: Per-request CSP nonce, no script 'unsafe-inline', no inline handlers
// ---------------------------------------------------------------------------
test("SEC-16: server.js CSP uses per-request nonce, scriptSrcAttr 'none', and no script 'unsafe-inline'", async () => {
  const serverSrc = fs.readFileSync(path.join(ROOT, "server.js"), "utf8");
  assert.match(serverSrc, /res\.locals\.cspNonce\s*=\s*crypto\.randomBytes\(16\)\.toString\("base64"\)/);
  assert.match(serverSrc, /scriptSrcAttr:\s*\["'none'"\]/);
  assert.match(serverSrc, /'nonce-\$\{res\.locals\.cspNonce\}'/);

  const scriptSrcBlock = serverSrc.match(/scriptSrc:\s*\[[\s\S]*?\]/);
  assert.ok(scriptSrcBlock, "scriptSrc directive must exist in server.js");
  assert.doesNotMatch(scriptSrcBlock[0], /'unsafe-inline'/);

  // Spin up the real Express app on an ephemeral port (no live DB calls on unauthenticated GET /ceea-poznan-admin/)
  const prevNodeEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = "development";
  const serverPath = require.resolve("../../server");
  delete require.cache[serverPath];
  const app = require("../../server");
  const emailQueue = app.get("emailQueue");
  if (emailQueue && typeof emailQueue.stop === "function") emailQueue.stop();

  const srv = http.createServer(app);
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  try {
    const { port } = srv.address();
    const fetchPage = (reqPath) =>
      new Promise((resolve, reject) => {
        http
          .get({ host: "127.0.0.1", port, path: reqPath }, (res) => {
            let body = "";
            res.setEncoding("utf8");
            res.on("data", (c) => {
              body += c;
            });
            res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body }));
          })
          .on("error", reject);
      });

    const first = await fetchPage("/ceea-poznan-admin/");
    const second = await fetchPage("/ceea-poznan-admin/");
    assert.equal(first.status, 200);
    assert.equal(second.status, 200);

    const csp1 = String(first.headers["content-security-policy"] || "");
    const csp2 = String(second.headers["content-security-policy"] || "");
    assert.ok(csp1.length > 0, "Content-Security-Policy header must be set");

    const scriptDirective1 = csp1.split(";").find((d) => d.trim().startsWith("script-src ")) || "";
    const scriptDirective2 = csp2.split(";").find((d) => d.trim().startsWith("script-src ")) || "";
    assert.ok(scriptDirective1, "script-src directive must be present");
    assert.doesNotMatch(scriptDirective1, /'unsafe-inline'/);
    assert.match(csp1, /script-src-attr\s+'none'/);

    const m1 = scriptDirective1.match(/'nonce-([A-Za-z0-9+/=]+)'/);
    const m2 = scriptDirective2.match(/'nonce-([A-Za-z0-9+/=]+)'/);
    assert.ok(m1 && m1[1], "First response CSP must include a nonce");
    assert.ok(m2 && m2[1], "Second response CSP must include a nonce");
    assert.notEqual(m1[1], m2[1], "CSP nonce must be unique per request");

    assert.ok(
      first.body.includes(`nonce="${m1[1]}"`),
      "Rendered login HTML must embed the matching per-request CSP nonce"
    );
  } finally {
    await new Promise((resolve) => srv.close(resolve));
    delete require.cache[serverPath];
    if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prevNodeEnv;
  }
});

test("SEC-16: all EJS views have zero inline event handlers, zero javascript: URIs, and nonce on every inline <script>", () => {
  const ejsFiles = [
    ...listFilesRecursive(path.join(ROOT, "views"), ".ejs"),
    ...listFilesRecursive(path.join(ROOT, "admin"), ".ejs"),
  ];
  assert.ok(ejsFiles.length > 20, "Expected EJS views in views/ and admin/");

  const inlineHandlerHits = [];
  const javascriptUriHits = [];
  const unnoncedInlineScriptHits = [];

  for (const file of ejsFiles) {
    const rel = path.relative(ROOT, file);
    const src = fs.readFileSync(file, "utf8");

    // Inline HTML event handler attributes inside tags (e.g. <button onclick="...">)
    if (/<[^>]*\s+on[a-z]+\s*=/i.test(src)) {
      inlineHandlerHits.push(rel);
    }

    if (/javascript:/i.test(src)) {
      javascriptUriHits.push(rel);
    }

    // Match every <script ...> opening tag (allowing embedded EJS tags like <% if (...) { %>)
    const scriptOpenTagRe = /<script\b(?:<%[\s\S]*?%>|[^>])*>/gi;
    let match;
    while ((match = scriptOpenTagRe.exec(src)) !== null) {
      const tag = match[0];
      const isExternal = /\bsrc\s*=/i.test(tag);
      const isJsonData = /\btype\s*=\s*["']application\/json["']/i.test(tag);
      if (isExternal || isJsonData) continue;
      if (!/nonce\s*=\s*["']<%=\s*locals\.cspNonce\s*%>["']/.test(tag)) {
        unnoncedInlineScriptHits.push(`${rel}: ${tag}`);
      }
    }
  }

  assert.deepEqual(inlineHandlerHits, [], `Inline event handlers found: ${inlineHandlerHits.join(", ")}`);
  assert.deepEqual(javascriptUriHits, [], `javascript: URIs found: ${javascriptUriHits.join(", ")}`);
  assert.deepEqual(
    unnoncedInlineScriptHits,
    [],
    `Inline <script> tags missing cspNonce: ${unnoncedInlineScriptHits.join("; ")}`
  );

  // Verify rendering views/error.ejs with cspNonce injects the nonce attribute
  const errTpl = fs.readFileSync(path.join(ROOT, "views/error.ejs"), "utf8");
  const renderedErr = ejs.render(
    errTpl,
    {
      title: "404",
      message: "Brak strony",
      csrfToken: "tok",
      cspNonce: "TEST_NONCE_123",
    },
    { filename: path.join(ROOT, "views/error.ejs") }
  );
  assert.match(renderedErr, /<script nonce="TEST_NONCE_123">/);
});

// ---------------------------------------------------------------------------
// 2. INF-01: Shared runtime state with safe pre-migration fallbacks
// ---------------------------------------------------------------------------
test("INF-01: admin cache refreshAdminsIfStale & refreshAdminByEmail sync from DB with fallback", async () => {
  const supabasePath = require.resolve("../../config/supabase");
  const adminsPath = require.resolve("../admins");
  const adminSessionsPath = require.resolve("../adminSessions");
  const origSupabase = require.cache[supabasePath];
  const origAdmins = require.cache[adminsPath];
  const origAdminSessions = require.cache[adminSessionsPath];

  let dbRows = [
    { email: "a@ceea.org.pl", name: "Admin A", totp_secret: "SEC1", qr_setup: true, is_super: false },
  ];
  let selectCalls = 0;
  let failNext = false;

  const mockSupabase = {
    from(table) {
      assert.equal(table, "admin_users");
      return {
        select() {
          selectCalls += 1;
          const chain = {
            eq(_col, val) {
              return {
                maybeSingle: async () => {
                  if (failNext) return { data: null, error: { message: "db unreachable" } };
                  const row = dbRows.find((r) => r.email === val) || null;
                  return { data: row, error: null };
                },
              };
            },
            then(resolve, reject) {
              if (failNext) {
                return Promise.resolve({ data: null, error: { message: "db unreachable" } }).then(resolve, reject);
              }
              return Promise.resolve({ data: dbRows.map((r) => ({ ...r })), error: null }).then(resolve, reject);
            },
          };
          return chain;
        },
      };
    },
  };

  try {
    require.cache[supabasePath] = { id: supabasePath, filename: supabasePath, loaded: true, exports: mockSupabase };
    delete require.cache[adminsPath];
    const adminsService = require("../admins");

    const app = { locals: { admins: new Map() } };
    await adminsService.loadAdminsIntoMemory(app);
    assert.equal(app.locals.admins.get("a@ceea.org.pl").isSuper, false);
    assert.equal(selectCalls, 1);

    // Fresh cache -> no extra DB query
    await adminsService.refreshAdminsIfStale(app, { ttlMs: 60_000 });
    assert.equal(selectCalls, 1);

    // Simulate role change on another instance + expired TTL
    dbRows = [
      { email: "a@ceea.org.pl", name: "Admin A", totp_secret: "SEC1", qr_setup: true, is_super: true },
    ];
    app.locals.adminsLoadedAt = Date.now() - 120_000;
    await adminsService.refreshAdminsIfStale(app, { ttlMs: 30_000 });
    assert.equal(selectCalls, 2);
    assert.equal(app.locals.admins.get("a@ceea.org.pl").isSuper, true);

    // refreshAdminByEmail updates cache and falls back to cache on DB error
    failNext = true;
    const cachedOnErr = await adminsService.refreshAdminByEmail("a@ceea.org.pl", app);
    assert.equal(cachedOnErr?.email, "a@ceea.org.pl");
    assert.equal(cachedOnErr?.isSuper, true);

    // Deleted admin removed from cache when DB returns null
    failNext = false;
    dbRows = [];
    const deleted = await adminsService.refreshAdminByEmail("a@ceea.org.pl", app);
    assert.equal(deleted, null);
    assert.equal(app.locals.admins.has("a@ceea.org.pl"), false);
  } finally {
    if (origSupabase) require.cache[supabasePath] = origSupabase;
    else delete require.cache[supabasePath];
    if (origAdmins) require.cache[adminsPath] = origAdmins;
    else delete require.cache[adminsPath];
    if (origAdminSessions) require.cache[adminSessionsPath] = origAdminSessions;
    else delete require.cache[adminSessionsPath];
  }
});

test("INF-01: TOTP shared replay protection works across instances, falls back when column missing, and fails closed on DB error", async () => {
  const { verifyTotpWithSharedReplayProtection, lastTotpStepByEmail } = authRouter._helpers;
  const secret = speakeasy.generateSecret({ length: 20 }).base32;
  const token = speakeasy.totp({ secret, encoding: "base32" });

  // 1) Shared DB path: two "instances" (clear local map between calls)
  const emailShared = `inf01-shared-${Date.now()}@ceea.org.pl`;
  let persistedStep = null;
  const sharedDb = {
    from(table) {
      assert.equal(table, "admin_users");
      return {
        update(payload) {
          return {
            eq() {
              return {
                or() {
                  return {
                    select: async () => {
                      if (persistedStep === null || persistedStep < payload.last_totp_step) {
                        persistedStep = payload.last_totp_step;
                        return { data: [{ email: emailShared }], error: null };
                      }
                      return { data: [], error: null };
                    },
                  };
                },
              };
            },
          };
        },
      };
    },
  };

  assert.equal(
    await verifyTotpWithSharedReplayProtection({ email: emailShared, secret }, token, sharedDb),
    true
  );
  // Simulate second instance with empty in-memory map
  lastTotpStepByEmail.delete(emailShared);
  assert.equal(
    await verifyTotpWithSharedReplayProtection({ email: emailShared, secret }, token, sharedDb),
    false
  );

  // 2) Pre-migration fallback (42703 column does not exist): falls back to local map
  const emailFallback = `inf01-fallback-${Date.now()}@ceea.org.pl`;
  const missingColDb = {
    from: () => ({
      update: () => ({
        eq: () => ({
          or: () => ({
            select: async () => ({
              data: null,
              error: { code: "42703", message: 'column "last_totp_step" does not exist' },
            }),
          }),
        }),
      }),
    }),
  };

  assert.equal(
    await verifyTotpWithSharedReplayProtection({ email: emailFallback, secret }, token, missingColDb),
    true
  );
  assert.equal(
    await verifyTotpWithSharedReplayProtection({ email: emailFallback, secret }, token, missingColDb),
    false
  );

  // 3) Unexpected DB error fails closed
  const emailErr = `inf01-err-${Date.now()}@ceea.org.pl`;
  const brokenDb = {
    from: () => ({
      update: () => ({
        eq: () => ({
          or: () => ({
            select: async () => ({ data: null, error: { code: "57P01", message: "connection lost" } }),
          }),
        }),
      }),
    }),
  };
  assert.equal(
    await verifyTotpWithSharedReplayProtection({ email: emailErr, secret }, token, brokenDb),
    false
  );
});

test("INF-01: EmailQueue shared cooldown, pre-migration fallback, and atomic claim lease", async () => {
  const nowMs = Date.parse("2026-12-27T12:00:00.000Z");
  const runtimeState = new Map();

  // Shared cooldown sync across two queue instances
  const sharedSupabase = {
    from(table) {
      if (table === "runtime_state") {
        return {
          select: () => ({
            eq: (_c, key) => ({
              limit: async () => ({
                data: runtimeState.has(key) ? [{ value: runtimeState.get(key) }] : [],
                error: null,
              }),
            }),
          }),
          upsert: async (payload) => {
            runtimeState.set(payload.key, payload.value);
            return { error: null };
          },
        };
      }
      throw new Error(`Unexpected table ${table}`);
    },
  };

  const q1 = new EmailQueue(sharedSupabase, { startTimer: false, now: () => nowMs });
  const q2 = new EmailQueue(sharedSupabase, { startTimer: false, now: () => nowMs });
  q1.cooldownUntil = nowMs + 15 * 60 * 1000;
  q1.cooldownReason = "Limit godzinowy Polpo";
  q1.consecutiveRateLimitHits = 2;
  await q1.persistSharedCooldown();

  await q2.syncSharedCooldown(nowMs);
  assert.equal(q2.cooldownUntil, nowMs + 15 * 60 * 1000);
  assert.equal(q2.cooldownReason, "Limit godzinowy Polpo");
  assert.equal(q2.consecutiveRateLimitHits, 2);

  // Fallback when runtime_state table does not exist yet (42P01)
  const missingTableSupabase = {
    from(table) {
      if (table === "runtime_state") {
        return {
          select: () => ({
            eq: () => ({
              limit: async () => ({ data: null, error: { code: "42P01", message: "relation runtime_state does not exist" } }),
            }),
          }),
          upsert: async () => ({ error: { code: "42P01", message: "relation runtime_state does not exist" } }),
        };
      }
      throw new Error(`Unexpected table ${table}`);
    },
  };
  const qFallback = new EmailQueue(missingTableSupabase, { startTimer: false, now: () => nowMs });
  await qFallback.syncSharedCooldown(nowMs);
  assert.equal(qFallback.runtimeStateSupported, false);

  // Atomic claim lease contention: second instance sees 0 claimed rows and does not call sendMail
  let sendCalls = 0;
  const contendedDb = {
    from(table) {
      if (table === "runtime_state") {
        return {
          select: () => ({ eq: () => ({ limit: async () => ({ data: [], error: null }) }) }),
          upsert: async () => ({ error: null }),
        };
      }
      if (table === "email_daily_stats") {
        return { select: () => ({ eq: () => ({ limit: async () => ({ data: [{ count: 0 }], error: null }) }) }) };
      }
      if (table === "email_queue") {
        return {
          select(_cols, opts) {
            if (opts?.head) {
              return { eq: () => ({ gte: async () => ({ count: 0, error: null }) }) };
            }
            return {
              eq: () => ({
                lte: () => ({
                  order: () => ({
                    order: () => ({
                      limit: async () => ({
                        data: [
                          {
                            id: 77,
                            recipient_email: "jan@example.com",
                            subject: "Test",
                            status: "pending",
                            scheduled_at: new Date(nowMs - 1000).toISOString(),
                          },
                        ],
                        error: null,
                      }),
                    }),
                  }),
                }),
              }),
            };
          },
          update() {
            return {
              eq: () => ({
                eq: () => ({
                  eq: () => ({
                    select: async () => ({ data: [], error: null }), // already claimed by another replica
                  }),
                }),
              }),
            };
          },
        };
      }
      throw new Error(`Unexpected table ${table}`);
    },
  };

  const qContended = new EmailQueue(contendedDb, {
    startTimer: false,
    now: () => nowMs,
    sendMail: async () => {
      sendCalls += 1;
    },
  });
  const res = await qContended.process();
  assert.deepEqual(res, { ok: false, contended: true });
  assert.equal(sendCalls, 0);
});

test("INF-01: invoice sequence allocation uses shared RPC and falls back cleanly when RPC is missing", async () => {
  const fixedDate = new Date("2026-12-27T12:00:00.000Z");

  // 1) Shared RPC path
  const rpcCalls = [];
  const rpcDb = {
    async rpc(name, params) {
      rpcCalls.push({ name, params });
      return { data: 42, error: null };
    },
    from(table) {
      assert.equal(table, "invoices");
      return {
        insert(row) {
          return {
            select: () => ({
              single: async () => ({ data: { id: "inv-42", ...row }, error: null }),
            }),
          };
        },
      };
    },
  };

  const num = await generateInvoiceNumber(rpcDb, { now: fixedDate });
  assert.equal(num, "FV/2026/0042");
  assert.equal(rpcCalls[0].name, "allocate_invoice_sequence");
  assert.deepEqual(rpcCalls[0].params, { p_year: 2026 });

  const inserted = await insertInvoiceWithNumber(
    rpcDb,
    (invoice_number) => ({ invoice_number, buyer_name: "Test" }),
    { now: fixedDate }
  );
  assert.equal(inserted.invoice_number, "FV/2026/0042");

  // 2) Fallback when RPC does not exist yet (42883)
  const fallbackDb = {
    async rpc() {
      return { data: null, error: { code: "42883", message: "function allocate_invoice_sequence does not exist" } };
    },
    from(table) {
      assert.equal(table, "invoices");
      return {
        select: () => ({
          gte: () => ({
            lt: async () => ({ data: [{ invoice_number: "FV/2026/0007" }], error: null }),
          }),
        }),
      };
    },
  };
  const fallbackNum = await generateInvoiceNumber(fallbackDb, { now: fixedDate });
  assert.equal(fallbackNum, "FV/2026/0008");
});

test("INF-01: agent daily budget uses shared DB/RPCs and falls back cleanly before migration", async () => {
  const fixedNow = () => new Date("2026-12-27T12:00:00.000Z");

  // 1) Shared DB + RPC path
  const tmp1 = makeTempBudgetFile("shared");
  try {
    let sharedSpend = 4.95;
    let sharedEscalations = 1;
    const rpcLog = [];

    const sharedDb = {
      async rpc(name, params) {
        rpcLog.push({ name, params });
        if (name === "agent_budget_add_spend") {
          sharedSpend = Math.round((sharedSpend + Number(params.p_delta_usd)) * 1_000_000) / 1_000_000;
          return { data: sharedSpend, error: null };
        }
        if (name === "agent_budget_consume_escalation") {
          if (sharedEscalations >= params.p_limit) {
            return { data: [{ allowed: false, current_count: sharedEscalations }], error: null };
          }
          sharedEscalations += 1;
          return { data: [{ allowed: true, current_count: sharedEscalations }], error: null };
        }
        throw new Error(`Unexpected rpc ${name}`);
      },
      from(table) {
        if (table === "agent_drafts") {
          return { select: () => ({ gte: async () => ({ data: [], error: null }) }) };
        }
        if (table === "chat_tickets") {
          return { select: () => ({ gte: async () => ({ count: 0, error: null }) }) };
        }
        if (table === "agent_daily_budget") {
          return {
            select: () => ({
              eq: () => ({
                maybeSingle: async () => ({
                  data: { day: "2026-12-27", spent_usd: sharedSpend, escalations: sharedEscalations },
                  error: null,
                }),
              }),
            }),
          };
        }
        throw new Error(`Unexpected table ${table}`);
      },
    };

    const budget = createAgentBudget({
      filePath: tmp1.filePath,
      dailyLimitUsd: 5.0,
      dailyEscalateLimit: 2,
      now: fixedNow,
    });

    // Small reservation fits within remaining $0.05 -> settles & persists via RPC
    const reservation = await budget.reserveCall({
      supabase: sharedDb,
      estimatedPromptTokens: 1000,
      maxCompletionTokens: 500,
    });
    reservation.settle({ prompt_tokens: 1000, completion_tokens: 500 });
    await reservation.flush();
    assert.ok(rpcLog.some((r) => r.name === "agent_budget_add_spend"));

    // Next large call exceeds shared $5.00 cap
    await assert.rejects(
      () =>
        budget.reserveCall({
          supabase: sharedDb,
          estimatedPromptTokens: 10_000,
          maxCompletionTokens: 5000,
        }),
      BudgetExceededError
    );

    // Escalation RPC allows #2, then rejects #3
    const esc2 = await budget.consumeDailyEscalation({ supabase: sharedDb });
    assert.equal(esc2.count, 2);
    await assert.rejects(
      () => budget.consumeDailyEscalation({ supabase: sharedDb }),
      BudgetExceededError
    );
  } finally {
    fs.rmSync(tmp1.dir, { recursive: true, force: true });
  }

  // 2) Pre-migration fallback (42P01 / 42883)
  const tmp2 = makeTempBudgetFile("fallback");
  try {
    const missingDb = {
      async rpc() {
        return { data: null, error: { code: "42883", message: "function does not exist" } };
      },
      from(table) {
        if (table === "agent_drafts") {
          return { select: () => ({ gte: async () => ({ data: [{ meta: { costUsd: 0.5 } }], error: null }) }) };
        }
        if (table === "chat_tickets") {
          return { select: () => ({ gte: async () => ({ count: 1, error: null }) }) };
        }
        if (table === "agent_daily_budget") {
          return {
            select: () => ({
              eq: () => ({
                maybeSingle: async () => ({
                  data: null,
                  error: { code: "42P01", message: "relation agent_daily_budget does not exist" },
                }),
              }),
            }),
          };
        }
        throw new Error(`Unexpected table ${table}`);
      },
    };

    const budget = createAgentBudget({
      filePath: tmp2.filePath,
      dailyLimitUsd: 5.0,
      dailyEscalateLimit: 2,
      now: fixedNow,
    });
    const res = await budget.reserveCall({
      supabase: missingDb,
      estimatedPromptTokens: 500,
      maxCompletionTokens: 200,
    });
    res.settle({ prompt_tokens: 500, completion_tokens: 200 });
    await res.flush();
    assert.ok(budget.getSnapshot().spentUsd > 0.5);

    const esc = await budget.consumeDailyEscalation({ supabase: missingDb });
    assert.equal(esc.count, 2);
    await assert.rejects(() => budget.consumeDailyEscalation({ supabase: missingDb }), BudgetExceededError);
  } finally {
    fs.rmSync(tmp2.dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 3. INF-02: Audit log writes, metadata sanitization, missing-table fallback & hooks
// ---------------------------------------------------------------------------
test("INF-02: recordAuditEvent writes sanitized rows, strips secrets, and degrades safely before migration", async () => {
  resetAuditLogWarningsForTests();

  const insertedRows = [];
  const okDb = {
    from(table) {
      assert.equal(table, "audit_logs");
      return {
        insert: async (row) => {
          insertedRows.push(row);
          return { error: null };
        },
      };
    },
  };

  const req = {
    ip: "127.0.0.1",
    admin: { email: "Admin@CEEA.ORG.PL" },
    get(h) {
      return h.toLowerCase() === "user-agent" ? "Mozilla/5.0\r\nInjected" : "";
    },
  };

  const res = await recordAuditEvent({
    supabase: okDb,
    req,
    action: "settings.api_key_reveal",
    targetType: "api_key",
    targetId: 12,
    status: "success",
    metadata: {
      keyName: "OPENAI_API_KEY",
      secret: "sk-must-not-be-stored",
      password: "pw",
      token: "tok",
      totp: "123456",
      value: "raw-secret-value",
      body: "raw-body",
      setup_link: "https://panel/setup?t=xyz",
      tags: ["ok\r\nline", 42],
    },
  });

  assert.deepEqual(res, { ok: true });
  assert.equal(insertedRows.length, 1);
  const row = insertedRows[0];
  assert.equal(row.actor_email, "admin@ceea.org.pl");
  assert.equal(row.actor_type, "admin");
  assert.equal(row.action, "settings.api_key_reveal");
  assert.equal(row.target_type, "api_key");
  assert.equal(row.target_id, "12");
  assert.equal(row.status, "success");
  assert.equal(row.ip, "127.0.0.1");
  assert.equal(row.user_agent, "Mozilla/5.0 Injected");
  assert.deepEqual(row.metadata, { keyName: "OPENAI_API_KEY", tags: ["ok line", 42] });

  // Direct sanitizeMetadata checks
  const cleaned = sanitizeMetadata({ api_key: "x", private_key: "y", authorization: "Bearer z", safe: "ok" });
  assert.deepEqual(cleaned, { safe: "ok" });
  assert.equal(isMissingSchemaError({ code: "42P01" }), true);
  assert.equal(isMissingSchemaError({ code: "PGRST205" }), true);
  assert.equal(isMissingSchemaError({ code: "23505" }), false);

  // Missing table before migration returns { ok: false, missingTable: true } without throwing
  const missingDb = {
    from: () => ({
      insert: async () => ({ error: { code: "42P01", message: 'relation "public.audit_logs" does not exist' } }),
    }),
  };
  const fallbackRes = await recordAuditEvent({
    supabase: missingDb,
    actorEmail: "admin@ceea.org.pl",
    action: "admin.login",
  });
  assert.deepEqual(fallbackRes, { ok: false, missingTable: true });

  // Verify audit hooks are wired across sensitive routes/modules
  for (const rel of [
    "routes/auth.js",
    "routes/admin.js",
    "routes/serwis.js",
    "admin/server/modules/admins.js",
    "admin/server/modules/settings.js",
    "admin/server/modules/payments.js",
    "admin/server/modules/invoices.js",
  ]) {
    const src = fs.readFileSync(path.join(ROOT, rel), "utf8");
    assert.match(src, /recordAuditEvent\(/, `${rel} must call recordAuditEvent`);
  }
});

// ---------------------------------------------------------------------------
// 4. All 3 SQL migrations exist and match the intended schema
// ---------------------------------------------------------------------------
test("SQL migrations: all 3 migration files exist and define the intended schema & RLS", () => {
  const m1Path = path.join(ROOT, "supabase/migrations/20261227_01_invoices_unique_indexes.sql");
  const m2Path = path.join(ROOT, "supabase/migrations/20261227_02_audit_logs.sql");
  const m3Path = path.join(ROOT, "supabase/migrations/20261227_03_shared_runtime_state.sql");

  for (const p of [m1Path, m2Path, m3Path]) {
    assert.ok(fs.existsSync(p), `Missing migration file: ${p}`);
  }

  const m1 = fs.readFileSync(m1Path, "utf8");
  assert.match(m1, /CREATE UNIQUE INDEX IF NOT EXISTS invoices_payment_id_key\s+ON public\.invoices \(payment_id\)\s+WHERE payment_id IS NOT NULL/i);
  assert.match(m1, /CREATE UNIQUE INDEX IF NOT EXISTS invoices_book_order_id_key\s+ON public\.invoices \(book_order_id\)\s+WHERE book_order_id IS NOT NULL/i);

  const m2 = fs.readFileSync(m2Path, "utf8");
  assert.match(m2, /CREATE TABLE IF NOT EXISTS public\.audit_logs\b/i);
  for (const col of ["created_at", "actor_email", "actor_type", "action", "target_type", "target_id", "status", "ip", "user_agent", "metadata"]) {
    assert.match(m2, new RegExp(`\\b${col}\\b`, "i"), `audit_logs missing column ${col}`);
  }
  assert.match(m2, /ALTER TABLE public\.audit_logs ENABLE ROW LEVEL SECURITY/i);
  assert.match(m2, /REVOKE ALL ON TABLE public\.audit_logs FROM anon, authenticated/i);

  const m3 = fs.readFileSync(m3Path, "utf8");
  assert.match(m3, /ALTER TABLE public\.admin_users\s+ADD COLUMN IF NOT EXISTS last_totp_step bigint/i);
  assert.match(m3, /CREATE TABLE IF NOT EXISTS public\.runtime_state\b/i);
  assert.match(m3, /ALTER TABLE public\.runtime_state ENABLE ROW LEVEL SECURITY/i);
  assert.match(m3, /CREATE TABLE IF NOT EXISTS public\.agent_daily_budget\b/i);
  assert.match(m3, /CREATE OR REPLACE FUNCTION public\.agent_budget_add_spend\(/i);
  assert.match(m3, /CREATE OR REPLACE FUNCTION public\.agent_budget_consume_escalation\(/i);
  assert.match(m3, /CREATE TABLE IF NOT EXISTS public\.invoice_sequences\b/i);
  assert.match(m3, /CREATE OR REPLACE FUNCTION public\.allocate_invoice_sequence\(/i);
  assert.match(m3, /pg_advisory_xact_lock/i);
  assert.match(m3, /REVOKE ALL ON FUNCTION public\.allocate_invoice_sequence\(integer\) FROM PUBLIC, anon, authenticated/i);
});

// ---------------------------------------------------------------------------
// 5. services/payments.js does NOT require("puppeteer") at module load
// ---------------------------------------------------------------------------
test("services/payments.js loads cleanly without requiring puppeteer at module load (no ERR_REQUIRE_ESM)", () => {
  const src = fs.readFileSync(path.join(ROOT, "services/payments.js"), "utf8");
  assert.doesNotMatch(src, /require\(\s*["']puppeteer["']\s*\)/);
  assert.match(src, /import\(\s*["']puppeteer["']\s*\)/);

  // Fresh child process with zero Module._load stubs to verify real Node 22 module loading
  const stdout = execFileSync(
    process.execPath,
    [
      "-e",
      `const p = require("./services/payments");
       const loadedPuppeteer = Object.keys(require.cache).some((k) => k.includes("/puppeteer/"));
       console.log(JSON.stringify({ ok: typeof p.generateInvoicePDF === "function", loadedPuppeteer }));`,
    ],
    { cwd: ROOT, encoding: "utf8" }
  ).trim();
  const parsed = JSON.parse(stdout);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.loadedPuppeteer, false);
});
