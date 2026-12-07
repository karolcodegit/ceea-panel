const ADMIN_PREFIX = "/ceea-poznan-admin";

const adminSessions = require("../services/adminSessions");

// Flaga: czy żądanie dotyczy panelu admina.
// Dodatkowo: X-Robots-Tag na UI admina (V1 + V2), żeby crawlerzy
// nie trzymali tych URL jako „crawled – currently not indexed”.
const setAdminPathFlag = (req, res, next) => {
  req.isAdminPath = req.originalUrl.startsWith(ADMIN_PREFIX);
  const p = req.path || "";
  const isAdminV2 = p === "/v2" || p.startsWith("/v2/");
  if (req.isAdminPath || isAdminV2) {
    res.setHeader("X-Robots-Tag", "noindex, nofollow");
  }
  next();
};

// Uwierzytelnienie zwykłego użytkownika (panel kursanta) – bez zmian
const requireAuth = (req, res, next) => {
  if (req.session.user) return next();
  res.redirect("/");
};

// Wymaga zalogowanego admina; ustawia res.locals.adminUser.
// Sesja admina żyje w tabeli admin_sessions (hash tokenu) — przetrwa restart.
const requireAdmin = async (req, res, next) => {
  const token =
    req.headers.authorization?.replace("Bearer ", "") ||
    req.cookies?.adminToken;

  const session = await adminSessions.getSession(token);

  if (session) {
    res.locals.adminUser = req.app.locals.admins.get(session.email) || {
      email: session.email,
    };
    req.admin = res.locals.adminUser;
    return next();
  }

  res.redirect(ADMIN_PREFIX + "/");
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
  return s ? { token, ...s } : null;
}

module.exports = {
  ADMIN_PREFIX,
  setAdminPathFlag,
  requireAuth,
  requireAdmin,
  adminOnly,
  userOnly,
  superOnly,
  destroySession,
  currentSession,
};
