const supabase = require("../../../config/supabase");
const sponsors = require("../../../services/sponsors");
const { asyncHandler } = require("../../../utils/asyncHandler");

module.exports = function registerSponsorRoutes(router, { renderStage }) {
  const view = (name) => `features/sponsors/views/${name}`;
  const url = (res, modulePath) => `${res.locals.adminModulePrefix ?? ""}${modulePath}`;
  const base = (res) => url(res, "/sponsorzy");
  const redirect = (res, type, message) => res.redirect(`${base(res)}?${type}=${encodeURIComponent(message)}`);

  router.get("/sponsorzy", async (req, res) => {
    try {
      const items = await sponsors.listSponsors(supabase, req.query);
      renderStage(req, res, {
        active: "sponsorzy",
        pageTitle: "Sponsorzy",
        stagePartial: view("stage"),
        extras: { sponsors: items, query: req.query, modulePrefix: res.locals.adminModulePrefix ?? "" },
      });
    } catch (error) {
      console.error("[admin/sponsorzy]", error);
      res.status(500).render("error", { message: "Błąd pobierania sponsorów" });
    }
  });

  router.get("/sponsorzy/export.csv", asyncHandler(async (req, res) => {
    const items = await sponsors.listSponsors(supabase, req.query);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", "attachment; filename=sponsorzy.csv");
    res.send(sponsors.toCsv(sponsors.toExportRows(items)));
  }));

  router.get("/sponsorzy/export.json", asyncHandler(async (req, res) => {
    const items = await sponsors.listSponsors(supabase, req.query);
    res.json({ rows: sponsors.toExportRows(items) });
  }));

  router.post("/sponsorzy", async (req, res) => {
    try {
      const result = await sponsors.saveSponsor(supabase, req.body);
      return redirect(res, "success", result.created ? "Dodano sponsora" : "Zapisano zmiany");
    } catch (error) {
      return redirect(res, "error", error.message);
    }
  });

  router.post("/sponsorzy/:id/usun", async (req, res) => {
    try {
      await sponsors.deleteSponsor(supabase, req.params.id);
      return redirect(res, "success", "Usunięto sponsora");
    } catch (error) {
      return redirect(res, "error", error.message);
    }
  });
};
