const express = require("express");
const router = express.Router();
const { ADMIN_PREFIX, requireAdmin, adminOnly, superOnly } = require("../middleware/auth");
const adminsService = require("../services/admins");
const { sendAdminSetupEmail } = require("../services/mailer");
const { absoluteUrl } = require("../utils/absoluteUrl");

// Jednorazowy link 2FA — wyłącznie z PANEL_URL (nigdy Host / X-Forwarded-*).
function setupLink(email, setupToken) {
  return absoluteUrl(
    `${ADMIN_PREFIX}/?setup=${setupToken}&email=${encodeURIComponent(email)}`
  );
}

// Wysyła link mailem. Przy błędzie zwraca link do jednorazowego pokazu w odpowiedzi
// POST (bez query string / redirect) — nigdy nie wkładamy tokenu w URL przekierowania.
async function sendSetupLink(email, name, setupToken) {
  const link = setupLink(email, setupToken);
  try {
    await sendAdminSetupEmail(email, { setupLink: link, firstName: name || "" });
    return null;
  } catch (mailErr) {
    console.error("admini/setup-mail:", mailErr.message);
    return link;
  }
}

async function renderAdmins(req, res, extras = {}) {
  const admins = await adminsService.listAdmins();
  res.render("admin-admini", {
    isAdmin: true,
    active: "administratorzy",
    pageTitle: "Administratorzy",
    pageIcon: "administratorzy",
    admins,
    currentEmail: res.locals.adminUser?.email || null,
    query: req.query,
    ...extras,
  });
}

// ═══════════════════════════════════════════════════════════════
// ===== ADMINISTRATORZY =====
// ═══════════════════════════════════════════════════════════════

router.get("/admini", adminOnly, requireAdmin, async (req, res) => {
  try {
    await renderAdmins(req, res);
  } catch (err) {
    console.error("[GET /admini]", err);
    res.render("admin-admini", {
      isAdmin: true,
      active: "administratorzy",
      admins: [],
      currentEmail: null,
      query: {},
      error: err.message,
    });
  }
});

// Tworzenie: bez hasła – nowy admin dostaje MAILEM jednorazowy link do konfiguracji 2FA
router.post("/admini", adminOnly, requireAdmin, superOnly, async (req, res) => {
  try {
    const { email, setupToken } = await adminsService.createAdmin(req.body, req.app);
    const fallbackLink = await sendSetupLink(email, req.body.name, setupToken);
    if (fallbackLink) {
      // H2: token tylko w body odpowiedzi (jednorazowy widok), nie w ?error=
      return renderAdmins(req, res, {
        warning:
          "Konto dodane, ale mail z linkiem nie wyszedł. Przekaż administratorowi poniższy link ręcznie (ważny 24 h) — nie odświeżaj tej strony.",
        setupLinkOnce: fallbackLink,
      });
    }
    res.redirect(
      `${ADMIN_PREFIX}/admini?success=${encodeURIComponent(
        "Dodano. Na adres administratora wysłaliśmy jednorazowy link do konfiguracji 2FA (ważny 24 h)."
      )}`
    );
  } catch (err) {
    res.redirect(`${ADMIN_PREFIX}/admini?error=${encodeURIComponent(err.message)}`);
  }
});

router.post("/admini/:email/usun", adminOnly, requireAdmin, superOnly, async (req, res) => {
  try {
    await adminsService.removeAdmin(req.params.email, res.locals.adminUser?.email, req.app);
    res.redirect(`${ADMIN_PREFIX}/admini?success=${encodeURIComponent("Usunięto administratora")}`);
  } catch (err) {
    res.redirect(`${ADMIN_PREFIX}/admini?error=${encodeURIComponent(err.message)}`);
  }
});

router.post("/admini/:email/reset-2fa", adminOnly, requireAdmin, superOnly, async (req, res) => {
  try {
    const { setupToken } = await adminsService.reset2fa(req.params.email, req.app);
    const fallbackLink = await sendSetupLink(req.params.email, "", setupToken);
    if (fallbackLink) {
      return renderAdmins(req, res, {
        warning:
          "2FA zresetowane, ale mail z linkiem nie wyszedł. Przekaż administratorowi poniższy link ręcznie (ważny 24 h) — nie odświeżaj tej strony.",
        setupLinkOnce: fallbackLink,
      });
    }
    res.redirect(
      `${ADMIN_PREFIX}/admini?success=${encodeURIComponent(
        "Zresetowano 2FA — administrator dostał maila z jednorazowym linkiem do nowej konfiguracji (ważny 24 h)."
      )}`
    );
  } catch (err) {
    res.redirect(`${ADMIN_PREFIX}/admini?error=${encodeURIComponent(err.message)}`);
  }
});

module.exports = router;
