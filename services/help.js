const s = (value) => String(value ?? "").trim();
const toInt = (value, fallback = 0) => Number.isNaN(parseInt(value, 10)) ? fallback : parseInt(value, 10);
const toBool = (value) => value === "1" || value === "on" || value === "true";

function categoryPayload(body) {
  return {
    title: s(body.title),
    slug: s(body.slug) || null,
    description: s(body.description) || null,
    icon: s(body.icon) || null,
    sort_order: toInt(body.sort_order),
    is_published: toBool(body.is_published),
  };
}

function questionPayload(body) {
  const kind = s(body.callout_kind);
  return {
    category_id: toInt(body.category_id) || null,
    question: s(body.question),
    answer: s(body.answer),
    callout_kind: ["info", "warning", "danger"].includes(kind) ? kind : null,
    callout_content: s(body.callout_content) || null,
    sort_order: toInt(body.sort_order),
    is_published: toBool(body.is_published),
  };
}

async function listHelp(supabase) {
  const [{ data: categories, error: categoryError }, { data: questions, error: questionError }] = await Promise.all([
    supabase.from("help_categories").select("*").order("sort_order").order("id"),
    supabase.from("help_questions").select("*").order("sort_order").order("id"),
  ]);
  if (categoryError) throw categoryError;
  if (questionError) throw questionError;
  return { categories: categories || [], questions: questions || [] };
}

async function saveCategory(supabase, body) {
  const payload = categoryPayload(body);
  if (!payload.title) throw new Error("Nazwa kategorii jest wymagana");
  if (body.id) {
    const { error } = await supabase.from("help_categories").update({ ...payload, updated_at: new Date().toISOString() }).eq("id", toInt(body.id));
    if (error) throw error;
    return { created: false };
  }
  const { error } = await supabase.from("help_categories").insert({ ...payload, is_published: true });
  if (error) throw error;
  return { created: true };
}

async function deleteCategory(supabase, id) {
  const { error } = await supabase.from("help_categories").delete().eq("id", toInt(id));
  if (error) throw error;
}

async function saveQuestion(supabase, body) {
  const payload = questionPayload(body);
  if (!payload.question) throw new Error("Treść pytania jest wymagana");
  if (body.id) {
    const { error } = await supabase.from("help_questions").update({ ...payload, updated_at: new Date().toISOString() }).eq("id", toInt(body.id));
    if (error) throw error;
    return { created: false };
  }
  const { error } = await supabase.from("help_questions").insert({ ...payload, is_published: true });
  if (error) throw error;
  return { created: true };
}

async function deleteQuestion(supabase, id) {
  const { error } = await supabase.from("help_questions").delete().eq("id", toInt(id));
  if (error) throw error;
}

module.exports = { listHelp, saveCategory, deleteCategory, saveQuestion, deleteQuestion };
