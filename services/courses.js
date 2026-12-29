const { grantAccess } = require("./access");
const { sanitizeHttpUrl } = require("../utils/safeUrl");

function toViewCourse(course) {
  if (!course) return null;
  return {
    id: course.course_id,
    nameCourse: course.title,
    date: course.date_label || course.start_date || "",
    available: !!course.available,
    image: course.image_url ? { url: course.image_url } : null,
    _raw: course,
  };
}

function participantKey(row) {
  return row.user_id || (row.users?.email ? `email:${row.users.email.toLowerCase()}` : `row:${row.id}`);
}

function paidPaymentsOnly(payments = []) {
  return (payments || []).filter((row) => row.status == null || row.status === "paid");
}

function mergeParticipants(enrollments = [], payments = []) {
  const byUser = new Map();
  const paidPayments = paidPaymentsOnly(payments);
  const paidKeys = new Set(paidPayments.map(participantKey));
  // Users who have any payment row (e.g. awaiting_transfer / awaiting_payment / canceled)
  // are governed by payment status; active enrollments with NO payment row at all are manual grants.
  const anyPaymentKeys = new Set((payments || []).map(participantKey));

  for (const row of enrollments || []) {
    if (row.status === "canceled") continue;
    const key = participantKey(row);
    const isPaid = paidKeys.has(key);
    const isManualGrant = !anyPaymentKeys.has(key);
    if (!isPaid && !isManualGrant) continue;
    byUser.set(key, {
      id: row.id,
      user_id: row.user_id,
      status: isPaid ? "paid" : "active",
      created_at: row.created_at,
      email: row.users?.email || "",
      name: row.users?.name || "",
      surname: row.users?.surname || "",
    });
  }

  for (const row of paidPayments) {
    const key = participantKey(row);
    const existing = byUser.get(key);
    if (existing) {
      if (!existing.email && row.users?.email) existing.email = row.users.email;
      if (!existing.name && row.users?.name) existing.name = row.users.name;
      if (!existing.surname && row.users?.surname) existing.surname = row.users.surname;
      continue;
    }
    byUser.set(key, {
      id: row.id,
      user_id: row.user_id,
      status: "paid",
      created_at: row.paid_at || row.created_at,
      email: row.users?.email || "",
      name: row.users?.name || "",
      surname: row.users?.surname || "",
    });
  }

  return [...byUser.values()].sort(
    (a, b) => new Date(b.created_at || 0).getTime() - new Date(a.created_at || 0).getTime()
  );
}

function buildCourseRecord(body) {
  const clean = (value) => (value || "").toString().trim() || null;
  const cleanNum = (value) =>
    value === "" || value == null ? null : Number(String(value).replace(",", "."));

  const rawProgram = Array.isArray(body.program)
    ? body.program
    : body.program
      ? [body.program]
      : [];
  const program = rawProgram
    .map((day) => {
      let events = day?.events;
      if (typeof events === "string") events = events.split("\n");
      const normalized = (Array.isArray(events) ? events : String(events || "").split("\n"))
        .map((event) => (event && typeof event === "object" ? event.event ?? "" : String(event ?? "")).toString().trim())
        .filter(Boolean);
      return { date: clean(day?.date), events: normalized };
    })
    .filter((day) => day.date || day.events.length)
    .slice(0, 3);

  const rawPrices = Array.isArray(body.price_option)
    ? body.price_option
    : body.price_option
      ? [body.price_option]
      : [];
  const info_prices = rawPrices
    .map((price) => ({ price: cleanNum(price?.price), room: clean(price?.room) }))
    .filter((price) => price.price != null || price.room)
    .slice(0, 6);

  const rawMeals = Array.isArray(body.meal_option)
    ? body.meal_option
    : body.meal_option
      ? [body.meal_option]
      : [];
  const meal_options = rawMeals
    .map((meal) => ({
      label: clean(meal?.label),
      price: cleanNum(meal?.price) ?? 0,
      available: meal?.available === "1",
    }))
    .filter((meal) => meal.label)
    .slice(0, 10);

  const rawDishes = Array.isArray(body.dish) ? body.dish : body.dish ? [body.dish] : [];
  const dishes = rawDishes
    .map((dish) => clean(dish?.name))
    .filter(Boolean)
    .slice(0, 10)
    .map((name) => ({ name }));

  return {
    title: clean(body.title),
    course_number: body.course_number !== "" && body.course_number != null ? parseInt(body.course_number, 10) : null,
    date_label: clean(body.date_label),
    start_date: clean(body.start_date),
    end_date: clean(body.end_date),
    description: clean(body.description),
    home_description: clean(body.home_description),
    image_url: sanitizeHttpUrl(clean(body.image_url)),
    price: cleanNum(body.price),
    points: body.points !== "" && body.points != null ? parseInt(body.points, 10) : null,
    language: body.language === "en" ? "en" : "pl",
    available: body.available === "1",
    is_next: body.is_next === "1",
    is_archive: body.is_archive === "1",
    is_new: body.is_new === "1",
    is_online: body.is_online === "1",
    is_active: body.is_active === "1",
    program,
    info_image_url: sanitizeHttpUrl(clean(body.info_image_url)),
    info_description: clean(body.info_description),
    info_password: clean(body.info_password),
    info_email: clean(body.info_email),
    info_phone: clean(body.info_phone),
    info_prices,
    info_additional: clean(body.info_additional),
    participation_condition: clean(body.participation_condition),
    hotel_image_url: sanitizeHttpUrl(clean(body.hotel_image_url)),
    hotel_extra: clean(body.hotel_extra),
    meal_options,
    dishes,
  };
}

