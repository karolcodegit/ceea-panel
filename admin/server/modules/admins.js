const { ADMIN_PREFIX, superOnly } = require("../../../middleware/auth");
const adminsService = require("../../../services/admins");
const { sendAdminSetupEmail } = require("../../../services/mailer");
const { absoluteUrl } = require("../../../utils/absoluteUrl");
const { recordAuditEvent } = require("../../../services/auditLog");

function setupLink(email, setupToken) {
  return absoluteUrl(`${ADMIN_PREFIX}/?setup=${setupToken}&email=${encodeURIComponent(email)}`);
}

async function sendSetupLink(email, name, setupToken) {
  const link = setupLink(email, setupToken);
  try {
    await sendAdminSetupEmail(email, { setupLink: link, firstName: name || "" });
    return null;
  } catch (error) {
    console.error("admin/admini/setup-mail:", error.message);
    return link;
  }
}

module.exports = function registerAdminRoutes(router, { renderStage }) {
  const view = (name) => `features/admins/views/${name}`;
  const url = (res, modulePath) => `${res.locals.adminModulePrefix ?? ""}${modulePath}`;
  const base = (res) => url(res, "/admini");
  const redirect = (res, type, message) => res.redirect(`${base(res)}?${type}=${encodeURIComponent(message)}`);

  async function renderAdmins(req, res, extras = {}) {
    const admins = await adminsService.listAdmins();
    renderStage(req, res, {
      active: "administratorzy",
      pageTitle: "Administratorzy",
      stagePartial: view("stage"),
      extras: { admins, currentEmail: res.locals.adminUser?.email || null, query: req.query, modulePrefix: res.locals.adminModulePrefix ?? "", ...extras },
    });
  }

  router.get("/admini", async (req, res) => {
    try {
      await renderAdmins(req, res);
    } catch (error) {
      console.error("[admin/admini]", error);
      res.status(500).render("error", { message: "Błąd pobierania administratorów" });
    }
  });

  router.post("/admini", superOnly, async (req, res) => {
    try {
      const { email, setupToken } = await adminsService.createAdmin(req.body, req.app);
      const fallbackLink = await sendSetupLink(email, req.body.name, setupToken);
      await recordAuditEvent({
        req,
        actorEmail: res.locals.adminUser?.email,
        action: "admin.create",
        targetType: "admin_user",
        targetId: email,
        metadata: { mailSent: !fallbackLink },
      });
      if (fallbackLink) {
        return renderAdmins(req, res, {
          warning: "Konto dodane, ale mail z linkiem nie wyszedł. Przekaż administratorowi poniższy link ręcznie (ważny 24 h) — nie odświeżaj tej strony.",
          setupLinkOnce: fallbackLink,
        });
      }
      return redirect(res, "success", "Dodano. Na adres administratora wysłaliśmy jednorazowy link do konfiguracji 2FA (ważny 24 h).");
    } catch (error) {
      return redirect(res, "error", error.message);
    }
  });

  router.post("/admini/:email/usun", superOnly, async (req, res) => {
    try {
      await adminsService.removeAdmin(req.params.email, res.locals.adminUser?.email, req.app);
      await recordAuditEvent({
        req,
        actorEmail: res.locals.adminUser?.email,
        action: "admin.remove",
        targetType: "admin_user",
        targetId: String(req.params.email || "").trim().toLowerCase(),
      });
      return redirect(res, "success", "Usunięto administratora");
    } catch (error) {
      return redirect(res, "error", error.message);
    }
  });

  router.post("/admini/:email/reset-2fa", superOnly, async (req, res) => {
    try {
      const { setupToken } = await adminsService.reset2fa(req.params.email, req.app);
      const fallbackLink = await sendSetupLink(req.params.email, "", setupToken);
      await recordAuditEvent({
        req,
        actorEmail: res.locals.adminUser?.email,
        action: "admin.reset_2fa",
        targetType: "admin_user",
        targetId: String(req.params.email || "").trim().toLowerCase(),
        metadata: { mailSent: !fallbackLink },
      });
      if (fallbackLink) {
        return renderAdmins(req, res, {
          warning: "2FA zresetowane, ale mail z linkiem nie wyszedł. Przekaż administratorowi poniższy link ręcznie (ważny 24 h) — nie odświeżaj tej strony.",
          setupLinkOnce: fallbackLink,
        });
      }
      return redirect(res, "success", "Zresetowano 2FA — administrator dostał maila z jednorazowym linkiem do nowej konfiguracji (ważny 24 h).");
    } catch (error) {
      return redirect(res, "error", error.message);
    }
  });
};
