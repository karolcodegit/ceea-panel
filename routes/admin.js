const express = require("express");
const router = express.Router();
const supabase = require("../config/supabase");
const { ADMIN_PREFIX, requireAdmin, adminOnly, superOnly, getActiveAdmin } = require("../middleware/auth");
const adminModules = require("../config/admin-modules");
const adminIcon = require("../config/admin-icons");
const secrets = require("../services/secrets");
const { getFlags, setFlag } = require("../services/flags");
const adminSessions = require("../services/adminSessions");
const { version: PANEL_VERSION } = require("../package.json");

// ── Kontekst wspólny dla całego panelu (moduły montowane NIŻEJ też go dostają,
//    bo przechodzą przez ten middleware przed własnymi route'ami) ──
router.use(async (req, res, next) => {
  res.locals.adminPrefix = ADMIN_PREFIX;
  res.locals.adminModules = adminModules;
  res.locals.adminIcon = adminIcon;

  // Dane dla stopki panelu (partials/footerAdmin.ejs) i strony /kontakt
  res.locals.panelVersion = PANEL_VERSION;
  res.locals.panelEnv = process.env.NODE_ENV === "production" ? "PROD" : "DEV";
  res.locals.supportEmail = process.env.SUPPORT_EMAIL || "karol.znojkiewicz@outlook.com";

  const token = req.cookies?.adminToken;
  const session = token && (await adminSessions.getSession(token));
  if (session) {
    res.locals.adminUser = getActiveAdmin(req.app, session.email);
  } else {
    res.locals.adminUser = null;
  }

  next();
});

// Bez bazy sesji nie zalogujesz się — przy błędzie Supabase nie wywalaj panelu
router.use((err, req, res, next) => {
  console.error("admin middleware:", err.message);
  next();
});

// Nowy pulpit V2; niezalogowany użytkownik zobaczy formularz logowania.
router.get("/", adminOnly, async (req, res) => {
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
});

router.get("/dashboard2", adminOnly, (req, res) => {
  res.redirect(`${ADMIN_PREFIX}/pulpit`);
});

// ===== POPRZEDNI PULPIT (obecnie tylko super admin; gate można rozszerzyć o grupy) =====
router.get("/pulpit-legacy", adminOnly, requireAdmin, superOnly, async (req, res) => {
  const token = req.cookies?.adminToken;
  const logged = !!(token && (await adminSessions.getSession(token)));
  if (!logged) {
    return res.render("admin-login", {
      error: null,
      year: new Date().getFullYear(),
      adminPrefix: ADMIN_PREFIX,
    });
  }

  const executiveDashboard = require("../admin-v2/server/services/executiveDashboard");
  const [exec, ga4] = await Promise.all([
    executiveDashboard.getExecutiveDashboard({
      supabase,
      now: new Date(),
      adminPrefix: ADMIN_PREFIX,
    }),
    require("../services/ga4").getDashboardStats().catch(() => ({ configured: false })),
  ]);

  res.locals.v2Paths = {
    home: `${ADMIN_PREFIX}/pulpit`,
    module: (modulePath) => `${ADMIN_PREFIX}${modulePath}`,
  };
  res.locals.v2ModulePrefix = ADMIN_PREFIX;
  require("../admin-v2/server/router").renderStage(req, res, {
    active: "dashboard",
    pageTitle: "Pulpit ownerski",
    stagePartial: "features/home/views/legacy",
    extras: {
      exec,
      ga4,
      modulePrefix: ADMIN_PREFIX,
      isAdmin: true,
    },
  });
});


// ===== GA4 — statystyki Analytics dla pulpitu (JSON, ładowane async z frontu) =====
router.get("/analytics-ga4", adminOnly, requireAdmin, async (req, res) => {
  try {
    const ga4 = require("../services/ga4");
    res.json((await ga4.getDashboardStats()) || { configured: false });
  } catch (err) {
    console.error("pulpit/ga4:", err.message);
    res.json({ configured: false, error: true });
  }
});

// ===== USTAWIENIA ADMINA =====
const keyTargets = {
  github: process.env.GITHUB_REPO
    ? `https://github.com/${process.env.GITHUB_REPO}/settings/secrets/actions`
    : null,
  northflank:
    process.env.NF_ENV_URL ||
    (process.env.NF_PROJECT && process.env.NF_SERVICE
      ? `https://app.northflank.com/application/${process.env.NF_PROJECT}/${process.env.NF_SERVICE}/environment`
      : null),
  netlify: process.env.NETLIFY_SITE
    ? `https://app.netlify.com/sites/${process.env.NETLIFY_SITE}/configuration/env`
    : null,
  nodejs: "local", // podpowiedź: .env w Northflank
  gatsby: "gatsby", // podpowiedź: zmienne GATSBY_* w Netlify
};

