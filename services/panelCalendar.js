// services/panelCalendar.js — kalendarz panelu (wpisy wysyłki InPost).
const { ADMIN_PREFIX } = require("../middleware/auth");

function orderLink(orderId) {
  return `${ADMIN_PREFIX}/platnosci/ksiazki/${orderId}`;
}

function shipmentKey(order, shipment) {
  return String(
    (shipment && shipment.id) ||
      order?.inpost_shipment_id ||
      (shipment && shipment.trackingNumber) ||
      order?.tracking_number ||
      order?.id ||
      ""
  );
}

const TIME_ZONE = "Europe/Warsaw";
const TYPE = "calendar";
const WEEKDAYS = ["Pn", "Wt", "Śr", "Cz", "Pt", "So", "Nd"];

function warsawParts(value = new Date()) {
  const date = value instanceof Date ? value : new Date(value);
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(date);
  const pick = (type) => parts.find((part) => part.type === type).value;
  const year = Number(pick("year"));
  const month = Number(pick("month"));
  const day = Number(pick("day"));
  return {
    year,
    month,
    day,
    key: `${pick("year")}-${pick("month")}-${pick("day")}`,
  };
}

function warsawDayKey(value = new Date()) {
  return warsawParts(value).key;
}

const amsterdamParts = warsawParts;
const amsterdamDayKey = warsawDayKey;

function monthKey(year, month) {
  return `${year}-${String(month).padStart(2, "0")}`;
}

function parseMonthQuery(value, now = new Date()) {
  const match = String(value || "").match(/^(\d{4})-(\d{2})$/);
  if (match) {
    const year = Number(match[1]);
    const month = Number(match[2]);
    if (month >= 1 && month <= 12) return { year, month };
  }
  const today = amsterdamParts(now);
  return { year: today.year, month: today.month };
}

function shiftMonth(year, month, delta) {
  const date = new Date(Date.UTC(year, month - 1 + delta, 1));
  return { year: date.getUTCFullYear(), month: date.getUTCMonth() + 1 };
}

function weekdayIndex(year, month, day) {
  const noonUtc = new Date(`${monthKey(year, month)}-${String(day).padStart(2, "0")}T12:00:00Z`);
  const name = new Intl.DateTimeFormat("en-US", { timeZone: TIME_ZONE, weekday: "short" }).format(noonUtc);
  return { Sun: 6, Mon: 0, Tue: 1, Wed: 2, Thu: 3, Fri: 4, Sat: 5 }[name];
}

function daysInMonth(year, month) {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function buildMonthGrid(year, month, eventsByDay = {}, todayKey = amsterdamDayKey()) {
  const pad = weekdayIndex(year, month, 1);
  const total = daysInMonth(year, month);
  const cells = [];
  for (let i = 0; i < pad; i += 1) cells.push({ empty: true });
  for (let day = 1; day <= total; day += 1) {
    const key = `${monthKey(year, month)}-${String(day).padStart(2, "0")}`;
    cells.push({
      empty: false,
      day,
      key,
      today: key === todayKey,
      events: eventsByDay[key] || [],
    });
  }
  while (cells.length % 7) cells.push({ empty: true });
  return cells;
}

function monthTitle(year, month) {
  const label = new Intl.DateTimeFormat("pl-PL", {
    timeZone: TIME_ZONE,
    month: "long",
    year: "numeric",
  }).format(new Date(`${monthKey(year, month)}-15T12:00:00Z`));
  return label.charAt(0).toUpperCase() + label.slice(1);
}

function calendarEntryForShipment(order, shipment, createdAt = new Date()) {
  const orderNumber = order.order_number || order.id;
  const key = shipmentKey(order, shipment);
  return {
    type: TYPE,
    title: `Wyślij paczkę dzisiaj: ${orderNumber}`,
    body: key ? `Przesyłka ${key}.` : `Zamówienie ${orderNumber}.`,
    link: orderLink(order.id),
    created_at: createdAt instanceof Date ? createdAt.toISOString() : createdAt,
  };
}

function alreadyRecorded(order, shipment, rows) {
  const link = orderLink(order.id);
  const key = shipmentKey(order, shipment);
  return (rows || []).some((row) => {
    if (String(row.type || "") !== TYPE) return false;
    if (String(row.link || "") !== link) return false;
    if (!key) return true;
    return String(row.body || "").includes(key);
  });
}

function groupEventsByDay(rows) {
  const eventsByDay = {};
  for (const row of rows || []) {
    const key = amsterdamDayKey(row.created_at);
    if (!eventsByDay[key]) eventsByDay[key] = [];
    eventsByDay[key].push({
      id: row.id,
      title: row.title,
      href: row.link && String(row.link).startsWith("/") ? row.link : `${ADMIN_PREFIX}/kalendarz`,
      day: key,
    });
  }
  return eventsByDay;
}

async function recordShipmentCalendarEntry(supabase, orderId, shipment, createdAt = new Date()) {
  if (!orderId) return { inserted: false, skipped: "no-order" };

  const { data: order, error: orderError } = await supabase
    .from("book_orders")
    .select("id, order_number, status, inpost_shipment_id, tracking_number")
    .eq("id", orderId)
    .maybeSingle();
  if (orderError) throw orderError;
  if (!order) return { inserted: false, skipped: "missing-order" };
  if (order.status === "shipped" || order.status === "canceled") {
    return { inserted: false, skipped: order.status };
  }

  const link = orderLink(order.id);
  const { data: existing, error: listError } = await supabase
    .from("notifications")
    .select("id, type, body, link")
    .eq("type", TYPE)
    .eq("link", link)
    .limit(20);
  if (listError) throw listError;
  if (alreadyRecorded(order, shipment, existing)) {
    return { inserted: false, skipped: "exists" };
  }

  const row = calendarEntryForShipment(order, shipment, createdAt);
  const { error: insertError } = await supabase.from("notifications").insert(row);
  if (insertError) throw insertError;
  return { inserted: true, entry: row, day: amsterdamDayKey(row.created_at) };
}

async function listCalendarMonth(supabase, year, month) {
  const start = new Date(Date.UTC(year, month - 1, 1) - 36 * 3600 * 1000).toISOString();
  const end = new Date(Date.UTC(year, month, 1) + 36 * 3600 * 1000).toISOString();
  const { data, error } = await supabase
    .from("notifications")
    .select("id, type, title, body, link, created_at")
    .eq("type", TYPE)
    .gte("created_at", start)
    .lt("created_at", end)
    .order("created_at", { ascending: true })
    .limit(500);
  if (error) throw error;
  const prefix = monthKey(year, month);
  const rows = (data || []).filter((row) => amsterdamDayKey(row.created_at).startsWith(prefix));
  return { rows, eventsByDay: groupEventsByDay(rows) };
}

module.exports = {
  TIME_ZONE,
  TYPE,
  WEEKDAYS,
  warsawDayKey,
  warsawParts,
  amsterdamDayKey,
  amsterdamParts,
  parseMonthQuery,
  shiftMonth,
  monthKey,
  monthTitle,
  buildMonthGrid,
  calendarEntryForShipment,
  alreadyRecorded,
  groupEventsByDay,
  recordShipmentCalendarEntry,
  listCalendarMonth,
};
