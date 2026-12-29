const supabase = require("../../../config/supabase");
const faq = require("../../../services/faq");

module.exports = function registerFaqRoutes(router, { renderStage }) {
  const view = (name) => `features/faq/views/${name}`;
  const url = (res, modulePath) => `${res.locals.adminModulePrefix ?? ""}${modulePath}`;
  const base = (res) => url(res, "/faq");
  const redirect = (res, type, message) => res.redirect(`${base(res)}?${type}=${encodeURIComponent(message)}`);

  router.get("/faq", async (req, res) => {
    try {
      const items = await faq.listFaqItems(supabase, req.query);
      renderStage(req, res, {
        active: "faq",
        pageTitle: "FAQ",
        stagePartial: view("stage"),
        extras: { items, query: req.query, modulePrefix: res.locals.adminModulePrefix ?? "" },
      });
    } catch (error) {
      console.error("[admin/faq]", error);
      res.status(500).render("error", { message: "Błąd pobierania FAQ" });
    }
  });

  router.post("/faq", async (req, res) => {
    try {
      const result = await faq.saveFaqItem(supabase, req.body);
      return redirect(res, "success", result.created ? "Dodano pytanie" : "Zapisano zmiany");
    } catch (error) {
      return redirect(res, "error", error.message);
    }
  });

  router.post("/faq/:id/usun", async (req, res) => {
    try {
      await faq.deleteFaqItem(supabase, req.params.id);
      return redirect(res, "success", "Usunięto pytanie");
    } catch (error) {
      return redirect(res, "error", error.message);
    }
  });
};
