// services/agent/statusLookup.js — status zamówień i kursów dla potwierdzonego adresu e-mail
// Treść odpowiedzi powstaje tutaj, nie w modelu AI — statusu nie da się „zmyślić".

const MAX_ITEMS = 3;

const INPOST_PL = {
  created: "przesyłka została utworzona",
  confirmed: "przesyłka jest przygotowana do nadania",
  dispatched_by_sender: "przesyłka została nadana",
  collected_from_sender: "przesyłka została odebrana od nadawcy",
  taken_by_courier: "przesyłkę przejął kurier",
  adopted_at_source_branch: "przesyłka jest w sortowni nadawczej",
  sent_from_source_branch: "przesyłka wyjechała z sortowni",
  adopted_at_target_branch: "przesyłka jest w sortowni docelowej",
  out_for_delivery: "przesyłka jest w doręczeniu",
  ready_to_pickup: "przesyłka czeka na odbiór",
  pickup_time_expired: "upłynął czas odbioru przesyłki",
  avizo: "zostawiono awizo, będzie ponowna próba doręczenia",
  delivered: "przesyłka została doręczona",
  returned_to_sender: "przesyłka wróciła do nadawcy",
  canceled: "przesyłka została anulowana",
};
const NOT_YET_SENT = new Set(["created", "confirmed", "canceled"]);

class NotVerifiedError extends Error {
  constructor() {
    super("Adres e-mail rozmówcy nie został potwierdzony.");
    this.name = "NotVerifiedError";
    this.code = "CHAT_NOT_VERIFIED";
  }
}

const normalizeEmail = (raw) => String(raw || "").trim().toLowerCase();
const escapeIlike = (value) => String(value).replace(/[\\%_]/g, "\\$&");

function formatDate(value) {
  if (!value) return "";
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleDateString("pl-PL", { timeZone: "Europe/Warsaw", day: "numeric", month: "long", year: "numeric" });
}

function unwrap({ data, error }) {
  if (error) throw new Error(error.message);
  return data || [];
}

async function fetchOrders(supabase, email) {
  const rows = unwrap(
    await supabase
      .from("book_orders")
      .select("id, order_number, email, amount, status, created_at, shipped_at, tracking_number, inpost_status")
      .ilike("email", escapeIlike(email))
      .order("created_at", { ascending: false })
  );
  return rows.filter((row) => normalizeEmail(row.email) === email);
}

async function fetchCourses(supabase, email) {
  const users = unwrap(await supabase.from("users").select("id, email").ilike("email", escapeIlike(email)));
  const ids = users.filter((u) => normalizeEmail(u.email) === email).map((u) => u.id);
  if (!ids.length) return [];

  const [payments, enrollments] = await Promise.all([
    supabase.from("payments").select("id, course_id, amount, status, order_number").in("user_id", ids).then(unwrap),
    supabase.from("enrollments").select("course_id, status").in("user_id", ids).then(unwrap),
  ]);
  const courseIds = [...new Set([...payments, ...enrollments].map((row) => row.course_id).filter(Boolean))];
  if (!courseIds.length) return [];
  const courses = unwrap(
    await supabase.from("courses").select("course_id, title, date_label, start_date").in("course_id", courseIds)
  );

  const rank = ["paid", "awaiting_transfer", "awaiting_payment"];
  return courseIds
    .map((courseId) => {
      const own = payments.filter((p) => p.course_id === courseId);
      const payment = rank.map((status) => own.find((p) => p.status === status)).find(Boolean) || own[0] || null;
      const course = courses.find((c) => c.course_id === courseId) || {};
      return {
        title: course.title || "Kurs CEEA",
        dateLabel: course.date_label || formatDate(course.start_date),
        startDate: course.start_date || "",
        enrolled: enrollments.some((e) => e.course_id === courseId && ["active", "paid"].includes(e.status)),
        paymentStatus: payment?.status || null,
        orderNumber: payment?.order_number || "",
        paymentId: payment?.id ?? null,
        amount: payment?.amount ?? null,
      };
    })
    .sort((a, b) => String(b.startDate).localeCompare(String(a.startDate)));
}

function isSent(order) {
  return (
    ["shipped", "completed"].includes(order.status) ||
    !!order.shipped_at ||
    (!!INPOST_PL[order.inpost_status] && !NOT_YET_SENT.has(order.inpost_status))
  );
}

