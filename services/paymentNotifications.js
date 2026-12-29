// services/paymentNotifications.js — panel tworzy powiadomienia dla zapisów kursowych.
// Cloud Function /register zapisuje payments, ale nie woła notify().
const { ADMIN_PREFIX } = require("../middleware/auth");

const SYNC_SINCE = "2026-12-11T00:00:00.000Z";
const THROTTLE_MS = 10000;

let lastSyncAt = 0;
let inflight = null;

function personName(user) {
  const name = [user?.name, user?.surname].filter(Boolean).join(" ").trim();
  return name || user?.email || "Uczestnik";
}

function paymentLink(paymentId) {
  return `${ADMIN_PREFIX}/platnosci/kursy/${paymentId}`;
}

function alreadyNotified(payment, notifications) {
  const link = paymentLink(payment.id);
  const order = String(payment.order_number || "");
  return (notifications || []).some((row) => {
    const rowLink = String(row.link || "");
    const rowBody = String(row.body || "");
    return rowLink === link || (order && rowBody.includes(order));
  });
}

function notificationForPayment(payment, courseTitle) {
  const amount = Number(payment.amount) || 0;
  return {
    type: "payment",
    title: `Zapis na kurs: ${personName(payment.users)}`,
    body: `${courseTitle || "Kurs"} – ${amount} zł – ${payment.order_number || payment.id}`,
    link: paymentLink(payment.id),
    created_at: payment.created_at,
  };
}

async function syncPaymentNotifications(supabase, { since = SYNC_SINCE, force = false } = {}) {
  const now = Date.now();
  if (!force && inflight) return inflight;
  if (!force && now - lastSyncAt < THROTTLE_MS) return { inserted: 0, skipped: true };

  inflight = (async () => {
    const { data: payments, error: payError } = await supabase
      .from("payments")
      .select("id, created_at, status, amount, order_number, course_id, users(name, surname, email)")
      .gte("created_at", since)
      .order("created_at", { ascending: true });
    if (payError) throw payError;

    const rows = payments || [];
    if (!rows.length) {
      lastSyncAt = Date.now();
      return { inserted: 0, checked: 0 };
    }

    const { data: existing, error: notifError } = await supabase
      .from("notifications")
      .select("id, type, body, link, created_at")
      .eq("type", "payment")
      .gte("created_at", since);
    if (notifError) throw notifError;

    const missing = rows.filter((payment) => !alreadyNotified(payment, existing));
    if (!missing.length) {
      lastSyncAt = Date.now();
      return { inserted: 0, checked: rows.length };
    }

    const courseIds = [...new Set(missing.map((payment) => payment.course_id).filter(Boolean))];
    const titles = new Map();
    if (courseIds.length) {
      const { data: courses, error: courseError } = await supabase
        .from("courses")
        .select("course_id, title")
        .in("course_id", courseIds);
      if (courseError) throw courseError;
      for (const course of courses || []) titles.set(String(course.course_id), course.title);
    }

    const payload = missing.map((payment) =>
      notificationForPayment(payment, titles.get(String(payment.course_id)))
    );
    const { error: insertError } = await supabase.from("notifications").insert(payload);
    if (insertError) throw insertError;

    lastSyncAt = Date.now();
    return { inserted: payload.length, checked: rows.length };
  })();

  try {
    return await inflight;
  } finally {
    inflight = null;
  }
}

module.exports = {
  SYNC_SINCE,
  alreadyNotified,
  notificationForPayment,
  paymentLink,
  syncPaymentNotifications,
};