router.get("/ustawienia", adminOnly, requireAdmin, async (req, res) => {
  const status = {
    supabase: false,
    cloudinary: false,
    mailer: false,
  };
  let company = null;
  try {
    const { data: companyRow } = await supabase
      .from("company_settings")
      .select("*")
      .eq("id", 1)
      .maybeSingle();
    company = companyRow;
  } catch (e) {
    console.error("ustawienia/firma:", e.message);
  }

  try {
    const [u, e, m] = await Promise.all([
      supabase.from("users").select("id", { count: "exact", head: true }),
      supabase.from("enrollments").select("id", { count: "exact", head: true }),
      supabase.from("materials").select("id", { count: "exact", head: true }),
    ]);
    if (!u.error && !e.error && !m.error) status.supabase = true;
  } catch (err) {
    console.error("ustawienia/supabase:", err.message);
  }

  status.cloudinary = !!(
    process.env.CLOUDINARY_CLOUD_NAME && process.env.CLOUDINARY_UPLOAD_PRESET
  );
  status.mailer = !!process.env.POLPO_MAIL_TOKEN_READ;

  // UWAGA: bez try/catch błąd w listKeys() (brak tabeli admin_api_keys,
  // zły SECRETS_ENCRYPTION_KEY → decrypt rzuca) = unhandled rejection
  // w async route → Express 4 ubija proces → "upstream connect error".
  let keys = [];
  try {
    keys = res.locals.adminUser?.isSuper ? await listKeys() : [];
  } catch (err) {
    console.error("ustawienia/klucze:", err.message);
  }

  res.render("admin-ustawienia", {
    isAdmin: true,
    active: "ustawienia",
    status,
    company,
    keys,
    isSuperUser: !!res.locals.adminUser?.isSuper,
    query: req.query,
    keyTargets,
  });
});

