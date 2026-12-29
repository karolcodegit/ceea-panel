const supabase = require("../../../config/supabase");

const STATUSES = {
  new: "Nowe",
  assigned: "Przyjęte",
  resolved: "Rozwiązane",
};

const MISSING_TABLE_MESSAGE =
  "Tabela zgłoszeń nie została jeszcze utworzona w bazie danych. Lista pojawi się po uruchomieniu migracji.";

// Celowo węziej niż isMissingSchemaError z auditLog: brak kolumny ma nadal trafiać do logu jako zwykły błąd.
const isMissingTable = (err) => err?.code === "PGRST205" || err?.code === "42P01";

module.exports = function registerTicketRoutes(router, { renderStage }) {
  let missingTableLogged = false;
  const logError = (scope, err, details) => {
    if (!isMissingTable(err)) return console.error(scope, details);
    if (missingTableLogged) return;
    missingTableLogged = true;
    console.error(
      `${scope} Tabela public.chat_tickets nie istnieje (${err.code}) — uruchom supabase/migrations/20261226_chat_tickets.sql w Supabase SQL Editor.`
    );
  };
  const view = (name) => `features/tickets/views/${name}`;
  const url = (res, modulePath) => `${res.locals.adminModulePrefix ?? ""}${modulePath}`;

  router.get("/zgloszenia", async (req, res) => {
    const status = String(req.query.status || "");
    try {
      let query = supabase
        .from("chat_tickets")
        .select("*")
        .order("created_at", { ascending: false })
        .limit(300);
      if (STATUSES[status]) query = query.eq("status", status);

      const { data: tickets, error } = await query;
      if (error) throw error;

      const enriched = (tickets || []).map((t) => {
        const tr = Array.isArray(t.transcript) ? t.transcript : [];
        const last = [...tr].reverse().find((m) => m && m.role === "user");
        return { ...t, question: last ? String(last.content) : "(brak transkryptu)" };
      });

      renderStage(req, res, {
        active: "zgloszenia",
        pageTitle: "Zgłoszenia z czatu",
        stagePartial: view("stage"),
        extras: {
          tickets: enriched,
          statuses: STATUSES,
          query: req.query,
          error: null,
          modulePrefix: res.locals.adminModulePrefix ?? "",
        },
      });
    } catch (err) {
      logError("[admin/zgloszenia]", err, err);
      renderStage(req, res, {
        active: "zgloszenia",
        pageTitle: "Zgłoszenia z czatu",
        stagePartial: view("stage"),
        extras: {
          tickets: [],
          statuses: STATUSES,
          query: req.query,
          error: isMissingTable(err)
            ? MISSING_TABLE_MESSAGE
            : "Nie udało się pobrać listy zgłoszeń. Spróbuj ponownie później.",
          modulePrefix: res.locals.adminModulePrefix ?? "",
        },
      });
    }
  });

  router.post("/zgloszenia/:id/assign", async (req, res) => {
    try {
      const admin = res.locals.adminUser;
      const { error } = await supabase
        .from("chat_tickets")
        .update({
          status: "assigned",
          assigned_to: admin?.email || "admin",
          assigned_at: new Date().toISOString(),
        })
        .eq("id", req.params.id)
        .eq("status", "new");
      if (error) throw error;
      return res.redirect(`${url(res, "/zgloszenia")}?status=new&success=${encodeURIComponent("Zgłoszenie zostało przyjęte.")}`);
    } catch (err) {
      logError("[admin/zgloszenia/assign]", err, err.message);
      return res.redirect(`${url(res, "/zgloszenia")}?status=new&error=${encodeURIComponent(isMissingTable(err) ? MISSING_TABLE_MESSAGE : "Nie udało się przyjąć zgłoszenia.")}`);
    }
  });

  router.post("/zgloszenia/:id/resolve", async (req, res) => {
    try {
      const { error } = await supabase
        .from("chat_tickets")
        .update({
          status: "resolved",
          resolved_at: new Date().toISOString(),
          resolution_note: String(req.body.note || "").trim().slice(0, 1000) || null,
        })
        .eq("id", req.params.id);
      if (error) throw error;
      return res.redirect(`${url(res, "/zgloszenia")}?success=${encodeURIComponent("Zgłoszenie oznaczono jako rozwiązane.")}`);
    } catch (err) {
      logError("[admin/zgloszenia/resolve]", err, err.message);
      return res.redirect(`${url(res, "/zgloszenia")}?error=${encodeURIComponent(isMissingTable(err) ? MISSING_TABLE_MESSAGE : "Nie udało się zamknąć zgłoszenia.")}`);
    }
  });
};