async function listCourses(supabase, filter = "all") {
  let query = supabase.from("courses").select("*");
  if (filter === "active") query = query.eq("available", true);
  if (filter === "archive") query = query.eq("is_archive", true);
  const { data: courses, error } = await query.order("start_date", {
    ascending: false,
    nullsFirst: false,
  });
  if (error) throw error;

  const ids = (courses || []).map((course) => course.course_id);
  let materials = [];
  let enrollments = [];
  let payments = [];
  if (ids.length) {
    [{ data: materials }, { data: enrollments }, { data: payments }] = await Promise.all([
      supabase.from("materials").select("course_id").in("course_id", ids),
      supabase.from("enrollments").select("course_id, user_id, status").in("course_id", ids),
      supabase.from("payments").select("course_id, user_id, status").in("course_id", ids),
    ]);
  }
  const count = (rows, id) => (rows || []).filter((row) => row.course_id === id).length;
  return (courses || []).map((course) => ({
    ...toViewCourse(course),
    materialsCount: count(materials, course.course_id),
    participantsCount: mergeParticipants(
      (enrollments || []).filter((row) => row.course_id === course.course_id),
      (payments || []).filter((row) => row.course_id === course.course_id)
    ).length,
  }));
}

async function getCourse(supabase, id) {
  const { data, error } = await supabase
    .from("courses")
    .select("*")
    .eq("course_id", id)
    .maybeSingle();
  if (error) throw error;
  return data || null;
}

async function saveCourse(supabase, body) {
  const record = buildCourseRecord(body);
  if (!record.title) throw new Error("Nazwa kursu jest wymagana");

  if (body.course_id) {
    const { error } = await supabase.from("courses").update(record).eq("course_id", body.course_id);
    if (error) throw error;
    return { courseId: body.course_id, created: false };
  }

  const courseId = (body.new_course_id || "").toString().trim();
  if (!courseId) throw new Error("Identyfikator kursu jest wymagany");
  const { error } = await supabase.from("courses").insert({ ...record, course_id: courseId });
  if (error) throw error;
  return { courseId, created: true };
}

async function deleteCourse(supabase, id) {
  const { error } = await supabase.from("courses").delete().eq("course_id", id);
  if (error) throw error;
}

async function listMaterials(supabase, courseId) {
  const { data, error } = await supabase
    .from("materials")
    .select("*")
    .eq("course_id", courseId)
    .order("order_num");
  if (error) throw error;
  return data || [];
}

async function addMaterial(supabase, courseId, { title, type, url }) {
  const cleanTitle = String(title || "").trim();
  const safeUrl = sanitizeHttpUrl(url);
  if (!cleanTitle || !safeUrl) {
    throw new Error("Tytuł i poprawny adres URL (http/https) materiału są wymagane");
  }
  const { data: last } = await supabase
    .from("materials")
    .select("order_num")
    .eq("course_id", courseId)
    .order("order_num", { ascending: false })
    .limit(1)
    .maybeSingle();
  const { error } = await supabase.from("materials").insert({
    course_id: courseId,
    title: cleanTitle,
    type: type || "link",
    url: safeUrl,
    order_num: (last?.order_num || 0) + 1,
  });
  if (error) throw error;
}

async function deleteMaterial(supabase, id) {
  const { data: material, error } = await supabase
    .from("materials")
    .select("course_id")
    .eq("id", id)
    .single();
  if (error) throw error;
  const { error: deleteError } = await supabase.from("materials").delete().eq("id", id);
  if (deleteError) throw deleteError;
  return material.course_id;
}

async function listParticipants(supabase, courseId) {
  const [enrollmentsResult, paymentsResult] = await Promise.all([
    supabase
      .from("enrollments")
      .select("id, status, created_at, user_id, users(email, name, surname)")
      .eq("course_id", courseId),
    supabase
      .from("payments")
      .select("id, status, created_at, paid_at, user_id, users(email, name, surname)")
      .eq("course_id", courseId),
  ]);
  if (enrollmentsResult.error) throw enrollmentsResult.error;
  if (paymentsResult.error) throw paymentsResult.error;
  return mergeParticipants(enrollmentsResult.data, paymentsResult.data);
}

async function grantCourseAccess({ email, courseId }) {
  return grantAccess({ email, courseId });
}

module.exports = {
  toViewCourse,
  mergeParticipants,
  buildCourseRecord,
  listCourses,
  getCourse,
  saveCourse,
  deleteCourse,
  listMaterials,
  addMaterial,
  deleteMaterial,
  listParticipants,
  grantCourseAccess,
};
