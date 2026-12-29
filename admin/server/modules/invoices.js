const supabase = require("../../../config/supabase");
const invoices = require("../services/invoices");
const payments = require("../services/payments");
const { asyncHandler } = require("../../../utils/asyncHandler");
const { recordAuditEvent } = require("../../../services/auditLog");

module.exports = function registerInvoiceRoutes(router, { renderStage }) {
  const view = (name) => `features/invoices/views/${name}`;
  const url = (res, modulePath) => `${res.locals.adminModulePrefix ?? ""}${modulePath}`;
  const base = (res) => url(res, "/faktury");
  const redirect = (res, type, message) => res.redirect(`${base(res)}?${type}=${encodeURIComponent(message)}`);

  router.get("/faktury", async (req, res) => {
    try {
      const data = await invoices.listInvoices(supabase, req.query);
      renderStage(req, res, {
        active: "faktury",
        pageTitle: "Faktury",
        stagePartial: view("stage"),
        extras: { ...data, query: req.query, modulePrefix: res.locals.adminModulePrefix ?? "" },
      });
    } catch (error) {
      console.error("[admin/faktury]", error);
      res.status(500).render("error", { message: "Błąd pobierania faktur" });
    }
  });

  router.get("/faktury/do-wystawienia", async (req, res) => {
    try {
      const data = await invoices.listPendingInvoices(supabase, {
        q: req.query.q || "",
        courseId: req.query.courseId || "",
      });
      renderStage(req, res, {
        active: "faktury",
        pageTitle: "Faktury do wystawienia",
        stagePartial: view("pending"),
        extras: { ...data, query: req.query, modulePrefix: res.locals.adminModulePrefix ?? "" },
      });
    } catch (error) {
      console.error("[admin/faktury/do-wystawienia]", error);
      redirect(res, "error", error.message);
    }
  });

  router.get("/faktury/export.csv", asyncHandler(async (req, res) => {
    const data = await invoices.listInvoices(supabase, req.query);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", "attachment; filename=faktury.csv");
    res.send(invoices.toCsv(invoices.toExportRows(data.items)));
  }));

  router.get("/faktury/export.json", asyncHandler(async (req, res) => {
    const data = await invoices.listInvoices(supabase, req.query);
    res.json({ rows: invoices.toExportRows(data.items) });
  }));

  router.post("/faktury/:id/faktura", async (req, res) => {
    const pendingBase = () => url(res, "/faktury/do-wystawienia");
    const flash = (target, type, message) => res.redirect(`${target}?${type}=${encodeURIComponent(message)}`);
    try {
      const invoice = await payments.createCourseInvoice(supabase, req.params.id, req.body);
      await recordAuditEvent({
        supabase,
        req,
        actorEmail: res.locals.adminUser?.email,
        action: "invoice.course.create",
        targetType: "invoice",
        targetId: String(invoice.id || invoice.invoice_number || req.params.id),
        metadata: { paymentId: String(req.params.id), invoiceNumber: invoice.invoice_number },
      });
      if (req.body.back === "pending") {
        return flash(pendingBase(), "success", `Faktura ${invoice.invoice_number} wygenerowana`);
      }
      return redirect(res, "success", `Faktura ${invoice.invoice_number} wygenerowana`);
    } catch (error) {
      if (req.body.back === "pending") {
        return flash(pendingBase(), "error", error.message);
      }
      return redirect(res, "error", error.message);
    }
  });
};
