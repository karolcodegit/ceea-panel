const supabase = require("../../../config/supabase");
const { notificationHref } = require("../../../services/notificationLinks");
const { syncPaymentNotifications } = require("../../../services/paymentNotifications");

module.exports = function registerNotificationRoutes(router, { renderStage }) {
  const view = (name) => `features/notifications/views/${name}`;
  const url = (res, modulePath) => `${res.locals.adminModulePrefix ?? ""}${modulePath}`;
  const base = (res) => url(res, "/powiadomienia");
  const withHref = (rows, prefix) =>
    (rows || []).map((notification) => ({
      ...notification,
      href: notificationHref(notification, prefix),
    }));

  router.get("/powiadomienia", async (req, res) => {
    try {
      try {
        await syncPaymentNotifications(supabase);
      } catch (syncError) {
        console.error("[admin/powiadomienia/sync]", syncError);
      }
      const { data, error } = await supabase
        .from("notifications")
        .select("id, type, title, body, link, read_at, created_at")
        .neq("type", "calendar")
        .order("created_at", { ascending: false })
        .limit(200);
      if (error) throw error;
      const prefix = res.locals.adminModulePrefix ?? "";
      renderStage(req, res, {
        active: "powiadomienia",
        pageTitle: "Powiadomienia",
        stagePartial: view("stage"),
        extras: { notifications: withHref(data, prefix), query: req.query, modulePrefix: prefix },
      });
    } catch (error) {
      console.error("[admin/powiadomienia]", error);
      res.status(500).render("error", { message: "Błąd pobierania powiadomień" });
    }
  });

  router.get("/api/notifications", async (req, res) => {
    try {
      try {
        await syncPaymentNotifications(supabase);
      } catch (syncError) {
        console.error("[admin/api/notifications/sync]", syncError);
      }
      const { data, error } = await supabase
        .from("notifications")
        .select("id, type, title, body, link, read_at, created_at")
        .neq("type", "calendar")
        .order("created_at", { ascending: false })
        .limit(30);
      if (error) throw error;
      res.json({ notifications: withHref(data, res.locals.adminModulePrefix ?? "") });
    } catch (error) {
      res.status(500).json({ notifications: [], error: error.message });
    }
  });

  router.post("/api/notifications/:id/read", async (req, res) => {
    try {
      await supabase.from("notifications").update({ read_at: new Date().toISOString() }).eq("id", req.params.id).is("read_at", null);
      res.json({ ok: true });
    } catch (error) {
      res.status(500).json({ ok: false, error: error.message });
    }
  });

  router.post("/api/notifications/read", async (req, res) => {
    try {
      await supabase.from("notifications").update({ read_at: new Date().toISOString() }).neq("type", "calendar").is("read_at", null);
      res.json({ ok: true });
    } catch (error) {
      res.status(500).json({ ok: false, error: error.message });
    }
  });
};
