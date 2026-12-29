// services/admins.js — zarządzanie administratorami (model: TOTP, bez haseł)
// Źródłem prawdy jest tabela admin_users; app.locals.admins (Map) to cache
// używany przez routes/auth.js – zawsze trzymaj je w synchronizacji.
//
// BEZPIECZEŃSTWO 2FA: nowy/zresetowany admin NIE dostaje QR od razu po
// wpisaniu emaila. Dostaje mailem jednorazowy link z tokenem (SHA-256 w bazie,
// ważny 24 h) i dopiero z ważnym tokenem /api/auth/start zwraca kod QR.
// To zamyka okno przejęcia konta między utworzeniem konta a zeskanowaniem QR.
const speakeasy = require("speakeasy");
const crypto = require("crypto");
const supabase = require("../config/supabase");
const adminSessions = require("./adminSessions");

const SETUP_TOKEN_TTL_MS = 24 * 60 * 60 * 1000; // link konfiguracyjny ważny 24 h
const ADMINS_CACHE_TTL_MS = Math.max(
  1000,
  Number(process.env.ADMINS_CACHE_TTL_MS) || 30 * 1000
);

const hashToken = (token) =>
  crypto.createHash("sha256").update(String(token)).digest("hex");

// Mapowanie wiersz DB <-> obiekt w app.locals.admins
const rowToAdmin = (r) => ({
  email: r.email,
  name: r.name || "",
  secret: r.totp_secret,
  qrSetup: !!r.qr_setup,
  backupCodes: r.backup_codes || [],
  isSuper: !!r.is_super,
  avatar_url: r.avatar_url || null,
  position: r.position || null,
  setupTokenHash: r.setup_token_hash || null,
  setupTokenExpires: r.setup_token_expires || null,
});
const adminToRow = (a) => ({
  email: a.email,
  name: a.name,
  totp_secret: a.secret,
  qr_setup: a.qrSetup,
  backup_codes: a.backupCodes || [],
});

const listAdmins = async () => {
  const { data, error } = await supabase
    .from("admin_users")
    .select("email, name, qr_setup, created_at, updated_at, last_login, is_super")
    .order("created_at", { ascending: true });
  if (error) throw error;
  return data || [];
};

// Generuje nowy sekret TOTP + jednorazowy token konfiguracji (zapis do bazy i cache).
// Zwraca surowy token — trafia TYLKO do maila, nigdy do logów ani odpowiedzi API.
async function issueSetupToken(email, app) {
  const setupToken = crypto.randomBytes(32).toString("hex");
  const updates = {
    setup_token_hash: hashToken(setupToken),
    setup_token_expires: new Date(Date.now() + SETUP_TOKEN_TTL_MS).toISOString(),
  };
  const { error } = await supabase.from("admin_users").update(updates).eq("email", email);
  if (error) throw error;

  const cached = app.locals.admins.get(email);
  if (cached) {
    cached.setupTokenHash = updates.setup_token_hash;
    cached.setupTokenExpires = updates.setup_token_expires;
  }
  return setupToken;
}

