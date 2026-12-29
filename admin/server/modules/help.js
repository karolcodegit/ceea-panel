const supabase = require("../../../config/supabase");
const help = require("../../../services/help");

module.exports = function registerHelpRoutes(router, { renderStage }) {
  const view = (name) => `features/help/views/${name}`;
  const url = (res, modulePath) => `${res.locals.adminModulePrefix ?? ""}${modulePath}`;
  const base = (res) => url(res, "/pomoc");
  const redirect = (res, type, message) => res.redirect(`${base(res)}?${type}=${encodeURIComponent(message)}`);

  router.get("/pomoc", async (req, res) => {
    try {
      const data = await help.listHelp(supabase);
      renderStage(req, res, {
        active: "pomoc",
        pageTitle: "FAQ panelu",
        stagePartial: view("stage"),
        extras: { ...data, query: req.query, modulePrefix: res.locals.adminModulePrefix ?? "" },
      });
    } catch (error) {
      console.error("[admin/pomoc]", error);
      res.status(500).render("error", { message: "Błąd pobierania pomocy" });
    }
  });

  router.post("/pomoc/kategorie", async (req, res) => {
    try {
      const result = await help.saveCategory(supabase, req.body);
      return redirect(res, "success", result.created ? "Dodano kategorię" : "Zapisano kategorię");
    } catch (error) {
      return redirect(res, "error", error.message);
    }
  });

  router.post("/pomoc/kategorie/:id", async (req, res) => {
    try {
      await help.saveCategory(supabase, { ...req.body, id: req.params.id });
      return redirect(res, "success", "Zapisano kategorię");
    } catch (error) {
      return redirect(res, "error", error.message);
    }
  });

  router.post("/pomoc/kategorie/:id/usun", async (req, res) => {
    try {
      await help.deleteCategory(supabase, req.params.id);
      return redirect(res, "success", "Usunięto kategorię wraz z pytaniami");
    } catch (error) {
      return redirect(res, "error", error.message);
    }
  });

  router.post("/pomoc/pytania", async (req, res) => {
    try {
      const result = await help.saveQuestion(supabase, req.body);
      return redirect(res, "success", result.created ? "Dodano pytanie" : "Zapisano pytanie");
    } catch (error) {
      return redirect(res, "error", error.message);
    }
  });

  router.post("/pomoc/pytania/:id", async (req, res) => {
    try {
      await help.saveQuestion(supabase, { ...req.body, id: req.params.id });
      return redirect(res, "success", "Zapisano pytanie");
    } catch (error) {
      return redirect(res, "error", error.message);
    }
  });

  router.post("/pomoc/pytania/:id/usun", async (req, res) => {
    try {
      await help.deleteQuestion(supabase, req.params.id);
      return redirect(res, "success", "Usunięto pytanie");
    } catch (error) {
      return redirect(res, "error", error.message);
    }
  });
};
