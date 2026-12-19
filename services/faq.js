async function listFaqItems(supabase, { q = "", status = "all" } = {}) {
  let query = supabase.from("faq_items").select("*").order("sort_order", { ascending: true }).order("created_at", { ascending: true });
  if (status === "active") query = query.eq("is_active", true);
  if (status === "inactive") query = query.eq("is_active", false);
  const { data, error } = await query;
  if (error) throw error;
  const search = q.trim().toLowerCase();
  return (data || []).filter((item) => !search || [item.question, item.answer].filter(Boolean).join(" ").toLowerCase().includes(search));
}

async function saveFaqItem(supabase, body) {
  const record = {
    question: (body.question || "").trim(),
    answer: (body.answer || "").trim(),
    sort_order: parseInt(body.sort_order, 10) || 0,
    is_active: body.is_active === "1",
  };
  if (!record.question || !record.answer) throw new Error("Pytanie i odpowiedź są wymagane");
  if (body.id) {
    const { error } = await supabase.from("faq_items").update(record).eq("id", body.id);
    if (error) throw error;
    return { created: false };
  }
  const { error } = await supabase.from("faq_items").insert(record);
  if (error) throw error;
  return { created: true };
}

async function deleteFaqItem(supabase, id) {
  const { error } = await supabase.from("faq_items").delete().eq("id", id);
  if (error) throw error;
}

module.exports = { listFaqItems, saveFaqItem, deleteFaqItem };
