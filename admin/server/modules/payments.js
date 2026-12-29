const supabase = require("../../../config/supabase");
const payments = require("../services/payments");
const { superOnly } = require("../../../middleware/auth");
const { asyncHandler } = require("../../../utils/asyncHandler");
const { recordAuditEvent } = require("../../../services/auditLog");
const transferConfirmations = require("../../../services/agent/transferConfirmations");

module.exports = function registerPaymentRoutes(router, { renderStage }) {
  const view = (name) => `features/payments/views/${name}`;
  const url = (res, modulePath) => `${res.locals.adminModulePrefix ?? ""}${modulePath}`;
  const base = (res) => url(res, "/platnosci");
  const redirect = (res, path, type, message) =>
    res.redirect(`${path}?${type}=${encodeURIComponent(message)}`);

  // Zaksięgowanie wpłaty zatwierdza też potwierdzenie przelewu wysłane w czacie (jeśli było).
  async function approveChatConfirmation(req, res, orderKind) {
    try {
      const result = await transferConfirmations.handlePaymentApproved({
        supabase,
        emailQueue: req.app.get("emailQueue"),
        orderKind,
        orderId: req.params.id,
        approvedBy: res.locals.adminUser?.email,
      });
      return result ? ` Przypomnienia dla zespołu: ${transferConfirmations.describeEmails(result.emails)}.` : "";
    } catch (error) {
      console.error("[admin/platnosci] potwierdzenie z czatu:", error.message);
      return " UWAGA: nie udało się zatwierdzić potwierdzenia z czatu.";
    }
  }

  router.get("/platnosci", asyncHandler(async (req, res) => {
    const data = await payments.listPayments(supabase, req.query);
    renderStage(req, res, {
      active: "platnosci",
      pageTitle: "Płatności",
      stagePartial: view("list"),
      extras: { ...data, query: req.query, modulePrefix: res.locals.adminModulePrefix ?? "" },
    });
  }));

  router.get("/platnosci/oczekujace", async (req, res) => {
    try {
      const type = ["all", "courses", "books"].includes(req.query.type) ? req.query.type : "all";
      const data = await payments.listAwaitingTransfers(supabase, { type, q: req.query.q || "" });
      renderStage(req, res, {
        active: "platnosci",
        pageTitle: "Oczekujące płatności",
        stagePartial: view("awaiting"),
        extras: { ...data, query: req.query, modulePrefix: res.locals.adminModulePrefix ?? "" },
      });
    } catch (error) {
      console.error("[admin/platnosci/oczekujace]", error);
      redirect(res, base(res), "error", error.message);
    }
  });

  router.get("/platnosci/do-wyslania", async (req, res) => {
    try {
      const shipment = ["all", "missing", "ready"].includes(req.query.shipment) ? req.query.shipment : "all";
      const data = await payments.listToShipOrders(supabase, { q: req.query.q || "", shipment });
      renderStage(req, res, {
        active: "platnosci",
        pageTitle: "Do wysłania",
        stagePartial: view("shipping"),
        extras: {
          ...data,
          query: req.query,
          inpostConfigured: !!(process.env.INPOST_API_TOKEN && process.env.INPOST_ORG_ID),
          modulePrefix: res.locals.adminModulePrefix ?? "",
        },
      });
    } catch (error) {
      console.error("[admin/platnosci/do-wyslania]", error);
      redirect(res, base(res), "error", error.message);
    }
  });

  router.get("/platnosci/export.csv", asyncHandler(async (req, res) => {
    const data = await payments.listPayments(supabase, req.query);
    const csv = payments.toCsv(payments.toExportRows(data));
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", "attachment; filename=platnosci.csv");
    res.send(csv);
  }));

  router.get("/platnosci/export.json", asyncHandler(async (req, res) => {
    const data = await payments.listPayments(supabase, req.query);
    const rows = payments.toExportRows(data);
    res.json({ columns: payments.exportColumns(rows), rows });
  }));

  router.get("/platnosci/potwierdzenia/:id/plik", asyncHandler(async (req, res) => {
    const file = await transferConfirmations.getFile(supabase, req.params.id);
    if (!file) return redirect(res, base(res), "error", "Nie znaleziono pliku.");
    const extension = { "application/pdf": "pdf", "image/png": "png", "image/jpeg": "jpg" }[file.type];
    res.setHeader("Content-Type", file.type);
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Cache-Control", "private, no-store");
    res.setHeader("Content-Disposition", `attachment; filename="potwierdzenie-przelewu.${extension}"`);
    res.send(file.data);
  }));

  router.post("/platnosci/potwierdzenia/:id/odrzuc", superOnly, asyncHandler(async (req, res) => {
    const row = await transferConfirmations.reject(supabase, req.params.id);
    if (!row) return redirect(res, base(res), "error", "To potwierdzenie nie czeka już na sprawdzenie.");
    await recordAuditEvent({
      supabase,
      req,
      actorEmail: res.locals.adminUser?.email,
      action: "payment.chat_confirmation.reject",
      targetType: row.order_kind === "book" ? "book_order" : "payment",
      targetId: row.order_id,
    });
    const target = url(res, `/platnosci/${row.order_kind === "book" ? "ksiazki" : "kursy"}/${row.order_id}`);
    return redirect(res, target, "success", "Odrzucono potwierdzenie. Klient zobaczy to w czacie, gdy zapyta o status.");
  }));

  router.get("/platnosci/kursy/:id", async (req, res) => {
    try {
      const data = await payments.getCoursePayment(supabase, req.params.id);
      renderStage(req, res, {
        active: "platnosci",
        pageTitle: "Płatność kursowa",
        stagePartial: view("course"),
        extras: { ...data, describeChatEmails: transferConfirmations.describeEmails, query: req.query, modulePrefix: res.locals.adminModulePrefix ?? "" },
      });
    } catch (error) {
      redirect(res, base(res), "error", error.message);
    }
  });

  router.post("/platnosci/kursy/:id/edytuj", async (req, res) => {
    try {
      const result = await payments.editCourseParticipant(supabase, req.params.id, req.body);
      await recordAuditEvent({
        supabase,
        req,
        actorEmail: res.locals.adminUser?.email,
        action: "payment.course.edit_participant",
        targetType: "payment",
        targetId: String(req.params.id),
        metadata: { emailChanged: !!result.emailChanged },
      });
      redirect(res, url(res, `/platnosci/kursy/${req.params.id}`), "success", `Zapisano zmiany.${result.emailChanged ? " UWAGA: zmieniłeś e-mail — to login do panelu uczestnika." : ""}`);
    } catch (error) {
      redirect(res, url(res, `/platnosci/kursy/${req.params.id}`), "error", error.message);
    }
  });

  router.post("/platnosci/:id/anuluj", superOnly, async (req, res) => {
    try {
      await payments.cancelCoursePayment(supabase, req.params.id);
      await recordAuditEvent({
        supabase,
        req,
        actorEmail: res.locals.adminUser?.email,
        action: "payment.course.cancel",
        targetType: "payment",
        targetId: String(req.params.id),
      });
      const target =
        req.body.back === "kursy" ? url(res, `/platnosci/kursy/${req.params.id}`) :
        req.body.back === "oczekujace" ? url(res, "/platnosci/oczekujace") :
        base(res);
      redirect(res, target, "success", "Anulowano płatność.");
    } catch (error) {
      const failTarget = req.body.back === "oczekujace" ? url(res, "/platnosci/oczekujace") : base(res);
      redirect(res, failTarget, "error", error.message);
    }
  });

  router.post("/platnosci/:id/zaplacono", superOnly, async (req, res) => {
    try {
      const result = await payments.markCoursePaid(supabase, req.params.id);
      await recordAuditEvent({
        supabase,
        req,
        actorEmail: res.locals.adminUser?.email,
        action: "payment.course.mark_paid",
        targetType: "payment",
        targetId: String(req.params.id),
        metadata: { alreadyPaid: !!result.alreadyPaid },
      });
      const chatMessage = await approveChatConfirmation(req, res, "course");
      const target =
        req.body.back === "kursy" ? url(res, `/platnosci/kursy/${req.params.id}`) :
        req.body.back === "oczekujace" ? url(res, "/platnosci/oczekujace") :
        base(res);
      redirect(res, target, "success", `${result.alreadyPaid ? "Ta płatność była już oznaczona jako opłacona." : "Oznaczono jako zapłacone. Kursant otrzymał mail z potwierdzeniem."}${chatMessage}`);
    } catch (error) {
      const failTarget = req.body.back === "oczekujace" ? url(res, "/platnosci/oczekujace") : base(res);
      redirect(res, failTarget, "error", error.message);
    }
  });

  router.post("/platnosci/:id/faktura", async (req, res) => {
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
      const target = req.body.back === "kursy" ? url(res, `/platnosci/kursy/${req.params.id}`) : base(res);
      redirect(res, target, "success", `Faktura ${invoice.invoice_number} wygenerowana`);
    } catch (error) {
      redirect(res, base(res), "error", error.message);
    }
  });

  router.post("/platnosci/:id/usun-uczestnika", superOnly, async (req, res) => {
    try {
      const result = await payments.deleteCourseParticipant(supabase, req.params.id);
      await recordAuditEvent({
        supabase,
        req,
        actorEmail: res.locals.adminUser?.email,
        action: "payment.course.delete_participant",
        targetType: "payment",
        targetId: String(req.params.id),
        metadata: { wasPaid: !!result.wasPaid },
      });
      redirect(res, base(res), "success", `Usunięto ${result.name} z listy uczestników kursu „${result.courseTitle}”.${result.wasPaid ? " Pamiętaj o zwrocie wpłaty!" : ""}`);
    } catch (error) {
      redirect(res, base(res), "error", error.message);
    }
  });

  router.get("/platnosci/ksiazki/:id", async (req, res) => {
    try {
      const data = await payments.getBookOrder(supabase, req.params.id);
      renderStage(req, res, {
        active: "platnosci",
        pageTitle: "Zamówienie książek",
        stagePartial: view("book"),
        extras: {
          ...data,
          describeChatEmails: transferConfirmations.describeEmails,
          query: req.query,
          inpostConfigured: !!(process.env.INPOST_API_TOKEN && process.env.INPOST_ORG_ID),
          inpostSandbox: require("../../../services/inpost").isSandbox(),
          modulePrefix: res.locals.adminModulePrefix ?? "",
        },
      });
    } catch (error) {
      redirect(res, base(res), "error", error.message);
    }
  });

  router.post("/platnosci/ksiazki/:id/zaplacono", superOnly, async (req, res) => {
    try {
      const result = await payments.markBookPaid(supabase, req.params.id);
      await recordAuditEvent({
        supabase,
        req,
        actorEmail: res.locals.adminUser?.email,
        action: "payment.book.mark_paid",
        targetType: "book_order",
        targetId: String(req.params.id),
        metadata: { alreadyPaid: !!result.alreadyPaid },
      });
      const chatMessage = await approveChatConfirmation(req, res, "book");
      const target =
        req.body.back === "order" ? url(res, `/platnosci/ksiazki/${req.params.id}`) :
        req.body.back === "oczekujace" ? url(res, "/platnosci/oczekujace") :
        base(res);
      const bookedMessage = result.alreadyPaid
        ? "To zamówienie było już oznaczone jako opłacone."
        : (result.mailFailed || result.mailWarning || result.warning)
          ? "Zaksięgowano wpłatę."
          : "Zaksięgowano wpłatę. Klient otrzymał mail z potwierdzeniem.";
      redirect(res, target, "success", `${bookedMessage}${result.mailWarning || ""}${result.shipmentMessage || ""}${chatMessage}`);
    } catch (error) {
      const failTarget = req.body.back === "oczekujace" ? url(res, "/platnosci/oczekujace") : base(res);
      redirect(res, failTarget, "error", error.message);
    }
  });

  router.post("/platnosci/ksiazki/:id/faktura", async (req, res) => {
    try {
      const invoice = await payments.createBookInvoice(supabase, req.params.id, req.body);
      await recordAuditEvent({
        supabase,
        req,
        actorEmail: res.locals.adminUser?.email,
        action: "invoice.book.create",
        targetType: "invoice",
        targetId: String(invoice.id || invoice.invoice_number || req.params.id),
        metadata: { bookOrderId: String(req.params.id), invoiceNumber: invoice.invoice_number },
      });
      const target = req.body.back === "order" ? url(res, `/platnosci/ksiazki/${req.params.id}`) : base(res);
      redirect(res, target, "success", `Faktura ${invoice.invoice_number} wygenerowana`);
    } catch (error) {
      redirect(res, base(res), "error", error.message);
    }
  });

  router.post("/platnosci/ksiazki/:id/wyslij", async (req, res) => {
    const failTarget = req.body.back === "wysylka" ? url(res, "/platnosci/do-wyslania") : url(res, `/platnosci/ksiazki/${req.params.id}`);
    try {
      const shipment = await payments.createShipment(supabase, req.params.id, req.body.size);
      await recordAuditEvent({
        supabase,
        req,
        actorEmail: res.locals.adminUser?.email,
        action: "payment.book.shipment_create",
        targetType: "book_order",
        targetId: String(req.params.id),
        metadata: { shipmentId: shipment.id ? String(shipment.id) : null },
      });
      // Zawsze do szczegółów: wysłane zamówienie znika z kolejki, a tu jest etykieta do druku.
      redirect(res, url(res, `/platnosci/ksiazki/${req.params.id}`), "success", `Utworzono przesyłkę InPost (ID ${shipment.id}).${shipment.trackingNumber ? ` Numer: ${shipment.trackingNumber}.` : ""}${shipment.deliveryMessage}`);
    } catch (error) {
      redirect(res, failTarget, "error", error.message);
    }
  });

  router.post("/platnosci/ksiazki/:id/wyslano", async (req, res) => {
    const failTarget = req.body.back === "wysylka" ? url(res, "/platnosci/do-wyslania") : url(res, `/platnosci/ksiazki/${req.params.id}`);
    try {
      const message = await payments.markOrderShipped(supabase, req.params.id);
      await recordAuditEvent({
        supabase,
        req,
        actorEmail: res.locals.adminUser?.email,
        action: "payment.book.mark_shipped",
        targetType: "book_order",
        targetId: String(req.params.id),
      });
      const target = req.body.back === "wysylka" ? url(res, "/platnosci/do-wyslania") : url(res, `/platnosci/ksiazki/${req.params.id}`);
      redirect(res, target, "success", message);
    } catch (error) {
      redirect(res, failTarget, "error", error.message);
    }
  });

  router.post("/platnosci/ksiazki/:id/usun-przesylke", async (req, res) => {
    try {
      await payments.cancelShipment(supabase, req.params.id);
      await recordAuditEvent({
        supabase,
        req,
        actorEmail: res.locals.adminUser?.email,
        action: "payment.book.shipment_cancel",
        targetType: "book_order",
        targetId: String(req.params.id),
      });
      redirect(res, url(res, `/platnosci/ksiazki/${req.params.id}`), "success", "Przesyłka InPost anulowana. Zamówienie wróciło do statusu „Opłacone”.");
    } catch (error) {
      redirect(res, url(res, `/platnosci/ksiazki/${req.params.id}`), "error", error.message);
    }
  });

  router.post("/platnosci/ksiazki/:id/anuluj", superOnly, async (req, res) => {
    try {
      await payments.cancelOrder(supabase, req.params.id);
      await recordAuditEvent({
        supabase,
        req,
        actorEmail: res.locals.adminUser?.email,
        action: "payment.book.cancel",
        targetType: "book_order",
        targetId: String(req.params.id),
      });
      const target =
        req.body.back === "oczekujace" ? url(res, "/platnosci/oczekujace") :
        req.body.back === "order" ? url(res, `/platnosci/ksiazki/${req.params.id}`) :
        base(res);
      redirect(res, target, "success", "Zamówienie zostało anulowane.");
    } catch (error) {
      const failTarget = req.body.back === "oczekujace" ? url(res, "/platnosci/oczekujace") : base(res);
      redirect(res, failTarget, "error", error.message);
    }
  });

  router.get("/platnosci/ksiazki/:id/etykieta", async (req, res) => {
    try {
      const { pdf, shipmentId } = await payments.getLabelPdf(supabase, req.params.id);
      res.setHeader("Content-Type", "application/pdf");
      res.setHeader("Content-Disposition", `inline; filename="etykieta-${shipmentId}.pdf"`);
      res.send(pdf);
    } catch (error) {
      redirect(res, url(res, `/platnosci/ksiazki/${req.params.id}`), "error", error.message);
    }
  });

  router.get("/platnosci/faktura/:id/pdf", async (req, res) => {
    try {
      const { pdfBuffer, invoice } = await payments.generateInvoicePDF(supabase, req.params.id);
      res.setHeader("Content-Type", "application/pdf");
      res.setHeader("Content-Disposition", `inline; filename="${invoice.invoice_number}.pdf"`);
      res.send(pdfBuffer);
    } catch (error) {
      res.status(500).send("Błąd PDF: " + error.message);
    }
  });
};
