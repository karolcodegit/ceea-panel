async function listSponsors(supabase, { q = "", status = "all" } = {}) {
  let query = supabase.from("sponsors").select("*").order("sort_order", { ascending: true }).order("created_at", { ascending: true });
  if (status === "active") query = query.eq("is_active", true);
  if (status === "inactive") query = query.eq("is_active", false);
  const { data, error } = await query;
  if (error) throw error;
  const search = q.trim().toLowerCase();
  return (data || []).filter((sponsor) => !search || (sponsor.name || "").toLowerCase().includes(search));
}

async function saveSponsor(supabase, body) {
  const record = {
    name: (body.name || "").trim(),
    logo_url: (body.logo_url || "").trim() || null,
    website_url: (body.website_url || "").trim() || null,
    sort_order: parseInt(body.sort_order, 10) || 0,
    is_active: body.is_active === "1",
  };
  if (!record.name) throw new Error("Nazwa sponsora jest wymagana");
  if (body.id) {
    const { error } = await supabase.from("sponsors").update(record).eq("id", body.id);
    if (error) throw error;
    return { created: false };
  }
  const { error } = await supabase.from("sponsors").insert(record);
  if (error) throw error;
  return { created: true };
}

async function deleteSponsor(supabase, id) {
  const { error } = await supabase.from("sponsors").delete().eq("id", id);
  if (error) throw error;
}

function toExportRows(sponsors) {
  return sponsors.map((sponsor) => ({
    "Kolejność": sponsor.sort_order ?? 0,
    "Nazwa": sponsor.name || "",
    "Logo URL": sponsor.logo_url || "",
    "Strona www": sponsor.website_url || "",
    "Widoczny": sponsor.is_active ? "Tak" : "Nie",
  }));
}

function toCsv(rows) {
  if (!rows.length) return "\uFEFF";
  const headers = Object.keys(rows[0]);
  const escapeCell = (value) => {
    const text = String(value ?? "");
    return /["\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  };
  return "\uFEFF" + [headers.join(";"), ...rows.map((row) => headers.map((key) => escapeCell(row[key])).join(";"))].join("\n");
}

module.exports = { listSponsors, saveSponsor, deleteSponsor, toExportRows, toCsv };
