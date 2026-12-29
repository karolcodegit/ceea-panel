const ADMIN_PREFIX = "/ceea-poznan-admin";

const adminSessions = require("../services/adminSessions");
const adminsService = require("../services/admins");

// Flaga: czy żądanie dotyczy panelu admina.
// Dodatkowo: X-Robots-Tag na UI i zasobach admina, żeby crawlerzy
// nie trzymali tych URL jako „crawled – currently not indexed”.
const setAdminPathFlag = (req, res, next) => {
  req.isAdminPath = req.originalUrl.startsWith(ADMIN_PREFIX);
  const p = req.path || "";
  const isAdminAsset = p === "/admin-assets" || p.startsWith("/admin-assets/");
  const isLegacyRedirect = p === "/v2" || p.startsWith("/v2/");
  if (req.isAdminPath || isAdminAsset || isLegacyRedirect) {
    res.setHeader("X-Robots-Tag", "noindex, nofollow");
  }
  next();
};

// Uwierzytelnienie zwykłego użytkownika (panel kursanta) – bez zmian
const requireAuth = (req, res, next) => {
  if (req.session.user) return next();
  res.redirect("/");
};

const getActiveAdmin = (app, email) => {
  if (!email || !app?.locals?.admins) return null;
  const normalized = String(email).trim().toLowerCase();
  const admin = app.locals.admins.get(normalized) || app.locals.admins.get(email);
  if (!admin || !admin.qrSetup) return null;
  return admin;
};

const clearStaleSession = async (res, token) => {
  try {
    await adminSessions.deleteSession(token);
  } catch (err) {
    console.error("requireAdmin.deleteSession:", err.message || err);
  }
  if (typeof res.clearCookie === "function") {
    res.clearCookie("adminToken", { path: "/" });
  }
};

// Wymaga zalogowanego admina; ustawia res.locals.adminUser.
// Sesja admina żyje w tabeli admin_sessions (hash tokenu) — przetrwa restart.
const requireAdmin = async (req, res, next) => {
  const token =
    req.headers.authorization?.replace("Bearer ", "") ||
    req.cookies?.adminToken;

  const session = await adminSessions.getSession(token);

  if (session) {
    await adminsService.refreshAdminsIfStale(req.app);
    const admin = getActiveAdmin(req.app, session.email);
    if (admin) {
      res.locals.adminUser = admin;
      req.admin = admin;
      return next();
    }
    await clearStaleSession(res, token);
  }

  return res.redirect(ADMIN_PREFIX + "/");
};

const adminOnly = (req, res, next) => {
  if (!req.isAdminPath) return res.redirect("https://ceea.org.pl/");
  next();
};

const userOnly = (req, res, next) => {
  if (req.isAdminPath) return res.redirect("https://ceea.org.pl/");
  next();
};

// Super-admin gate (API keys / serwis / admin lifecycle / sensitive finance).
const superOnly = (req, res, next) => {
  if (res.locals.adminUser?.isSuper) return next();
  const wantsJson =
    req.xhr ||
    (req.get("accept") || "").includes("application/json") ||
    req.path.startsWith("/api/");
  if (wantsJson) {
    return res.status(403).json({ error: "Wymagane uprawnienia super admina." });
  }
  return res.redirect(
    ADMIN_PREFIX +
      "/?error=" +
      encodeURIComponent("Ta operacja wymaga uprawnień super admina.")
  );
};

// ── Sesje adminów (baza, hash tokenu) ─────────────────────────
async function destroySession(app, token) {
  await adminSessions.deleteSession(token);
}
async function currentSession(req, app) {
  const token = req.cookies?.adminToken;
  const s = token && (await adminSessions.getSession(token));
  if (!s) return null;
  const targetApp = app || req.app;
  await adminsService.refreshAdminsIfStale(targetApp);
  const admin = getActiveAdmin(targetApp, s.email);
  if (!admin) return null;
  return { token, ...s, admin };
}

module.exports = {
  ADMIN_PREFIX,
  setAdminPathFlag,
  requireAuth,
  requireAdmin,
  getActiveAdmin,
  adminOnly,
  userOnly,
  superOnly,
  destroySession,
  currentSession,
};
