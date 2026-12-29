const crypto = require("crypto");
const supabase = require("../config/supabase");
const inpost = require("./inpost");
const {
  sendLabelReadyEmail,
  sendShipmentSentEmail,
  SHIPMENT_NOTICE_EMAIL,
} = require("./mailer");
const { ADMIN_PREFIX } = require("../middleware/auth");
const { notifyShipmentCreated } = require("./shipmentNotifications");

const PANEL_URL = process.env.PANEL_URL || "https://panel.ceea.org.pl";
const MIN_INTERNAL_SECRET_LEN = 32;

function timingSafeEqualString(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || !a || !b) return false;
  const ha = crypto.createHash("sha256").update(a).digest();
  const hb = crypto.createHash("sha256").update(b).digest();
  return crypto.timingSafeEqual(ha, hb);
}

function resolveInternalShipmentSecret() {
  const dedicated = String(process.env.BOOK_ORDER_INTERNAL_SECRET || "").trim();
  if (dedicated) {
    return { secret: dedicated, minLen: MIN_INTERNAL_SECRET_LEN, source: "BOOK_ORDER_INTERNAL_SECRET" };
  }
  const legacy = String(process.env.CEEA_ADMIN_KEY || "").trim();
  if (legacy) {
    return { secret: legacy, minLen: 16, source: "CEEA_ADMIN_KEY" };
  }
  return { secret: "", minLen: MIN_INTERNAL_SECRET_LEN, source: null };
}

const SHIPMENT_CREATING_STATUS = "creating";
const SHIPMENT_LOCK_TTL_MS = 2 * 60 * 1000;
const inFlightShipmentLocks = new Map();

function autoParcelSize(order) {
  const count = (Array.isArray(order.items) ? order.items : []).reduce(
    (s, it) => s + (Number(it.qty) || Number(it.quantity) || 1),
    0
  );
  return count <= 2 ? "small" : count <= 5 ? "medium" : "large";
}

function deliveryKindOf(order) {
  const m = String(order.delivery_method || "").toLowerCase();
  if (m.includes("paczkomat") || m.includes("inpost") || m.includes("parcel"))
    return "parcel_locker";
  if (m.includes("kurier") || m.includes("courier")) return "courier";
  return "other";
}

function shipmentIdOf(order) {
  if (order.inpost_shipment_id) return order.inpost_shipment_id;
  if (order.tracking_number && /^\d+$/.test(String(order.tracking_number)))
    return Number(order.tracking_number);
  return null;
}

async function saveShipmentToOrder(orderId, shipment, size, client = supabase) {
  const parcelSize = shipment.size || size;
  const patch = {
    inpost_shipment_id: shipment.id,
    tracking_number: shipment.trackingNumber
      ? String(shipment.trackingNumber)
      : null,
    inpost_status: shipment.status || null,
    inpost_status_at: new Date().toISOString(),
  };
  if (parcelSize) patch.parcel_size = parcelSize;
  const { error } = await client.from("book_orders").update(patch).eq("id", orderId);
  if (error) {
    console.error(
      `[saveShipmentToOrder] Błąd zapisu przesyłki ${shipment.id} dla zamówienia ${orderId}:`,
      error.message
    );
    throw new Error(
      `Przesyłka InPost (ID ${shipment.id}) została utworzona, ale nie udało się zapisać jej w bazie: ${error.message}`
    );
  }
  try {
    await notifyShipmentCreated(client, orderId, shipment);
  } catch (notifyErr) {
    console.error("[saveShipmentToOrder] powiadomienie:", notifyErr.message);
  }
}

async function clearShipmentFromOrder(orderId, client = supabase) {
  const { error } = await client
    .from("book_orders")
    .update({
      inpost_shipment_id: null,
      tracking_number: null,
      inpost_status: null,
      inpost_status_at: null,
      parcel_size: null,
      shipped_at: null,
    })
    .eq("id", orderId);
  if (error) {
    console.error(
      `[clearShipmentFromOrder] Błąd czyszczenia przesyłki dla zamówienia ${orderId}:`,
      error.message
    );
    throw new Error("Błąd czyszczenia danych przesyłki w bazie: " + error.message);
  }
}

