const express = require("express");
const router = express.Router();
const supabase = require("../config/supabase");
const { requireAdmin, adminOnly } = require("../middleware/auth");

// ═══════════════════════════════════════════════════════════════
// ===== ZGŁOSZENIA Z CZATU (chat_tickets — eskalacje "Edzia") =====
// ═══════════════════════════════════════════════════════════════

const STATUSES = { new: "Nowe", assigned: "Przyjęte", resolved: "Rozwiązane" };

router.get("/zgloszenia", adminOnly, requireAdmin, async (req, res) => {
  try {
    const status = String(req.query.status || "");
    let query = supabase
      .from("chat_tickets")
      .select("*")
      .order("created_at", { ascending: false })
      .limit(300);
    if (STATUSES[status]) query = query.eq("status", status);

    const { data: tickets, error } = await query;
    if (error) throw error;

    // skrót pytania = ostatnia wiadomość użytkownika z transkryptu
    const enriched = (tickets || []).map(t => {
      const tr = Array.isArray(t.transcript) ? t.transcript : [];
      const last = [...tr].reverse().find(m => m && m.role === "user");
      return { ...t, question: last ? String(last.content) : "(brak transkryptu)" };
    });

    res.render("admin-zgloszenia", {
      isAdmin: true,
      active: "zgloszenia",
      tickets: enriched,
      statuses: STATUSES,
      query: req.query,
    });
  } catch (err) {
    console.error("[GET /zgloszenia]", err);
    res.render("admin-zgloszenia", {
      isAdmin: true,
      active: "zgloszenia",
      tickets: [],
      statuses: STATUSES,
      query: {},
      error: err.message,
    });
  }
});

// Przejęcie zgłoszenia przez zalogowanego admina
router.post("/zgloszenia/:id/assign", adminOnly, requireAdmin, async (req, res) => {
  try {
    const admin = res.locals.adminUser;
    await supabase
      .from("chat_tickets")
      .update({
        status: "assigned",
        assigned_to: admin?.email || "admin",
        assigned_at: new Date().toISOString(),
      })
      .eq("id", req.params.id)
      .eq("status", "new");
  } catch (err) {
    console.error("[POST assign]", err.message);
  }
  res.redirect("/ceea-poznan-admin/zgloszenia?status=new");
});

// Oznaczenie jako rozwiązane (z opcjonalną notatką)
router.post("/zgloszenia/:id/resolve", adminOnly, requireAdmin, async (req, res) => {
  try {
    await supabase
      .from("chat_tickets")
      .update({
        status: "resolved",
        resolved_at: new Date().toISOString(),
        resolution_note: String(req.body.note || "").trim().slice(0, 1000) || null,
      })
      .eq("id", req.params.id);
  } catch (err) {
    console.error("[POST resolve]", err.message);
  }
  res.redirect("/ceea-poznan-admin/zgloszenia");
});

module.exports = router;
