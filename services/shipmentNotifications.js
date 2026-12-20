// services/shipmentNotifications.js — powiadomienie w panelu po utworzeniu przesyłki InPost.
const { ADMIN_PREFIX } = require("../middleware/auth");
const { recordShipmentCalendarEntry } = require("./panelCalendar");

const TYPE = "shipping";

function orderLink(orderId) {
  return `${ADMIN_PREFIX}/platnosci/ksiazki/${orderId}`;
}

function personName(order) {
  const name = [order?.name, order?.surname].filter(Boolean).join(" ").trim();
  return name || order?.email || "Klient";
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

function notificationForShipment(order, shipment) {
  const orderNumber = order.order_number || order.id;
  const key = shipmentKey(order, shipment);
  const tracking =
    (shipment && shipment.trackingNumber) || order.tracking_number || "";
  const parts = [
    `${personName(order)} · zamówienie ${orderNumber}`,
    "Wyślij paczkę dzisiaj.",
  ];
  if (tracking) parts.push(`Numer: ${tracking}.`);
  if (key) parts.push(`Przesyłka ${key}.`);
  return {
    type: TYPE,
    title: `Wyślij paczkę dzisiaj: ${orderNumber}`,
    body: parts.join(" "),
    link: orderLink(order.id),
  };
}

function alreadyNotified(order, shipment, notifications) {
  const link = orderLink(order.id);
  const key = shipmentKey(order, shipment);
  return (notifications || []).some((row) => {
    if (String(row.type || "") !== TYPE) return false;
    if (String(row.link || "") !== link) return false;
    if (!key) return true;
    return String(row.body || "").includes(key);
  });
}

async function notifyShipmentCreated(supabase, orderId, shipment) {
  if (!orderId) return { inserted: false, skipped: "no-order" };

  const { data: order, error: orderError } = await supabase
    .from("book_orders")
    .select("id, order_number, name, surname, email, status, inpost_shipment_id, tracking_number")
    .eq("id", orderId)
    .maybeSingle();
  if (orderError) throw orderError;
  if (!order) return { inserted: false, skipped: "missing-order" };
  if (order.status === "shipped" || order.status === "canceled") {
    return { inserted: false, skipped: order.status };
  }

  try {
    await recordShipmentCalendarEntry(supabase, order.id, shipment);
  } catch (calendarError) {
    console.error("[notifyShipmentCreated] kalendarz:", calendarError.message);
  }

  const link = orderLink(order.id);
  const { data: existing, error: listError } = await supabase
    .from("notifications")
    .select("id, type, body, link")
    .eq("type", TYPE)
    .eq("link", link)
    .limit(20);
  if (listError) throw listError;
  if (alreadyNotified(order, shipment, existing)) {
    return { inserted: false, skipped: "exists" };
  }

  const row = notificationForShipment(order, shipment);
  const { error: insertError } = await supabase.from("notifications").insert(row);
  if (insertError) throw insertError;
  return { inserted: true, notification: row };
}

module.exports = {
  TYPE,
  orderLink,
  shipmentKey,
  notificationForShipment,
  alreadyNotified,
  notifyShipmentCreated,
};