async function claimShipmentLockInDb(client, orderId, nowMs) {
  const claimAtIso = new Date(nowMs).toISOString();
  const staleBeforeIso = new Date(nowMs - SHIPMENT_LOCK_TTL_MS).toISOString();
  const { data: claimed, error } = await client
    .from("book_orders")
    .update({
      inpost_status: SHIPMENT_CREATING_STATUS,
      inpost_status_at: claimAtIso,
    })
    .eq("id", orderId)
    .is("inpost_shipment_id", null)
    .is("tracking_number", null)
    .or(
      `inpost_status.is.null,inpost_status.neq.${SHIPMENT_CREATING_STATUS},inpost_status_at.is.null,inpost_status_at.lt.${staleBeforeIso}`
    )
    .select("id")
    .maybeSingle();

  if (error) {
    console.error(
      `[claimShipmentLockInDb] Błąd blokady przesyłki dla zamówienia ${orderId}:`,
      error.message
    );
    throw new Error("Błąd blokady tworzenia przesyłki w bazie: " + error.message);
  }
  return { claimed: Boolean(claimed), claimAtIso };
}

async function releaseShipmentLockInDb(client, orderId) {
  const { error } = await client
    .from("book_orders")
    .update({
      inpost_status: null,
      inpost_status_at: null,
    })
    .eq("id", orderId)
    .eq("inpost_status", SHIPMENT_CREATING_STATUS)
    .is("inpost_shipment_id", null);

  if (error) {
    console.error(
      `[releaseShipmentLockInDb] Nie udało się zwolnić blokady przesyłki dla zamówienia ${orderId}:`,
      error.message
    );
  }
}

/**
 * Oznacza opłacone zamówienie jako wysłane i wysyła klientowi mail o przesyłce.
 * Mail idzie tylko od wywołania, które faktycznie zmieniło status paid → shipped,
 * więc równoległe lub ponowne wywołania nie wyślą go drugi raz.
 * @returns {Promise<{ shipped: boolean, mail: 'sent'|'failed'|'no-address'|null }>}
 */
async function markShippedAndNotify(client, orderId) {
  const { data: order, error } = await client
    .from("book_orders")
    .update({ status: "shipped", shipped_at: new Date().toISOString() })
    .eq("id", orderId)
    .eq("status", "paid")
    .select("*")
    .maybeSingle();
  if (error) {
    console.error(`[markShippedAndNotify] Błąd zapisu statusu wysyłki zamówienia ${orderId}:`, error.message);
    throw new Error("Błąd zapisu statusu wysyłki: " + error.message);
  }
  if (!order) return { shipped: false, mail: null };
  if (!order.email) return { shipped: true, mail: "no-address" };
  const sent = await trySendMail("wysyłka zamówienia", () => sendShipmentSentEmail(order.email, order));
  return { shipped: true, mail: sent ? "sent" : "failed" };
}

/** Przesyłka już istnieje w InPost, więc błąd oznaczenia nie może wyglądać jak błąd jej utworzenia. */
async function completeShipment(client, orderId, shipment) {
  if (["canceled", "rejected"].includes(shipment.status)) return { shipped: false, mail: null };
  try {
    return await markShippedAndNotify(client, orderId);
  } catch {
    return { shipped: false, mail: null };
  }
}

function deliveryMsg(delivery) {
  if (!delivery?.shipped) {
    return " UWAGA: zamówienie nie zostało oznaczone jako wysłane, a klient nie dostał maila. Sprawdź szczegóły zamówienia.";
  }
  const mail = {
    sent: "klient dostał mail.",
    failed: "ale mail do klienta nie wyszedł.",
    "no-address": "ale klient nie ma adresu e-mail.",
  }[delivery.mail];
  return ` Zamówienie jest oznaczone jako wysłane, ${mail}`;
}