router.get("/ustawienia/eksport", adminOnly, requireAdmin, superOnly, async (req, res) => {
  try {
    const [{ data: users }, { data: enrollments }, { data: materials }] =
      await Promise.all([
        supabase
          .from("users")
          .select("id, email, name, surname, phone, created_at"),
        supabase.from("enrollments").select("*"),
        supabase.from("materials").select("*"),
      ]);
    const stamp = new Date().toISOString().slice(0, 10);
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="ceea-backup-${stamp}.json"`
    );
    res.send(
      JSON.stringify(
        { exportedAt: new Date().toISOString(), users, enrollments, materials },
        null,
        2
      )
    );
  } catch (err) {
    console.error("ustawienia/eksport:", err);
    res.redirect(ADMIN_PREFIX + "/ustawienia");
  }
});

// ===== PROFIL =====
router.get("/profil", adminOnly, async (req, res) => {
  try {
    const email = res.locals.adminUser?.email;
    if (!email) return res.redirect(ADMIN_PREFIX + "/");
    const { data: profile } = await supabase
      .from("admin_users")
      .select(
        "email, name, is_super, qr_setup, backup_codes, created_at, last_login, avatar_url, bio, phone, position"
      )
      .eq("email", email)
      .single();
    res.render("admin-profil", {
      isAdmin: true,
      active: "profil",
      profile,
      cloudName: process.env.CLOUDINARY_CLOUD_NAME,
      uploadPreset: process.env.CLOUDINARY_UPLOAD_PRESET,
      query: req.query,
    });
  } catch (err) {
    console.error("[GET /profil]", err);
    res.redirect(ADMIN_PREFIX + "/");
  }
});

// Zapis profilu (imię, telefon, stanowisko, opis, zdjęcie)
router.post("/profil", adminOnly, async (req, res) => {
  try {
    const email = res.locals.adminUser?.email;
    if (!email) return res.redirect(ADMIN_PREFIX + "/");
    const clean = (v, max = 500) => (v || "").toString().trim().slice(0, max);
    const updates = {
      name: clean(req.body.name, 100),
      phone: clean(req.body.phone, 30),
      position: clean(req.body.position, 100),
      bio: clean(req.body.bio, 2000),
      avatar_url: clean(req.body.avatar_url, 500),
      updated_at: new Date().toISOString(),
    };
    if (!updates.name) delete updates.name;
    await supabase.from("admin_users").update(updates).eq("email", email);
    const a = req.app.locals.admins.get(email);
    if (a) {
      if (updates.name) a.name = updates.name;
      a.avatar_url = updates.avatar_url;
      a.position = updates.position;
    }
    res.redirect(
      ADMIN_PREFIX + "/profil?success=" + encodeURIComponent("Zapisano zmiany")
    );
  } catch (err) {
    res.redirect(
      ADMIN_PREFIX + "/profil?error=" + encodeURIComponent(err.message)
    );
  }
});

// KLUCZE API — rejestr w Ustawieniach (tylko super admin)

// Lista kluczy (do GET /ustawienia)
async function listKeys() {
  const { data } = await supabase
    .from("admin_api_keys")
    .select(
      "id, service, key_name, alias, targets, value_enc, expires_at, last_used_at, created_at, updated_at"
    )
    .order("service", { ascending: true })
    .order("key_name", { ascending: true });
  return (data || []).map((k) => {
    let masked = "••••••••";
    if (k.value_enc && secrets.isConfigured()) {
      try {
        masked = secrets.mask(secrets.decrypt(k.value_enc));
      } catch (e) {
        masked = "••••••••";
      }
    }
    return { ...k, masked };
  });
}

router.post(
  "/ustawienia/klucze",
  adminOnly,
  requireAdmin,
  superOnly,
  async (req, res) => {
    try {
      if (!secrets.isConfigured())
        throw new Error(
          "Brak SECRETS_ENCRYPTION_KEY w env — klucz nie został zapisany."
        );
      const clean = (v, max = 300) => (v || "").toString().trim().slice(0, max);
      const service = clean(req.body.service, 40);
      const keyName = clean(req.body.key_name, 120)
        .toUpperCase()
        .replace(/\s+/g, "_");
      const value = req.body.value || "";
      if (!service || !keyName || !value)
        throw new Error("Uzupełnij usługę, nazwę i wartość klucza.");

      await supabase.from("admin_api_keys").insert({
        service,
        key_name: keyName,
        value_enc: secrets.encrypt(value),
        expires_at: req.body.expires_at || null,
        created_by: res.locals.adminUser?.email,
        targets: Array.isArray(req.body.targets)
          ? req.body.targets
          : req.body.targets
          ? [req.body.targets]
          : [],
        alias:
          clean(req.body.alias, 120).toUpperCase().replace(/\s+/g, "_") || null,
      });
      res.redirect(
        ADMIN_PREFIX +
          "/ustawienia?success=" +
          encodeURIComponent("Dodano klucz " + keyName)
      );
    } catch (err) {
      res.redirect(
        ADMIN_PREFIX + "/ustawienia?error=" + encodeURIComponent(err.message)
      );
    }
  }
);

router.post(
  "/ustawienia/klucze/:id/usun",
  adminOnly,
  requireAdmin,
  superOnly,
  async (req, res) => {
    try {
      const { data } = await supabase
        .from("admin_api_keys")
        .select("key_name")
        .eq("id", req.params.id)
        .single();
      await supabase.from("admin_api_keys").delete().eq("id", req.params.id);
      res.redirect(
        ADMIN_PREFIX +
          "/ustawienia?success=" +
          encodeURIComponent("Usunięto klucz " + (data?.key_name || ""))
      );
    } catch (err) {
      res.redirect(
        ADMIN_PREFIX + "/ustawienia?error=" + encodeURIComponent(err.message)
      );
    }
  }
);

// Odsłonięcie wartości (AJAX) + odnotowanie użycia
router.get(
  "/ustawienia/klucze/:id/wartosc",
  adminOnly,
  requireAdmin,
  superOnly,
  async (req, res) => {
    try {
      const { data, error } = await supabase
        .from("admin_api_keys")
        .select("*")
        .eq("id", req.params.id)
        .single();
      if (error || !data) throw new Error("Nie znaleziono klucza");
      await supabase
        .from("admin_api_keys")
        .update({ last_used_at: new Date().toISOString() })
        .eq("id", data.id);
      res.json({ ok: true, value: secrets.decrypt(data.value_enc) });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  }
);

// Import wielu kluczy z wklejonego .env (JSON z frontu)
router.post(
  "/ustawienia/klucze/import",
  adminOnly,
  requireAdmin,
  superOnly,
  async (req, res) => {
    try {
      if (!secrets.isConfigured())
        throw new Error("Brak SECRETS_ENCRYPTION_KEY w env.");
      const items = Array.isArray(req.body.items) ? req.body.items : [];
      if (!items.length) throw new Error("Brak danych do importu.");

      const cleanName = (v) =>
        (v || "")
          .toString()
          .trim()
          .toUpperCase()
          .replace(/\s+/g, "_")
          .slice(0, 120);
      const rows = [];
      for (const it of items) {
        const name = cleanName(it.name);
        const value = (it.value || "").toString().trim();
        if (!name || !value || !/^[A-Z][A-Z0-9_]*$/.test(name)) continue;
        rows.push({
          service: "nodejs",
          key_name: name,
          value_enc: secrets.encrypt(value),
          targets: ["nodejs"],
          created_by: res.locals.adminUser?.email,
        });
      }
      if (!rows.length)
        throw new Error("Nie rozpoznano żadnych linii KEY=VALUE.");

      // pomijamy już istniejące nazwy
      const { data: existing } = await supabase
        .from("admin_api_keys")
        .select("key_name");
      const have = new Set((existing || []).map((k) => k.key_name));
      const fresh = rows.filter((r) => !have.has(r.key_name));

      if (fresh.length) await supabase.from("admin_api_keys").insert(fresh);
      res.json({
        ok: true,
        added: fresh.length,
        skipped: rows.length - fresh.length,
      });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  }
);

// Edycja klucza (wartość opcjonalna — pusta = bez zmian)
router.post(
  "/ustawienia/klucze/:id/edytuj",
  adminOnly,
  requireAdmin,
  superOnly,
  async (req, res) => {
    try {
      const clean = (v, max = 300) => (v || "").toString().trim().slice(0, max);
      const updates = {
        service: clean(req.body.service, 40),
        key_name: clean(req.body.key_name, 120)
          .toUpperCase()
          .replace(/\s+/g, "_"),
        alias:
          clean(req.body.alias, 120).toUpperCase().replace(/\s+/g, "_") || null,
        expires_at: req.body.expires_at || null,
        targets: Array.isArray(req.body.targets)
          ? req.body.targets
          : req.body.targets
          ? [req.body.targets]
          : [],
        updated_at: new Date().toISOString(),
      };
      const value = (req.body.value || "").toString();
      if (value) {
        if (!secrets.isConfigured())
          throw new Error("Brak SECRETS_ENCRYPTION_KEY w env.");
        updates.value_enc = secrets.encrypt(value);
      }
      const { error } = await supabase
        .from("admin_api_keys")
        .update(updates)
        .eq("id", req.params.id);
      if (error) throw error;
      res.redirect(
        ADMIN_PREFIX +
          "/ustawienia?success=" +
          encodeURIComponent("Zapisano zmiany klucza " + updates.key_name)
      );
    } catch (err) {
      res.redirect(
        ADMIN_PREFIX + "/ustawienia?error=" + encodeURIComponent(err.message)
      );
    }
  }
);

// ===== WYLOGOWANIE =====
// GET nie zmienia stanu (audyt #10 — ochrona przed wymuszonym wylogowaniem
// przez podsunięty link/obrazek). Właściwe wylogowanie tylko przez POST.
router.get("/wyloguj", adminOnly, (req, res) => {
  res.redirect(ADMIN_PREFIX + "/");
});

router.post("/wyloguj", adminOnly, async (req, res) => {
  const token =
    req.headers.authorization?.replace("Bearer ", "") ||
    req.cookies?.adminToken;
  await adminSessions.deleteSession(token);
  res.clearCookie("adminToken");
  res.redirect(ADMIN_PREFIX + "/");
});

// ═══════════════════════════════════════════════════════════════
// ===== MODUŁY (każdy własny plik w routes/) =====
// ═══════════════════════════════════════════════════════════════
router.use("/", require("./kursy")); // kursy, materiały, uczestnicy
router.use("/", require("./maile")); // moduł mailowy + API
router.use("/", require("./platnosci")); // płatności, faktury PDF, mark-paid
router.use("/", require("./admini")); // administratorzy + 2FA
router.use("/", require("./notifications")); // powiadomienia API
router.use("/", require("./faktury")); // kto potrzebuje faktury (Twój plik)
router.use("/", require("./ksiazki")); // lista ksiązek
router.use("/", require("./sponsorzy")); // wszyscy sponsorzy
router.use("/", require("./faq")); // pytania i odpowiedzi
router.use("/", require("./pracownicy")); // Pracownicy zarządzający organizacją
router.use("/", require("./firma")); // Dane firmy CEEA Poznań
router.use("/", require("./media")); // Galeria z Cloudinary
router.use("/", require("./serwis").router); //Tryb serwisowy
router.use("/", require("./pomoc")); //Pytania i odpowiedzi - pomoc
router.use("/", require("./kontakt")); // Pomoc — kontakt do twórcy panelu
router.use("/zgloszenia", require("./zgloszenia")); // Zgłoszenia eskalowane z czatu AI
router.use('/agent', require('./agent'));



module.exports = router;