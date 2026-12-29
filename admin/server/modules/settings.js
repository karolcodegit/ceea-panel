const supabase = require("../../../config/supabase");
const { superOnly } = require("../../../middleware/auth");
const settings = require("../../../services/settings");
const { sanitizeHttpUrl } = require("../../../utils/safeUrl");
const { recordAuditEvent } = require("../../../services/auditLog");

module.exports = function registerSettingsRoutes(router, { renderStage }) {
  const view = (name) => `features/settings/views/${name}`;
  const url = (res, modulePath) => `${res.locals.adminModulePrefix ?? ""}${modulePath}`;
  const base = (res) => url(res, "/ustawienia");
  const redirect = (res, type, message) => res.redirect(`${base(res)}?${type}=${encodeURIComponent(message)}`);

  router.get("/ustawienia", async (req, res) => {
    try {
      const [company, keys] = await Promise.all([
        settings.getCompany(supabase),
        res.locals.adminUser?.isSuper ? settings.listKeys(supabase) : Promise.resolve([]),
      ]);
      renderStage(req, res, {
        active: "ustawienia",
        pageTitle: "Ustawienia",
        stagePartial: view("stage"),
        extras: {
          company,
          keys,
          isSuperUser: !!res.locals.adminUser?.isSuper,
          query: req.query,
          modulePrefix: res.locals.adminModulePrefix ?? "",
        },
      });
    } catch (error) {
      console.error("[admin/ustawienia]", error);
      res.status(500).render("error", { message: "Błąd pobierania ustawień" });
    }
  });

  router.post("/ustawienia/firma", superOnly, async (req, res) => {
    try {
      await settings.saveCompany(supabase, req.body);
      await recordAuditEvent({
        supabase,
        req,
        actorEmail: res.locals.adminUser?.email,
        action: "settings.company.update",
        targetType: "company_settings",
        targetId: "default",
      });
      return redirect(res, "success", "Zapisano dane firmy");
    } catch (error) {
      return redirect(res, "error", error.message);
    }
  });

  router.post("/ustawienia/klucze", superOnly, async (req, res) => {
    try {
      await settings.addKey(supabase, req.body, res.locals.adminUser?.email);
      await recordAuditEvent({
        supabase,
        req,
        actorEmail: res.locals.adminUser?.email,
        action: "settings.api_key.create",
        targetType: "api_key",
        targetId: String(req.body?.name || "").trim().slice(0, 80) || null,
      });
      return redirect(res, "success", "Dodano klucz");
    } catch (error) {
      return redirect(res, "error", error.message);
    }
  });

  router.post("/ustawienia/klucze/:id/usun", superOnly, async (req, res) => {
    try {
      const name = await settings.deleteKey(supabase, req.params.id);
      await recordAuditEvent({
        supabase,
        req,
        actorEmail: res.locals.adminUser?.email,
        action: "settings.api_key.delete",
        targetType: "api_key",
        targetId: String(req.params.id),
        metadata: { keyName: name },
      });
      return redirect(res, "success", `Usunięto klucz ${name}`);
    } catch (error) {
      return redirect(res, "error", error.message);
    }
  });

  router.post("/ustawienia/klucze/:id/wartosc", superOnly, async (req, res) => {
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, private");
    res.setHeader("Pragma", "no-cache");
    try {
      const value = await settings.getKeyValue(supabase, req.params.id);
      await recordAuditEvent({
        supabase,
        req,
        actorEmail: res.locals.adminUser?.email,
        action: "settings.api_key.reveal",
        targetType: "api_key",
        targetId: String(req.params.id),
      });
      res.json({ ok: true, value });
    } catch (error) {
      console.error("[admin/ustawienia/klucze/wartosc]", error);
      res.status(500).json({ ok: false, error: "Nie udało się odsłonić klucza." });
    }
  });

  router.get("/ustawienia/eksport", superOnly, async (req, res) => {
    try {
      const backup = await settings.getBackup(supabase);
      await recordAuditEvent({
        supabase,
        req,
        actorEmail: res.locals.adminUser?.email,
        action: "settings.backup.export",
        targetType: "backup",
        targetId: "json",
      });
      const stamp = new Date().toISOString().slice(0, 10);
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.setHeader("Content-Disposition", `attachment; filename="ceea-backup-${stamp}.json"`);
      res.send(JSON.stringify(backup, null, 2));
    } catch (error) {
      redirect(res, "error", error.message);
    }
  });

  router.get("/profil", async (req, res) => {
    try {
      const email = res.locals.adminUser?.email;
      if (!email) return res.redirect(url(res, "/pulpit"));
      const { data: profile } = await supabase
        .from("admin_users")
        .select("email, name, is_super, qr_setup, backup_codes, created_at, last_login, avatar_url, bio, phone, position")
        .eq("email", email)
        .single();
      renderStage(req, res, {
        active: "profil",
        pageTitle: "Profil",
        stagePartial: view("profile"),
        extras: { profile, cloudName: process.env.CLOUDINARY_CLOUD_NAME, uploadPreset: process.env.CLOUDINARY_UPLOAD_PRESET, query: req.query, modulePrefix: res.locals.adminModulePrefix ?? "" },
      });
    } catch (error) {
      console.error("[admin/profil]", error);
      res.redirect(url(res, "/pulpit"));
    }
  });

  router.post("/profil", async (req, res) => {
    const profil = (res) => url(res, "/profil");
    const redirectProfil = (res, type, message) =>
      res.redirect(`${profil(res)}?${type}=${encodeURIComponent(message)}`);
    try {
      const email = res.locals.adminUser?.email;
      if (!email) return res.redirect(url(res, "/pulpit"));
      const clean = (value, max = 500) => (value || "").toString().trim().slice(0, max);
      const rawAvatar = clean(req.body.avatar_url, 500);
      const safeAvatar = rawAvatar ? sanitizeHttpUrl(rawAvatar) : "";
      if (rawAvatar && !safeAvatar) {
        return redirectProfil(res, "error", "Nieprawidłowy URL avatara (dozwolone wyłącznie http/https).");
      }
      const updates = {
        name: clean(req.body.name, 100),
        phone: clean(req.body.phone, 30),
        position: clean(req.body.position, 100),
        bio: clean(req.body.bio, 2000),
        avatar_url: safeAvatar,
        updated_at: new Date().toISOString(),
      };
      if (!updates.name) delete updates.name;
      await supabase.from("admin_users").update(updates).eq("email", email);
      const admin = req.app.locals.admins.get(email);
      if (admin) {
        if (updates.name) admin.name = updates.name;
        admin.avatar_url = updates.avatar_url;
        admin.position = updates.position;
      }
      await recordAuditEvent({
        supabase,
        req,
        actorEmail: email,
        action: "admin.profile.update",
        targetType: "admin_user",
        targetId: email,
      });
      return redirectProfil(res, "success", "Zapisano zmiany");
    } catch (error) {
      return redirectProfil(res, "error", error.message);
    }
  });
};