async function autoCreateShipment(order, deps = {}) {
  const db = deps.supabase || supabase;
  const inpostApi = deps.inpost || inpost;
  const now = deps.now || (() => Date.now());
  const notifyCreated = deps.notifyShipmentCreated || notifyShipmentCreated;
  const lockKey = String(order.id);

  if (inFlightShipmentLocks.has(lockKey)) {
    return { skipped: "in-progress" };
  }
  inFlightShipmentLocks.set(lockKey, true);

  try {
    const { data: fresh, error: freshErr } = await db
      .from("book_orders")
      .select("*")
      .eq("id", order.id)
      .maybeSingle();
    if (freshErr) {
      console.error(`[autoCreateShipment] Błąd odczytu zamówienia ${order.id}:`, freshErr.message);
      throw freshErr;
    }
    const current = fresh || order;

    if (shipmentIdOf(current) || current.tracking_number) {
      try {
        await notifyCreated(db, current.id, {
          id: shipmentIdOf(current),
          trackingNumber: current.tracking_number,
        });
      } catch (error) {
        console.error("[autoCreateShipment] powiadomienie:", error.message);
      }
      return { skipped: "exists" };
    }
    if (!deps.inpost && (!process.env.INPOST_API_TOKEN || !process.env.INPOST_ORG_ID)) {
      return { skipped: "no-config" };
    }

    const kind = deliveryKindOf(current);
    const size = autoParcelSize(current);
    if (kind !== "parcel_locker" && kind !== "courier") {
      return { skipped: "other-delivery" };
    }

    const { claimed } = await claimShipmentLockInDb(db, current.id, now());
    if (!claimed) {
      const { data: latest } = await db
        .from("book_orders")
        .select("id, inpost_shipment_id, tracking_number, inpost_status")
        .eq("id", current.id)
        .maybeSingle();
      if (latest && (shipmentIdOf(latest) || latest.tracking_number)) {
        return { skipped: "exists" };
      }
      return { skipped: "in-progress" };
    }

    let shipment = null;
    try {
      if (kind === "parcel_locker") {
        shipment = await inpostApi.createLockerShipment(current, size);
      } else {
        shipment = await inpostApi.createCourierShipment(current, size);
      }
      if (!shipment || !shipment.id) {
        throw new Error("InPost nie zwrócił identyfikatora utworzonej przesyłki.");
      }
    } catch (createErr) {
      await releaseShipmentLockInDb(db, current.id);
      throw createErr;
    }

    await saveShipmentToOrder(current.id, shipment, size, db);

    try {
      const ready = await inpostApi.waitUntilLabelReady(shipment.id);
      if (
        ready &&
        (ready.trackingNumber !== shipment.trackingNumber ||
          ready.status !== shipment.status)
      ) {
        shipment = {
          ...shipment,
          status: ready.status || shipment.status,
          trackingNumber: ready.trackingNumber || shipment.trackingNumber,
        };
        await saveShipmentToOrder(current.id, shipment, size, db);
      }
    } catch (e) {
      console.error("[autoCreateShipment] waitUntilLabelReady:", e.message);
    }

    return { shipment, delivery: await completeShipment(db, current.id, shipment) };
  } finally {
    inFlightShipmentLocks.delete(lockKey);
  }
}

async function createManualShipment(
  client,
  orderId,
  { size, sendingMethod = "dispatch_order", inpostClient = inpost, now = () => Date.now() } = {}
) {
  const lockKey = String(orderId);
  if (inFlightShipmentLocks.has(lockKey)) {
    throw new Error("Tworzenie przesyłki InPost dla tego zamówienia jest już w toku — odśwież stronę za chwilę.");
  }
  inFlightShipmentLocks.set(lockKey, true);

  try {
    const { data: order, error } = await client
      .from("book_orders")
      .select("*")
      .eq("id", orderId)
      .single();
    if (error || !order) throw new Error("Nie znaleziono zamówienia");
    if (shipmentIdOf(order) || order.tracking_number) {
      throw new Error(
        "Przesyłka już utworzona" + (order.tracking_number ? ` (numer: ${order.tracking_number})` : "")
      );
    }
    if (order.status !== "paid") {
      throw new Error("Zamówienie nie jest opłacone — najpierw oznacz płatność.");
    }

    const parcelSize = size || autoParcelSize(order);
    const kind = deliveryKindOf(order);
    if (kind !== "courier" && kind !== "parcel_locker") {
      throw new Error(
        `Nieznana metoda dostawy „${order.delivery_method}” — utwórz przesyłkę bezpośrednio w Managerze InPost.`
      );
    }

    const { claimed } = await claimShipmentLockInDb(client, order.id, now());
    if (!claimed) {
      const { data: latest } = await client
        .from("book_orders")
        .select("id, inpost_shipment_id, tracking_number")
        .eq("id", order.id)
        .maybeSingle();
      if (latest && (shipmentIdOf(latest) || latest.tracking_number)) {
        throw new Error(
          "Przesyłka już utworzona" + (latest.tracking_number ? ` (numer: ${latest.tracking_number})` : "")
        );
      }
      throw new Error("Tworzenie przesyłki InPost dla tego zamówienia jest już w toku — odśwież stronę za chwilę.");
    }

    let shipment = null;
    try {
      if (kind === "courier") {
        shipment = await inpostClient.createCourierShipment(order, parcelSize, sendingMethod);
      } else {
        shipment = await inpostClient.createLockerShipment(order, parcelSize);
      }
      if (!shipment || !shipment.id) {
        throw new Error("InPost nie zwrócił identyfikatora utworzonej przesyłki.");
      }
    } catch (createErr) {
      await releaseShipmentLockInDb(client, order.id);
      throw createErr;
    }

    await saveShipmentToOrder(order.id, shipment, parcelSize, client);
    try {
      const ready = await inpostClient.waitUntilLabelReady(shipment.id);
      if (ready && (ready.trackingNumber || ready.status)) {
        shipment = {
          ...shipment,
          status: ready.status || shipment.status,
          trackingNumber: ready.trackingNumber || shipment.trackingNumber,
        };
        await saveShipmentToOrder(order.id, shipment, parcelSize, client);
      }
    } catch (e) {
      console.error("[createManualShipment] waitUntilLabelReady:", e.message);
    }

    return { order, shipment, delivery: await completeShipment(client, order.id, shipment) };
  } finally {
    inFlightShipmentLocks.delete(lockKey);
  }
}

