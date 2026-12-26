const supabase = require("../../../config/supabase");
const payments = require("../services/payments");
const { superOnly } = require("../../../middleware/auth");

module.exports = function registerPaymentRoutes(router, { renderStage }) {
  const view = (name) => `features/payments/views/${name}`;
  const url = (res, modulePath) => `${res.locals.v2ModulePrefix ?? ""}${modulePath}`;
  const base = (res) => url(res, "/platnosci");
  const redirect = (res, path, type, message) =>
    res.redirect(`${path}?${type}=${encodeURIComponent(message)}`);

  router.get("/platnosci", async (req, res) => {
    const data = await payments.listPayments(supabase, req.query);
    renderStage(req, res, {
      active: "platnosci",
      pageTitle: "Płatności",
      stagePartial: view("list"),
      extras: { ...data, query: req.query, modulePrefix: res.locals.v2ModulePrefix ?? "" },
    });
  });

  router.get("/platnosci/oczekujace", async (req, res) => {
    try {
      const type = ["all", "courses", "books"].includes(req.query.type) ? req.query.type : "all";
      const data = await payments.listAwaitingTransfers(supabase, { type, q: req.query.q || "" });
      renderStage(req, res, {
        active: "platnosci",
        pageTitle: "Oczekujące płatności",
        stagePartial: view("awaiting"),
        extras: { ...data, query: req.query, modulePrefix: res.locals.v2ModulePrefix ?? "" },
      });
    } catch (error) {
      console.error("[v2/platnosci/oczekujace]", error);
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
          modulePrefix: res.locals.v2ModulePrefix ?? "",
        },
      });
    } catch (error) {
      console.error("[v2/platnosci/do-wyslania]", error);
      redirect(res, base(res), "error", error.message);
    }
  });

  router.get("/platnosci/export.csv", async (req, res) => {
    const data = await payments.listPayments(supabase, req.query);
    const csv = payments.toCsv(payments.toExportRows(data));
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", "attachment; filename=platnosci.csv");
    res.send(csv);
  });

  router.get("/platnosci/export.json", async (req, res) => {
    const data = await payments.listPayments(supabase, req.query);
    const rows = payments.toExportRows(data);
    res.json({ columns: payments.exportColumns(rows), rows });
  });

  router.get("/platnosci/kursy/:id", async (req, res) => {
    try {
      const data = await payments.getCoursePayment(supabase, req.params.id);
      renderStage(req, res, {
        active: "platnosci",
        pageTitle: "Płatność kursowa",
        stagePartial: view("course"),
        extras: { ...data, query: req.query, modulePrefix: res.locals.v2ModulePrefix ?? "" },
      });
    } catch (error) {
      redirect(res, base(res), "error", error.message);
    }
  });

  router.post("/platnosci/kursy/:id/edytuj", async (req, res) => {
    try {
      const result = await payments.editCourseParticipant(supabase, req.params.id, req.body);
      redirect(res, url(res, `/platnosci/kursy/${req.params.id}`), "success", `Zapisano zmiany.${result.emailChanged ? " UWAGA: zmieniłeś e-mail — to login do panelu uczestnika." : ""}`);
    } catch (error) {
      redirect(res, url(res, `/platnosci/kursy/${req.params.id}`), "error", error.message);
    }
  });

  router.post("/platnosci/:id/anuluj", superOnly, async (req, res) => {
    try {
      await payments.cancelCoursePayment(supabase, req.params.id);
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
      const target =
        req.body.back === "kursy" ? url(res, `/platnosci/kursy/${req.params.id}`) :
        req.body.back === "oczekujace" ? url(res, "/platnosci/oczekujace") :
        base(res);
      redirect(res, target, "success", result.alreadyPaid ? "Ta płatność była już oznaczona jako opłacona." : "Oznaczono jako zapłacone. Kursant otrzymał mail z potwierdzeniem.");
    } catch (error) {
      const failTarget = req.body.back === "oczekujace" ? url(res, "/platnosci/oczekujace") : base(res);
      redirect(res, failTarget, "error", error.message);
    }
  });

  router.post("/platnosci/:id/faktura", async (req, res) => {
    try {
      const invoice = await payments.createCourseInvoice(supabase, req.params.id, req.body);
      const target = req.body.back === "kursy" ? url(res, `/platnosci/kursy/${req.params.id}`) : base(res);
      redirect(res, target, "success", `Faktura ${invoice.invoice_number} wygenerowana`);
    } catch (error) {
      redirect(res, base(res), "error", error.message);
    }
  });

  router.post("/platnosci/:id/usun-uczestnika", superOnly, async (req, res) => {
    try {
      const result = await payments.deleteCourseParticipant(supabase, req.params.id);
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
          query: req.query,
          inpostConfigured: !!(process.env.INPOST_API_TOKEN && process.env.INPOST_ORG_ID),
          inpostSandbox: require("../../../services/inpost").isSandbox(),
          modulePrefix: res.locals.v2ModulePrefix ?? "",
        },
      });
    } catch (error) {
      redirect(res, base(res), "error", error.message);
    }
  });

  router.post("/platnosci/ksiazki/:id/zaplacono", superOnly, async (req, res) => {
    try {
      const result = await payments.markBookPaid(supabase, req.params.id);
      const target =
        req.body.back === "order" ? url(res, `/platnosci/ksiazki/${req.params.id}`) :
        req.body.back === "oczekujace" ? url(res, "/platnosci/oczekujace") :
        base(res);
      redirect(res, target, "success", `${result.alreadyPaid ? "To zamówienie było już oznaczone jako opłacone." : "Zaksięgowano wpłatę. Klient otrzymał mail z potwierdzeniem."}${result.shipmentMessage}`);
    } catch (error) {
      const failTarget = req.body.back === "oczekujace" ? url(res, "/platnosci/oczekujace") : base(res);
      redirect(res, failTarget, "error", error.message);
    }
  });

  router.post("/platnosci/ksiazki/:id/faktura", async (req, res) => {
    try {
      const invoice = await payments.createBookInvoice(supabase, req.params.id, req.body);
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
      const target = req.body.back === "wysylka" ? url(res, "/platnosci/do-wyslania") : url(res, `/platnosci/ksiazki/${req.params.id}`);
      redirect(res, target, "success", `Utworzono przesyłkę InPost (ID ${shipment.id}).${shipment.trackingNumber ? ` Numer: ${shipment.trackingNumber}.` : ""}`);
    } catch (error) {
      redirect(res, failTarget, "error", error.message);
    }
  });

  router.post("/platnosci/ksiazki/:id/wyslano", async (req, res) => {
    const failTarget = req.body.back === "wysylka" ? url(res, "/platnosci/do-wyslania") : url(res, `/platnosci/ksiazki/${req.params.id}`);
    try {
      await payments.markOrderShipped(supabase, req.params.id);
      const target = req.body.back === "wysylka" ? url(res, "/platnosci/do-wyslania") : url(res, `/platnosci/ksiazki/${req.params.id}`);
      redirect(res, target, "success", "Zamówienie oznaczone jako wysłane.");
    } catch (error) {
      redirect(res, failTarget, "error", error.message);
    }
  });

  router.post("/platnosci/ksiazki/:id/usun-przesylke", async (req, res) => {
    try {
      await payments.cancelShipment(supabase, req.params.id);
      redirect(res, url(res, `/platnosci/ksiazki/${req.params.id}`), "success", "Przesyłka InPost anulowana. Zamówienie wróciło do statusu „Opłacone”.");
    } catch (error) {
      redirect(res, url(res, `/platnosci/ksiazki/${req.params.id}`), "error", error.message);
    }
  });

  router.post("/platnosci/ksiazki/:id/anuluj", superOnly, async (req, res) => {
    try {
      await payments.cancelOrder(supabase, req.params.id);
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
