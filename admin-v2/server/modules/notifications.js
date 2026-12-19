const supabase = require("../../../config/supabase");

module.exports = function registerNotificationRoutes(router, { renderStage }) {
  const view = (name) => `features/notifications/views/${name}`;
  const url = (res, modulePath) => `${res.locals.v2ModulePrefix ?? ""}${modulePath}`;
  const base = (res) => url(res, "/powiadomienia");

  router.get("/powiadomienia", async (req, res) => {
    try {
      const { data, error } = await supabase
        .from("notifications")
        .select("id, type, title, body, link, read_at, created_at")
        .order("created_at", { ascending: false })
        .limit(200);
      if (error) throw error;
      renderStage(req, res, {
        active: "powiadomienia",
        pageTitle: "Powiadomienia",
        stagePartial: view("stage"),
        extras: { notifications: data || [], query: req.query, modulePrefix: res.locals.v2ModulePrefix ?? "" },
      });
    } catch (error) {
      console.error("[v2/powiadomienia]", error);
      res.status(500).render("error", { message: "Błąd pobierania powiadomień" });
    }
  });

  router.get("/api/notifications", async (req, res) => {
    try {
      const { data, error } = await supabase
        .from("notifications")
        .select("id, type, title, body, link, read_at, created_at")
        .order("created_at", { ascending: false })
        .limit(30);
      if (error) throw error;
      res.json({ notifications: data || [] });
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
      await supabase.from("notifications").update({ read_at: new Date().toISOString() }).is("read_at", null);
      res.json({ ok: true });
    } catch (error) {
      res.status(500).json({ ok: false, error: error.message });
    }
  });
};
