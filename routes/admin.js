const express = require("express");
const router = express.Router();
const { ADMIN_PREFIX, adminOnly, requireAdmin, getActiveAdmin } = require("../middleware/auth");
const adminModules = require("../config/admin-modules");
const adminSessions = require("../services/adminSessions");
const adminsService = require("../services/admins");
const { recordAuditEvent } = require("../services/auditLog");
const adminRootRouter = require("../admin/server/root-router");
const adminRouter = require("../admin/server/router");
const agentRouter = require("./agent");
const { asyncHandler } = require("../utils/asyncHandler");
const { version: PANEL_VERSION } = require("../package.json");

router.use(asyncHandler(async (req, res, next) => {
  res.locals.adminPrefix = ADMIN_PREFIX;
  res.locals.adminModules = adminModules;
  res.locals.panelVersion = PANEL_VERSION;
  res.locals.panelEnv = process.env.NODE_ENV === "production" ? "PROD" : "DEV";
  res.locals.supportEmail = process.env.SUPPORT_EMAIL || process.env.ORG_EMAIL || "sekretariat@ceea.org.pl";

  const token = req.cookies?.adminToken;
  const session = token && (await adminSessions.getSession(token));
  if (session) {
    await adminsService.refreshAdminsIfStale(req.app);
    res.locals.adminUser = getActiveAdmin(req.app, session.email);
  } else {
    res.locals.adminUser = null;
  }

  next();
}));

router.use((err, req, res, next) => {
  console.error("admin middleware:", err.message);
  next();
});

router.get("/", adminOnly, asyncHandler(async (req, res) => {
  const token = req.cookies?.adminToken;
  const session = token && (await adminSessions.getSession(token));
  const logged = !!(session && getActiveAdmin(req.app, session.email));
  if (!logged) {
    if (session) {
      await adminSessions.deleteSession(token).catch(() => {});
      res.clearCookie("adminToken", { path: "/" });
    }
    return res.render("admin-login", {
      error: null,
      year: new Date().getFullYear(),
      adminPrefix: ADMIN_PREFIX,
    });
  }
  return res.redirect(`${ADMIN_PREFIX}/pulpit`);
}));

// GET never mutates session state; logout happens over POST only.
router.get("/wyloguj", adminOnly, (req, res) => {
  res.redirect(ADMIN_PREFIX + "/");
});

router.post("/wyloguj", adminOnly, asyncHandler(async (req, res) => {
  const token =
    req.headers.authorization?.replace("Bearer ", "") ||
    req.cookies?.adminToken;
  const existing = token ? await adminSessions.getSession(token).catch(() => null) : null;
  await adminSessions.deleteSession(token);
  if (existing?.email) {
    await recordAuditEvent({
      req,
      actorEmail: existing.email,
      action: "admin.logout",
      targetType: "admin_user",
      targetId: existing.email,
    });
  }
  res.clearCookie("adminToken");
  res.redirect(ADMIN_PREFIX + "/");
}));

// Czat "Edzio" na ceea.org.pl jest dla odwiedzających bez logowania. Tylko te trzy ścieżki;
// limity zapytań, budżet AI i weryfikacja e-maila są w routes/agent.js.
const VISITOR_CHAT_PATHS = new Set(["/chat", "/escalate", "/transfer-file"]);
router.use("/agent", (req, res, next) => {
  if (req.method === "POST" && VISITOR_CHAT_PATHS.has(req.path)) return agentRouter(req, res, next);
  next();
});

router.use(adminRootRouter);
router.use(require("./serwis").router);
// Reszta /agent (m.in. /mail-inbound z własnym sekretem) zostaje za requireAdmin.
router.use("/agent", adminOnly, requireAdmin, agentRouter);
router.use(adminRouter.notFoundHandler);

module.exports = router;