async function trySendMail(label, fn) {
  try {
    await fn();
    return true;
  } catch (e) {
    console.error(`[platnosci] mail „${label}” nie wyszedł:`, e.message);
    return false;
  }
}

async function notifyLabelReady(order, shipment) {
  const tracking =
    (shipment && shipment.trackingNumber) || order.tracking_number || "";
  const status =
    (shipment && shipment.status) || order.inpost_status || "";
  return trySendMail("etykieta gotowa (Natalia)", () =>
    sendLabelReadyEmail(SHIPMENT_NOTICE_EMAIL, order, {
      trackingNumber: tracking ? String(tracking) : "",
      inpostStatus: status || "",
      panelUrl: `${PANEL_URL}${ADMIN_PREFIX}/platnosci/ksiazki/${order.id}`,
    })
  );
}

async function ensureShipmentAfterPaid(order, deps = {}) {
  const auto = await autoCreateShipment(order, deps);
  if (auto.shipment) {
    const notify = deps.notifyLabelReady || notifyLabelReady;
    await notify(order, auto.shipment);
  }
  return auto;
}

/**
 * Przelew księguje się tylko ręcznie („Zaksięguj wpłatę”), a backend woła potem ensure-shipment
 * tak samo jak po Tpay. Reguła jak w backendzie (bookOrder.js): wszystko poza "tpay" to przelew.
 */
function isTransferOrder(order) {
  return order.payload?.paymentMethod !== "tpay";
}

function shipMsgFromAuto(auto) {
  if (auto.shipment) {
    const created = auto.shipment.trackingNumber
      ? ` Przesyłka InPost utworzona (nr ${auto.shipment.trackingNumber}) — etykieta PDF dostępna w szczegółach.`
      : " Przesyłka InPost utworzona — etykieta PDF w szczegółach (numer śledzenia może dojść za chwilę).";
    return created + deliveryMsg(auto.delivery);
  }
  if (auto.skipped === "exists") {
    return " Przesyłka InPost już istnieje dla tego zamówienia.";
  }
  if (auto.skipped === "in-progress") {
    return " Tworzenie przesyłki InPost jest już w toku dla tego zamówienia.";
  }
  if (auto.skipped === "no-config") {
    return " UWAGA: brak INPOST_API_TOKEN / INPOST_ORG_ID — przesyłki nie utworzono. Uzupełnij env i utwórz przesyłkę ręcznie ze szczegółów.";
  }
  if (auto.skipped === "other-delivery") {
    return " Nietypowa metoda dostawy — przesyłkę utwórz ręcznie w Managerze InPost.";
  }
  return "";
}