function describeOrder(order) {
  const name = `zamówienie ${order.order_number || ""}`.trim() + (order.created_at ? ` z ${formatDate(order.created_at)}` : "");
  const Name = name[0].toUpperCase() + name.slice(1);
  const shipment = INPOST_PL[order.inpost_status] || "";
  const tracking = order.tracking_number
    ? ` Śledzenie: https://inpost.pl/sledzenie-przesylek?number=${encodeURIComponent(order.tracking_number)}`
    : "";

  switch (order.status) {
    case "awaiting_transfer":
      return `Przepraszam, ale nie mamy jeszcze potwierdzonego przelewu za ${name}. Paczkę wyślemy po zaksięgowaniu wpłaty.`;
    case "awaiting_payment":
    case "new":
      return `${Name}: płatność nie została dokończona. Możesz ją dokończyć w panelu: ceea.org.pl → Panel → Książki.`;
    case "canceled":
      return `${Name} zostało anulowane.`;
    case "paid":
    case "shipped":
    case "completed": {
      if (!isSent(order)) {
        return `${Name} jest opłacone, ale paczka nie została jeszcze wysłana${shipment ? ` (${shipment})` : ""}. Damy znać mailem, gdy przygotujemy przesyłkę.`;
      }
      const when = order.shipped_at ? ` ${formatDate(order.shipped_at)}` : "";
      const lead =
        order.status === "completed"
          ? `${Name} jest opłacone i zrealizowane.`
          : NOT_YET_SENT.has(order.inpost_status)
            ? `${Name} jest opłacone, a przesyłka została utworzona${when}.`
            : `${Name} jest opłacone, a paczka została wysłana${when}.`;
      return `${lead}${shipment ? ` Aktualny status: ${shipment}.` : ""}${tracking}`;
    }
    default:
      return `${Name}: nie potrafię jednoznacznie odczytać statusu.`;
  }
}

function describeCourse(course) {
  const name = `„${course.title}”${course.dateLabel ? ` (${course.dateLabel})` : ""}`;
  const number = course.orderNumber ? `, numer zamówienia ${course.orderNumber}` : "";
  switch (course.paymentStatus) {
    case "paid":
      return course.enrolled
        ? `Kurs ${name}: jesteś na liście uczestników, a miejsce jest opłacone.`
        : `Kurs ${name}: miejsce jest opłacone, ale nie widzę jeszcze aktywnego zapisu w panelu.`;
    case "awaiting_transfer":
      return `Kurs ${name}: ${course.enrolled ? "jesteś na liście uczestników" : "Twoje zgłoszenie jest w systemie"}. Przepraszam, ale nie mamy jeszcze potwierdzonego przelewu, więc miejsce nie jest opłacone${number}.`;
    case "awaiting_payment":
      return `Kurs ${name}: ${course.enrolled ? "jesteś na liście uczestników" : "Twoje zgłoszenie jest w systemie"}, ale płatność nie została dokończona, więc miejsce nie jest opłacone.`;
    default:
      if (course.enrolled) return `Kurs ${name}: jesteś na liście uczestników. Nie widzę przy tym zapisie żadnej płatności.`;
      return `Kurs ${name}: nie widzę aktywnego zapisu, a miejsce nie jest opłacone.`;
  }
}

/**
 * @param {{ email: string|null, topic: 'paczka'|'kurs'|'oba' }} args email WYŁĄCZNIE z verification.verifiedEmail()
 */
async function lookupStatus({ supabase, email, topic }) {
  if (!email) throw new NotVerifiedError();
  const clean = normalizeEmail(email);
  const wantOrders = topic !== "kurs";
  const wantCourses = topic !== "paczka";
  const [orders, courses] = await Promise.all([
    wantOrders ? fetchOrders(supabase, clean) : [],
    wantCourses ? fetchCourses(supabase, clean) : [],
  ]);

  const items = [
    ...orders.slice(0, MAX_ITEMS).map((order) => ({
      orderKind: "book",
      id: order.id,
      orderNumber: order.order_number || "",
      amount: order.amount,
      status: order.status,
      sent: isSent(order),
      label: `zamówienie ${order.order_number || `z ${formatDate(order.created_at)}`}`,
    })),
    ...courses.slice(0, MAX_ITEMS).filter((course) => course.paymentId != null).map((course) => ({
      orderKind: "course",
      id: course.paymentId,
      orderNumber: course.orderNumber,
      amount: course.amount,
      status: course.paymentStatus,
      sent: false,
      label: `kurs „${course.title}”`,
    })),
  ];
  const lines = [...orders.slice(0, MAX_ITEMS).map(describeOrder), ...courses.slice(0, MAX_ITEMS).map(describeCourse)];

  if (!lines.length) {
    const what = topic === "kurs" ? "zapisu na kurs" : topic === "paczka" ? "zamówienia książek" : "zamówienia ani zapisu na kurs";
    return {
      found: false,
      items: [],
      reply:
        `Dla tego adresu e-mail nie znalazłem ${what}. Możliwe, że przy zamówieniu podano inny adres. ` +
        "Jeśli tak, napisz go tutaj, a sprawdzę ponownie.",
    };
  }

  if (orders.length > MAX_ITEMS || courses.length > MAX_ITEMS) {
    lines.push("Pokazuję najnowsze pozycje. Starsze znajdziesz w panelu: ceea.org.pl → Panel.");
  }
  return { found: true, items, reply: lines.join("\n\n") };
}

module.exports = { lookupStatus, NotVerifiedError, describeOrder, describeCourse };
