async function listEmployees(supabase, { q = "", status = "all" } = {}) {
  let query = supabase.from("employees").select("*").order("sort_order", { ascending: true }).order("created_at", { ascending: true });
  if (status === "active") query = query.eq("is_active", true);
  if (status === "inactive") query = query.eq("is_active", false);
  const { data, error } = await query;
  if (error) throw error;
  const search = q.trim().toLowerCase();
  return (data || []).filter((employee) => !search || [employee.name, employee.surname, employee.role, employee.email].filter(Boolean).join(" ").toLowerCase().includes(search));
}

async function saveEmployee(supabase, body) {
  const record = {
    name: (body.name || "").trim(),
    surname: (body.surname || "").trim(),
    degree: (body.degree || "").trim() || null,
    role: (body.role || "Administracja").trim(),
    phone: (body.phone || "").trim() || null,
    second_phone: (body.second_phone || "").trim() || null,
    email: (body.email || "").trim() || null,
    sort_order: parseInt(body.sort_order, 10) || 0,
    is_active: body.is_active === "1",
  };
  if (!record.name || !record.surname) throw new Error("Imię i nazwisko są wymagane");
  if (body.id) {
    const { error } = await supabase.from("employees").update(record).eq("id", body.id);
    if (error) throw error;
    return { created: false };
  }
  const { error } = await supabase.from("employees").insert(record);
  if (error) throw error;
  return { created: true };
}

async function deleteEmployee(supabase, id) {
  const { error } = await supabase.from("employees").delete().eq("id", id);
  if (error) throw error;
}

module.exports = { listEmployees, saveEmployee, deleteEmployee };