// Weryfikacja tokenu konfiguracji (stałoczasowa) + ważność.
function verifySetupToken(admin, token) {
  if (!admin || !token || !admin.setupTokenHash || !admin.setupTokenExpires) return false;
  if (new Date(admin.setupTokenExpires).getTime() < Date.now()) return false;
  const a = Buffer.from(admin.setupTokenHash, "hex");
  const b = Buffer.from(hashToken(token), "hex");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// Po udanej konfiguracji 2FA token staje się bezużyteczny.
async function clearSetupToken(email, app) {
  await supabase
    .from("admin_users")
    .update({ setup_token_hash: null, setup_token_expires: null })
    .eq("email", email);
  const cached = app.locals.admins.get(email);
  if (cached) {
    cached.setupTokenHash = null;
    cached.setupTokenExpires = null;
  }
}

// Zwraca { email, setupToken } — route wysyła link mailem.
const createAdmin = async ({ email, name }, app) => {
  email = email.trim().toLowerCase();
  if (!/^\S+@\S+\.\S+$/.test(email)) throw new Error("Nieprawidłowy email");

  const { data: existing } = await supabase
    .from("admin_users").select("email").eq("email", email).maybeSingle();
  if (existing) throw new Error("Ten email już istnieje");

  const secret = speakeasy.generateSecret({ length: 32 }).base32;
  const row = { email, name: name || null, totp_secret: secret, qr_setup: false, backup_codes: [] };

  const { error } = await supabase.from("admin_users").insert(row);
  if (error) throw error;

  // synchronizacja cache (format zgodny z routes/auth.js)
  app.locals.admins.set(email, rowToAdmin(row));

  const setupToken = await issueSetupToken(email, app);
  return { email, setupToken };
};

const removeAdmin = async (email, currentEmail, app) => {
  const targetEmail = String(email || "").trim().toLowerCase();
  const actorEmail = String(currentEmail || "").trim().toLowerCase();
  if (!targetEmail) throw new Error("Nieprawidłowy email");
  if (targetEmail === actorEmail) throw new Error("Nie możesz usunąć własnego konta");
  const admins = await listAdmins();
  if (admins.length <= 1) throw new Error("Musi zostać przynajmniej jeden administrator");

  const { error } = await supabase.from("admin_users").delete().eq("email", targetEmail);
  if (error) throw error;
  app?.locals?.admins?.delete(targetEmail);
  if (email && email !== targetEmail) app?.locals?.admins?.delete(email);

  await adminSessions.deleteSessionsForEmail(targetEmail);
};

const reset2fa = async (email, app) => {
  const targetEmail = String(email || "").trim().toLowerCase();
  if (!targetEmail) throw new Error("Nieprawidłowy email");

  const secret = speakeasy.generateSecret({ length: 32 }).base32;
  const { error } = await supabase.from("admin_users")
    .update({ totp_secret: secret, qr_setup: false, backup_codes: [] })
    .eq("email", targetEmail);
  if (error) throw error;

  const cached =
    app?.locals?.admins?.get(targetEmail) ||
    (email ? app?.locals?.admins?.get(email) : null);
  if (cached) {
    cached.secret = secret;
    cached.qrSetup = false;
    cached.backupCodes = [];
  }

  await adminSessions.deleteSessionsForEmail(targetEmail);

  // Reset 2FA = nowy link konfiguracyjny (stary QR i stary token przestają działać)
  const setupToken = await issueSetupToken(targetEmail, app);
  return { setupToken };
};

// Start aplikacji: załaduj adminów z bazy do app.locals.admins
// (wywołaj w app.js ZAMIAST obecnego ładowania z config/admins.js)
const loadAdminsIntoMemory = async (app) => {
  const { data, error } = await supabase.from("admin_users").select("*");
  if (error) throw error;
  app.locals.admins = new Map(
    (data || []).map((r) => [String(r.email || "").trim().toLowerCase(), rowToAdmin(r)])
  );
  app.locals.adminsLoadedAt = Date.now();
  console.log(`✅ Załadowano ${app.locals.admins.size} administratorów z bazy`);
};

// INF-01: okresowe odświeżanie cache app.locals.admins z tabeli admin_users
// (zmiany roli, usunięcie admina lub reset 2FA na innej instancji propagują się
// automatycznie w czasie <= ADMINS_CACHE_TTL_MS, bez potrzeby Redis).
async function refreshAdminsIfStale(app, { force = false, ttlMs = ADMINS_CACHE_TTL_MS } = {}) {
  if (!app || !app.locals) return;
  if (!force) {
    // Jeśli test jednostkowy wstrzyknął app.locals.admins bez loadAdminsIntoMemory, nie nadpisujemy go.
    if (typeof app.locals.adminsLoadedAt !== "number") return;
    if (Date.now() - app.locals.adminsLoadedAt < ttlMs) return;
  }
  if (app.locals._adminsRefreshPromise) {
    await app.locals._adminsRefreshPromise;
    return;
  }
  const run = (async () => {
    try {
      const { data, error } = await supabase.from("admin_users").select("*");
      if (error) throw error;
      app.locals.admins = new Map(
        (data || []).map((r) => [String(r.email || "").trim().toLowerCase(), rowToAdmin(r)])
      );
      app.locals.adminsLoadedAt = Date.now();
    } catch (err) {
      console.error("[admins] Nie udało się odświeżyć cache administratorów:", err.message || err);
      if (force) throw err;
    } finally {
      app.locals._adminsRefreshPromise = null;
    }
  })();
  app.locals._adminsRefreshPromise = run;
  await run;
}

// INF-01: świeży odczyt pojedynczego admina z DB (używane w auth / logowaniu,
// żeby nowy admin lub reset 2FA na instancji A od razu działał na instancji B).
async function refreshAdminByEmail(email, app) {
  const normalized = String(email || "").trim().toLowerCase();
  if (!normalized) return null;
  try {
    const { data, error } = await supabase
      .from("admin_users")
      .select("*")
      .eq("email", normalized)
      .maybeSingle();
    if (error) throw error;
    if (!app?.locals?.admins) return data ? rowToAdmin(data) : null;
    if (!data) {
      app.locals.admins.delete(normalized);
      return null;
    }
    const fresh = rowToAdmin(data);
    app.locals.admins.set(normalized, fresh);
    return fresh;
  } catch (err) {
    console.error("[admins] refreshAdminByEmail fallback do cache:", err.message || err);
    return app?.locals?.admins?.get(normalized) || null;
  }
}

module.exports = {
  ADMINS_CACHE_TTL_MS,
  listAdmins,
  createAdmin,
  removeAdmin,
  reset2fa,
  loadAdminsIntoMemory,
  refreshAdminsIfStale,
  refreshAdminByEmail,
  verifySetupToken,
  clearSetupToken,
};