async function ensureShipmentHandler(req, res) {
  try {
    const { secret, minLen } = resolveInternalShipmentSecret();
    if (!secret || secret.length < minLen) {
      return res.status(503).json({ error: "Internal endpoint not configured" });
    }
    const provided = req.get("x-internal-secret") || req.get("x-admin-key") || "";
    if (!timingSafeEqualString(provided, secret)) {
      return res.status(401).json({ error: "Unauthorized" });
    }

    const rawOrderId = req.body?.orderId ?? req.body?.id ?? null;
    const rawOrderNumber = req.body?.orderNumber ?? null;
    const orderId =
      typeof rawOrderId === "string" || typeof rawOrderId === "number"
        ? String(rawOrderId).trim()
        : null;
    const orderNumber =
      typeof rawOrderNumber === "string" ? rawOrderNumber.trim() : null;
    if (!orderId && !orderNumber) {
      return res.status(400).json({ error: "Podaj orderId albo orderNumber" });
    }

    let q = supabase.from("book_orders").select("*");
    if (orderId) q = q.eq("id", orderId);
    else q = q.eq("order_number", orderNumber);
    const { data: order, error } = await q.maybeSingle();
    if (error) throw error;
    if (!order) return res.status(404).json({ error: "Nie znaleziono zamówienia" });
    if (order.status !== "paid" && order.status !== "shipped") {
      return res.status(409).json({
        error: `Zamówienie ma status „${order.status}” — oczekiwano paid`,
        status: order.status,
      });
    }

    const auto = isTransferOrder(order)
      ? await autoCreateShipment(order)
      : await ensureShipmentAfterPaid(order);
    return res.json({
      ok: true,
      orderId: order.id,
      orderNumber: order.order_number,
      skipped: auto.skipped || null,
      shipmentId: auto.shipment?.id || shipmentIdOf(order) || null,
      trackingNumber:
        auto.shipment?.trackingNumber || order.tracking_number || null,
    });
  } catch (err) {
    console.error("[ensure-shipment]", err?.stack || err?.message || err);
    return res.status(500).json({ error: "Internal server error" });
  }
}

const BOOK_VAT_RATE = 5;

function splitGross(grossAmount, vatRate) {
  const gross = +(+grossAmount).toFixed(2);
  const net = +(gross / (1 + vatRate / 100)).toFixed(2);
  return { net, vat: +(gross - net).toFixed(2), gross };
}

function bookInvoiceItems(order) {
  const amount = Number(order.amount) || 0;
  const src = Array.isArray(order.items) ? order.items : [];
  const lines = [];

  for (const it of src) {
    const qty = Number(it.qty || it.quantity) || 1;
    const unitGross = Number(it.price);
    if (!unitGross || unitGross <= 0) continue;
    const { net, vat, gross } = splitGross(unitGross * qty, BOOK_VAT_RATE);
    lines.push({
      name: it.title || it.name || "Książka",
      quantity: qty,
      unit: "szt.",
      net_price: net,
      vat_rate: BOOK_VAT_RATE,
      vat_amount: vat,
      gross_price: gross,
    });
  }

  if (!lines.length) {
    const { net, vat, gross } = splitGross(amount, BOOK_VAT_RATE);
    return [
      {
        name: `Zamówienie książek ${order.order_number || ""}`.trim(),
        quantity: 1,
        unit: "szt.",
        net_price: net,
        vat_rate: BOOK_VAT_RATE,
        vat_amount: vat,
        gross_price: gross,
      },
    ];
  }

  const sum = +lines.reduce((s, l) => s + l.gross_price, 0).toFixed(2);
  const diff = +(amount - sum).toFixed(2);
  if (Math.abs(diff) >= 0.01) {
    const d = splitGross(diff, BOOK_VAT_RATE);
    lines.push({
      name: "Koszt dostawy",
      quantity: 1,
      unit: "szt.",
      net_price: d.net,
      vat_rate: BOOK_VAT_RATE,
      vat_amount: d.vat,
      gross_price: d.gross,
    });
  }
  return lines;
}

function bookInvoiceDefaults(order) {
  return {
    name: (order.invoice_name || `${order.name || ""} ${order.surname || ""}`.trim()).trim(),
    address: [
      [order.invoice_street, order.invoice_number_home].filter(Boolean).join(" "),
      [order.invoice_postcode, order.invoice_city].filter(Boolean).join(" "),
    ]
      .filter(Boolean)
      .join("\n"),
    nip: order.invoice_nip || "",
  };
}

module.exports = {
  ensureShipmentHandler,
  helpers: {
    autoParcelSize,
    deliveryKindOf,
    shipmentIdOf,
    saveShipmentToOrder,
    clearShipmentFromOrder,
    claimShipmentLockInDb,
    releaseShipmentLockInDb,
    autoCreateShipment,
    createManualShipment,
    markShippedAndNotify,
    deliveryMsg,
    trySendMail,
    notifyLabelReady,
    ensureShipmentAfterPaid,
    shipMsgFromAuto,
    bookInvoiceItems,
    bookInvoiceDefaults,
    timingSafeEqualString,
    resolveInternalShipmentSecret,
    SHIPMENT_CREATING_STATUS,
    SHIPMENT_LOCK_TTL_MS,
  },
};
