const express = require("express");
const { ADMIN_PREFIX, adminOnly, requireAdmin } = require("../../middleware/auth");
const supabase = require("../../config/supabase");
const { syncPaymentNotifications } = require("../../services/paymentNotifications");
const adminRouter = require("./router");
const { asyncHandler } = require("../../utils/asyncHandler");
const { version: PANEL_VERSION } = require("../../package.json");

const router = express.Router();

router.use(adminOnly, requireAdmin, asyncHandler(async (req, res, next) => {
  res.locals.adminModulePrefix = ADMIN_PREFIX;
  res.locals.adminPaths = {
    home: `${ADMIN_PREFIX}/pulpit`,
    module: (modulePath) => `${ADMIN_PREFIX}${modulePath}`,
  };
  res.locals.panelVersion = PANEL_VERSION;
  res.locals.panelEnv = process.env.NODE_ENV === "production" ? "PROD" : "DEV";
  res.locals.supportEmail = process.env.SUPPORT_EMAIL || process.env.ORG_EMAIL || "sekretariat@ceea.org.pl";
  try {
    await syncPaymentNotifications(supabase);
  } catch (error) {
    console.error("[admin/payment-notifications]", error.message || error);
  }
  try {
    const { count, error } = await supabase
      .from("notifications")
      .select("id", { count: "exact", head: true })
      .neq("type", "calendar")
      .is("read_at", null);
    if (error) throw error;
    res.locals.unreadNotifications = count || 0;
  } catch (error) {
    console.error("[admin/notifications-badge]", error.message || error);
    res.locals.unreadNotifications = 0;
  }
  next();
}));

router.use(adminRouter);

module.exports = router;
