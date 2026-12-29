// ═══════════════════════════════════════════════════════════════
const express = require("express");
const router = express.Router();
const { ADMIN_PREFIX, requireAdmin, adminOnly, superOnly } = require("../middleware/auth");
const { getFlags, setFlag } = require("../services/flags");
const { recordAuditEvent } = require("../services/auditLog");

router.post("/ustawienia/serwis", adminOnly, requireAdmin, superOnly, async (req, res) => {
  try {
    const clean = (v, max = 300) => (v || "").toString().trim().slice(0, max);
    const by = res.locals.adminUser?.email;
    const siteEnabled = req.body.site_enabled === "1";
    const panelEnabled = req.body.panel_enabled === "1";
    await setFlag("maintenance_site",   siteEnabled,   clean(req.body.site_message),   by);
    await setFlag("maintenance_panel",  panelEnabled,  clean(req.body.panel_message),  by);
    await recordAuditEvent({
      req,
      actorEmail: by,
      action: "settings.service_flags.update",
      targetType: "site_flags",
      targetId: "maintenance",
      metadata: { maintenanceSite: siteEnabled, maintenancePanel: panelEnabled },
    });
    const on = siteEnabled || panelEnabled;
    res.redirect(ADMIN_PREFIX + "/ustawienia?success=" + encodeURIComponent(on ? "Tryb serwisowy włączony" : "Tryb serwisowy wyłączony — wszystko działa normalnie"));
  } catch (err) {
    res.redirect(ADMIN_PREFIX + "/ustawienia?error=" + encodeURIComponent(err.message));
  }
});

// Publiczny endpoint flag dla strony Gatsby (GET /api/flags — bez logowania)
async function flagsEndpoint(req, res) {
  try {
    const flags = await getFlags();
    res.json({
      maintenance: !!flags.maintenance_site?.enabled,
      message: flags.maintenance_site?.message || "",
    });
  } catch (e) {
    res.json({ maintenance: false, message: "" });
  }
}

module.exports = { router, flagsEndpoint };