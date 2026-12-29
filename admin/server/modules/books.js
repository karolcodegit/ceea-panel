const supabase = require("../../../config/supabase");
const books = require("../../../services/books");
const { asyncHandler } = require("../../../utils/asyncHandler");

module.exports = function registerBookRoutes(router, { renderStage }) {
  const view = (name) => `features/books/views/${name}`;
  const url = (res, modulePath) => `${res.locals.adminModulePrefix ?? ""}${modulePath}`;
  const base = (res) => url(res, "/ksiazki");
  const redirect = (res, type, message) => res.redirect(`${base(res)}?${type}=${encodeURIComponent(message)}`);

  router.get("/ksiazki", async (req, res) => {
    try {
      const items = await books.listBooks(supabase, req.query);
      renderStage(req, res, {
        active: "ksiazki",
        pageTitle: "Książki",
        stagePartial: view("stage"),
        extras: { products: items, query: req.query, cloudName: process.env.CLOUDINARY_CLOUD_NAME, uploadPreset: process.env.CLOUDINARY_UPLOAD_PRESET, modulePrefix: res.locals.adminModulePrefix ?? "" },
      });
    } catch (error) {
      console.error("[admin/ksiazki]", error);
      res.status(500).render("error", { message: "Błąd pobierania książek" });
    }
  });

  router.get("/ksiazki/export.csv", asyncHandler(async (req, res) => {
    const items = await books.listBooks(supabase, req.query);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", "attachment; filename=ksiazki.csv");
    res.send(books.toCsv(books.toExportRows(items)));
  }));

  router.get("/ksiazki/export.json", asyncHandler(async (req, res) => {
    const items = await books.listBooks(supabase, req.query);
    res.json({ rows: books.toExportRows(items) });
  }));

  router.post("/ksiazki", async (req, res) => {
    try {
      const result = await books.saveBook(supabase, req.body);
      return redirect(res, "success", result.created ? "Dodano książkę" : "Zapisano zmiany");
    } catch (error) {
      return redirect(res, "error", error.message);
    }
  });

  router.post("/ksiazki/:id/usun", async (req, res) => {
    try {
      await books.deleteBook(supabase, req.params.id);
      return redirect(res, "success", "Usunięto książkę");
    } catch (error) {
      return redirect(res, "error", error.message);
    }
  });
};
