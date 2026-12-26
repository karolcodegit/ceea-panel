const path = require("path");
const express = require("express");
const { ADMIN_PREFIX, requireAdmin } = require("../../middleware/auth");
const adminModules = require("../../config/admin-modules");
const dashboardService = require("./services/dashboard");
const viewHelpers = require("./view-helpers");
const paymentsPilot = require("../features/payments/data/pilot-queue");
const participantsPilot = require("../features/participants/data/pilot-participants");

const router = express.Router();
const ROOT = path.join(__dirname, "..");
const defaultPaths = {
  home: `${ADMIN_PREFIX}/pulpit`,
  module: (modulePath) => `${ADMIN_PREFIX}${modulePath}`,
};
const convertedModules = new Set(["kursy", "platnosci", "kalendarz", "maile", "media", "sponsorzy", "pracownicy", "faq", "pomoc", "administratorzy", "ustawienia", "profil", "powiadomienia", "ksiazki", "faktury"]);

router.use("/assets", express.static(ROOT));
router.use(requireAdmin);

router.use((req, res, next) => {
  res.locals.adminPrefix = ADMIN_PREFIX;
  res.locals.adminModules = adminModules;
  res.locals.v2Helpers = viewHelpers;
  next();
});

function currentPaths(res) {
  return res.locals.v2Paths || defaultPaths;
}

function navigationGroups(adminUser, paths) {
  const overview = [{ id: "home", label: "Pulpit", href: paths.home, icon: "home" }];
  if (adminUser?.isSuper) {
    overview.push({
      id: "dashboard",
      label: "Pulpit ownerski",
      href: `${ADMIN_PREFIX}/pulpit-legacy`,
      icon: "dashboard",
    });
  }
  return [
    { label: "Przegląd", items: overview },
    {
      label: "Moduły",
      items: adminModules
        .filter((module) => !module.hidden && module.key !== "dashboard2")
        .map((module) => ({
          id: module.key,
          label: module.name,
          href: convertedModules.has(module.key) ? paths.module(module.path) : "#",
          icon: module.icon,
          comingSoon: !convertedModules.has(module.key),
        })),
    },
  ];
}

function commands(paths) {
  return [
    { id: "go-home", type: "Przejdź", label: "Pulpit — sprawy do załatwienia", href: paths.home },
    ...adminModules
      .filter((module) => convertedModules.has(module.key))
      .map((module) => ({
        id: `go-${module.key}`,
        type: "Moduł",
        label: module.name,
        href: paths.module(module.path),
      })),
    { id: "go-settings", type: "Konto", label: "Ustawienia panelu", href: paths.module("/ustawienia") },
    { id: "go-profile", type: "Konto", label: "Mój profil", href: paths.module("/profil") },
  ];
}

function renderStage(req, res, opts) {
  const paths = currentPaths(res);
  const { version: panelVersion } = require("../../package.json");
  const extras = opts.extras || {};
  const commandCenterMode =
    typeof extras.commandCenterMode === "boolean" ? extras.commandCenterMode : true;
  res.render(path.join(ROOT, "shell/layouts/root"), {
    active: opts.active,
    pageTitle: opts.pageTitle,
    stagePartial: path.join(ROOT, opts.stagePartial),
    adminPrefix: ADMIN_PREFIX,
    adminUser: res.locals.adminUser,
    v2HomePath: paths.home,
    navGroups: navigationGroups(res.locals.adminUser, paths),
    commandItems: commands(paths),
    dashboard: null,
    unreadNotifications: res.locals.unreadNotifications || 0,
    h: viewHelpers,
    cloudName: process.env.CLOUDINARY_CLOUD_NAME,
    uploadPreset: process.env.CLOUDINARY_UPLOAD_PRESET,
    panelVersion: res.locals.panelVersion || panelVersion,
    panelEnv: res.locals.panelEnv || (process.env.NODE_ENV === "production" ? "PROD" : "DEV"),
    supportEmail: res.locals.supportEmail || process.env.SUPPORT_EMAIL || "karol.znojkiewicz@outlook.com",
    ...extras,
    commandCenterMode,
  });
}

async function renderDashboard(req, res) {
  const [dashboard, ga4] = await Promise.all([
    dashboardService.getDashboard({
      supabase: req.app.locals.supabase || require("../../config/supabase"),
      now: new Date(),
      adminPrefix: res.locals.v2ModulePrefix ?? ADMIN_PREFIX,
    }),
    require("../../services/ga4").getDashboardStats().catch(() => ({ configured: false })),
  ]);
  const isClassic = req.query.view === "classic" || req.query.preview === "classic";
  renderStage(req, res, {
    active: "home",
    pageTitle: "Pulpit",
    stagePartial: isClassic
      ? "features/home/views/stage"
      : "features/home/views/command-center",
    extras: { dashboard, ga4, commandCenterMode: !isClassic },
  });
}

router.get("/pulpit", renderDashboard);
require("./modules/courses")(router, { renderStage });
require("./modules/payments")(router, { renderStage });
require("./modules/calendar")(router, { renderStage });
require("./modules/mail")(router, { renderStage });
require("./modules/media")(router, { renderStage });
require("./modules/sponsors")(router, { renderStage });
require("./modules/employees")(router, { renderStage });
require("./modules/faq")(router, { renderStage });
require("./modules/help")(router, { renderStage });
require("./modules/admins")(router, { renderStage });
require("./modules/settings")(router, { renderStage });
require("./modules/notifications")(router, { renderStage });
require("./modules/books")(router, { renderStage });
require("./modules/invoices")(router, { renderStage });

router.get("/inbox", (req, res) => res.redirect(`${ADMIN_PREFIX}/powiadomienia`));
router.get("/payments", (req, res) => res.redirect(`${ADMIN_PREFIX}/platnosci`));
router.get("/participants", (req, res) => res.redirect(`${ADMIN_PREFIX}/kursy`));

router.get("/payments/:id", (req, res) => {
  const queue = paymentsPilot.listQueue();
  renderStage(req, res, {
    active: "payments",
    pageTitle: "Payments queue",
    stagePartial: "features/payments/views/stage",
    extras: { paymentsQueue: queue, selectedPayment: paymentsPilot.getPayment(req.params.id) },
  });
});

router.get("/participants/:id", (req, res) => {
  const participant = participantsPilot.getParticipant(req.params.id);
  renderStage(req, res, {
    active: "participants",
    pageTitle: participant.name,
    stagePartial: "features/participants/views/stage",
    extras: { participant },
  });
});

router.get("/queue", (req, res) => res.redirect(`${ADMIN_PREFIX}/platnosci`));
router.get("/entity/demo", (req, res) => res.redirect(`${ADMIN_PREFIX}/kursy`));
router.get("/entity/:id", (req, res) => res.redirect(`${ADMIN_PREFIX}/kursy`));

router.renderStage = renderStage;
module.exports = router;
