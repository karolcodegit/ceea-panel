const supabase = require("../../../config/supabase");
const employees = require("../../../services/employees");

module.exports = function registerEmployeeRoutes(router, { renderStage }) {
  const view = (name) => `features/employees/views/${name}`;
  const url = (res, modulePath) => `${res.locals.adminModulePrefix ?? ""}${modulePath}`;
  const base = (res) => url(res, "/pracownicy");
  const redirect = (res, type, message) => res.redirect(`${base(res)}?${type}=${encodeURIComponent(message)}`);

  router.get("/pracownicy", async (req, res) => {
    try {
      const items = await employees.listEmployees(supabase, req.query);
      renderStage(req, res, {
        active: "pracownicy",
        pageTitle: "Pracownicy",
        stagePartial: view("stage"),
        extras: { employees: items, query: req.query, modulePrefix: res.locals.adminModulePrefix ?? "" },
      });
    } catch (error) {
      console.error("[admin/pracownicy]", error);
      res.status(500).render("error", { message: "Błąd pobierania pracowników" });
    }
  });

  router.post("/pracownicy", async (req, res) => {
    try {
      const result = await employees.saveEmployee(supabase, req.body);
      return redirect(res, "success", result.created ? "Dodano pracownika" : "Zapisano zmiany");
    } catch (error) {
      return redirect(res, "error", error.message);
    }
  });

  router.post("/pracownicy/:id/usun", async (req, res) => {
    try {
      await employees.deleteEmployee(supabase, req.params.id);
      return redirect(res, "success", "Usunięto pracownika");
    } catch (error) {
      return redirect(res, "error", error.message);
    }
  });
};
