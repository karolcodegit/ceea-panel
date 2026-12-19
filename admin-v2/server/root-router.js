const express = require("express");
const { ADMIN_PREFIX } = require("../../middleware/auth");
const v2Router = require("./router");
const { version: PANEL_VERSION } = require("../../package.json");

const router = express.Router();

router.use((req, res, next) => {
  res.locals.v2ModulePrefix = ADMIN_PREFIX;
  res.locals.v2Paths = {
    home: `${ADMIN_PREFIX}/pulpit`,
    module: (modulePath) => `${ADMIN_PREFIX}${modulePath}`,
  };
  res.locals.panelVersion = PANEL_VERSION;
  res.locals.panelEnv = process.env.NODE_ENV === "production" ? "PROD" : "DEV";
  res.locals.supportEmail = process.env.SUPPORT_EMAIL || "karol.znojkiewicz@outlook.com";
  next();
});

// Login screen at ADMIN_PREFIX/ is owned by legacy admin routes — skip v2 for bare "/".
router.use((req, res, next) => {
  if (req.path === "/" || req.path === "") return next();
  return v2Router(req, res, next);
});

module.exports = router;
