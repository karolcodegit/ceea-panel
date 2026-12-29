const inpost = require("../../../services/inpost");
const mailer = require("../../../services/mailer");
const { generateInvoiceNumber, insertInvoiceWithNumber, generateInvoicePDF } = require("../../../services/payments");
const { helpers: ops } = require("../../../services/bookOrderOps");
const { payloadFieldLabel } = require("../view-helpers");
const transferConfirmations = require("../../../services/agent/transferConfirmations");

async function insertInvoiceRecord(supabase, buildRow) {
  if (typeof insertInvoiceWithNumber === "function") {
    return insertInvoiceWithNumber(supabase, buildRow);
  }
  const number = await generateInvoiceNumber(supabase);
  const { data: invoice, error } = await supabase
    .from("invoices")
    .insert(buildRow(number))
    .select()
    .single();
  if (error) throw error;
  return invoice;
}

const CEEA_API = process.env.CEEA_API_URL;
const CEEA_ADMIN_KEY = process.env.CEEA_ADMIN_KEY;
const ORG_EMAIL = process.env.ORG_EMAIL || "sekretariat@ceea.org.pl";
const PANEL_URL = process.env.PANEL_URL || "https://panel.ceea.org.pl";
const BOOK_VAT_RATE = 5;

async function apiPost(path, body) {
  const response = await fetch(`${CEEA_API}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-admin-key": CEEA_ADMIN_KEY },
    body: JSON.stringify(body),
  });
  const json = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(json.error || "Błąd serwisu płatności");
  return json;
}

function needsInvoice(payment) {
  const p = payment?.payload || {};
  return Boolean(p.wantsInvoice === true || p.wantsInvoice === "true" || p.InvoiceName || p.invoiceName || p.InvoiceNip || p.invoiceNip);
}

async function getCourseInvoice(supabase, payment) {
  if (payment.invoice_id) {
    const { data } = await supabase.from("invoices").select("*").eq("id", payment.invoice_id).maybeSingle();
    if (data) return data;
  }
  const { data } = await supabase
    .from("invoices")
    .select("*")
    .eq("payment_id", payment.id)
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  return data || null;
}

async function listPayments(supabase, { type = "all", status = "all", courseId = "", q = "" } = {}) {
  const coursesResult = await supabase
    .from("courses")
    .select("course_id, title, is_active, start_date")
    .order("start_date", { ascending: false });
  if (coursesResult.error) throw coursesResult.error;

  const [paymentsResult, ordersResult] = await Promise.all([
    type === "books" ? { data: [], error: null } : supabase
      .from("payments")
      .select("*, invoices!payments_invoice_id_fkey(*), users(name, surname, email, phone), courses(title)")
      .order("created_at", { ascending: false })
      .limit(300),
    type === "courses" ? { data: [], error: null } : supabase
      .from("book_orders")
      .select("*")
      .order("created_at", { ascending: false })
      .limit(300),
  ]);
  if (paymentsResult.error) throw paymentsResult.error;
  if (ordersResult.error) throw ordersResult.error;

  let payments = paymentsResult.data || [];
  let orders = ordersResult.data || [];
  const query = q.trim().toLowerCase();

  if (status !== "all") {
    payments = payments.filter((payment) => payment.status === status);
    orders = orders.filter((order) => order.status === status);
  }
  if (courseId) payments = payments.filter((payment) => String(payment.course_id) === String(courseId));
  if (query) {
    payments = payments.filter((payment) => {
      const user = payment.users || {};
      return [user.name, user.surname, user.email, payment.order_number, payment.courses?.title]
        .filter(Boolean)
        .join(" ")
        .toLowerCase()
        .includes(query);
    });
    orders = orders.filter((order) =>
      [order.name, order.surname, order.email, order.order_number]
        .filter(Boolean)
        .join(" ")
        .toLowerCase()
        .includes(query)
    );
  }

  const missingInvoicePayments = payments.filter((payment) => !payment.invoices);
  if (missingInvoicePayments.length) {
    const { data: extraInvoices } = await supabase
      .from("invoices")
      .select("*")
      .in("payment_id", missingInvoicePayments.map((payment) => payment.id));
    const byPayment = new Map((extraInvoices || []).map((invoice) => [invoice.payment_id, invoice]));
    payments = payments.map((payment) => ({ ...payment, invoices: payment.invoices || byPayment.get(payment.id) || null }));
  }

  return {
    courses: coursesResult.data || [],
    payments,
    orders,
    summary: {
      paymentsCount: payments.length,
      ordersCount: orders.length,
      awaiting: payments.filter((payment) => payment.status !== "paid").length + orders.filter((order) => !["paid", "shipped", "completed"].includes(order.status)).length,
      paidRevenue: payments.filter((payment) => payment.status === "paid").reduce((sum, payment) => sum + (Number(payment.amount) || 0), 0) +
        orders.filter((order) => ["paid", "shipped", "completed"].includes(order.status)).reduce((sum, order) => sum + (Number(order.amount) || 0), 0),
    },
  };
}

/** Only bank-transfer awaiting rows (courses + books). */
async function listAwaitingTransfers(supabase, { type = "all", q = "" } = {}) {
  const status = "awaiting_transfer";
  const wantCourses = type !== "books";
  const wantBooks = type !== "courses";
  const search = String(q || "").trim().toLowerCase();
  const [paymentsResult, ordersResult] = await Promise.all([
    wantCourses
      ? supabase
          .from("payments")
          .select("id, order_number, amount, status, method, created_at, users(name, surname, email), courses(title)")
          .eq("status", status)
          .order("created_at", { ascending: true })
          .limit(300)
      : Promise.resolve({ data: [], error: null }),
    wantBooks
      ? supabase
          .from("book_orders")
          .select("id, order_number, name, surname, email, amount, status, created_at")
          .eq("status", status)
          .order("created_at", { ascending: true })
          .limit(300)
      : Promise.resolve({ data: [], error: null }),
  ]);
  if (paymentsResult.error) throw paymentsResult.error;
  if (ordersResult.error) throw ordersResult.error;

  let courses = (paymentsResult.data || []).map((payment) => ({
    kind: "course",
    id: payment.id,
    name: [payment.users?.name, payment.users?.surname].filter(Boolean).join(" ") || payment.users?.email || "—",
    email: payment.users?.email || "",
    detail: payment.courses?.title || "Kurs",
    orderNumber: payment.order_number || payment.id,
    amount: Number(payment.amount) || 0,
    status: payment.status,
    method: payment.method || "",
    createdAt: payment.created_at,
    href: `/platnosci/kursy/${payment.id}`,
    markPaidAction: `/platnosci/${payment.id}/zaplacono`,
    cancelAction: `/platnosci/${payment.id}/anuluj`,
  }));
  let books = (ordersResult.data || []).map((order) => ({
    kind: "book",
    id: order.id,
    name: [order.name, order.surname].filter(Boolean).join(" ") || order.email || "—",
    email: order.email || "",
    detail: "Zamówienie książek",
    orderNumber: order.order_number || order.id,
    amount: Number(order.amount) || 0,
    status: order.status,
    method: "",
    createdAt: order.created_at,
    href: `/platnosci/ksiazki/${order.id}`,
    markPaidAction: `/platnosci/ksiazki/${order.id}/zaplacono`,
    cancelAction: `/platnosci/ksiazki/${order.id}/anuluj`,
  }));
  if (search) {
    const matches = (item) =>
      [item.name, item.email, item.detail, item.orderNumber].filter(Boolean).join(" ").toLowerCase().includes(search);
    courses = courses.filter(matches);
    books = books.filter(matches);
  }
  const items = [...courses, ...books].sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt));
  const fromChat =
    (await transferConfirmations.listForOrders(supabase, items.map((item) => ({ orderKind: item.kind, id: item.id })))) || [];
  for (const item of items) {
    const own = fromChat.filter((row) => row.order_kind === item.kind && row.order_id === String(item.id));
    item.chatConfirmation = own.some((row) => row.kind === "confirmation" && row.status === "pending");
    item.chatReminder = own.some((row) => row.kind === "shipping_reminder");
  }
  return {
    items,
    summary: {
      count: items.length,
      amount: items.reduce((sum, item) => sum + item.amount, 0),
      coursesCount: courses.length,
      booksCount: books.length,
    },
  };
}

/** Paid book orders not yet marked shipped (status=paid, shipped_at null). */
async function listToShipOrders(supabase, { q = "", shipment = "all" } = {}) {
  const result = await supabase
    .from("book_orders")
    .select("id, order_number, name, surname, email, amount, status, items, created_at, delivery_method, inpost_shipment_id, tracking_number, inpost_status, shipped_at")
    .eq("status", "paid")
    .is("shipped_at", null)
    .order("created_at", { ascending: true })
    .limit(300);
  if (result.error) throw result.error;

  const search = String(q || "").trim().toLowerCase();
  let items = (result.data || []).map((order) => {
    const hasShipment = Boolean(order.inpost_shipment_id || order.tracking_number);
    const itemList = Array.isArray(order.items) ? order.items : [];
    const itemsLabel = itemList.length
      ? itemList.slice(0, 2).map((item) => item.title || item.name || "Książka").join(", ") + (itemList.length > 2 ? ` +${itemList.length - 2}` : "")
      : "Zamówienie książek";
    return {
      id: order.id,
      name: [order.name, order.surname].filter(Boolean).join(" ") || order.email || "—",
      email: order.email || "",
      orderNumber: order.order_number || order.id,
      detail: itemsLabel,
      amount: Number(order.amount) || 0,
      delivery: order.delivery_method || "—",
      hasShipment,
      shipmentState: hasShipment ? (order.inpost_status || "Przesyłka utworzona") : "Przesyłka do utworzenia",
      trackingNumber: order.tracking_number || "",
      createdAt: order.created_at,
      href: `/platnosci/ksiazki/${order.id}`,
      createAction: `/platnosci/ksiazki/${order.id}/wyslij`,
      markShippedAction: `/platnosci/ksiazki/${order.id}/wyslano`,
      labelHref: `/platnosci/ksiazki/${order.id}/etykieta`,
    };
  });

  if (shipment === "missing") items = items.filter((item) => !item.hasShipment);
  if (shipment === "ready") items = items.filter((item) => item.hasShipment);
  if (search) {
    items = items.filter((item) =>
      [item.name, item.email, item.orderNumber, item.detail, item.delivery, item.trackingNumber]
        .filter(Boolean)
        .join(" ")
        .toLowerCase()
        .includes(search)
    );
  }

  return {
    items,
    summary: {
      count: items.length,
      amount: items.reduce((sum, item) => sum + item.amount, 0),
      missingShipment: items.filter((item) => !item.hasShipment).length,
      readyToMark: items.filter((item) => item.hasShipment).length,
    },
  };
}

function parseNotes(notes) {
  const value = String(notes || "").trim();
  if (!value) return { text: "", meta: null };
  if (value.startsWith("{")) {
    try {
      const parsed = JSON.parse(value);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return { text: "", meta: parsed };
    } catch {}
  }
  return { text: value, meta: null };
}

async function getChatConfirmations(supabase, orderKind, id) {
  return (await transferConfirmations.listForOrders(supabase, [{ orderKind, id }], { admin: true })) || [];
}

async function getCoursePayment(supabase, id) {
  const { data, error } = await supabase
    .from("payments")
    .select("*, invoices!payments_invoice_id_fkey(*), users(name, surname, email, phone, created_at), courses(title, start_date)")
    .eq("id", id)
    .single();
  if (error) throw error;
  const invoice = await getCourseInvoice(supabase, data);
  let enrolled = null;
  if (data.user_id && data.course_id != null) {
    const { count } = await supabase
      .from("enrollments")
      .select("id", { count: "exact", head: true })
      .eq("user_id", data.user_id)
      .eq("course_id", data.course_id);
    enrolled = (count || 0) > 0;
  }
  const notesInfo = parseNotes(data.notes);
  const chatConfirmations = await getChatConfirmations(supabase, "course", data.id);
  return { chatConfirmations, payment: data, invoice, enrolled, needsInvoice: needsInvoice(data), adminNotes: notesInfo.text, notesMeta: notesInfo.meta };
}

async function getBookOrder(supabase, id) {
  const { data: order, error } = await supabase.from("book_orders").select("*").eq("id", id).single();
  if (error) throw error;
  const [{ data: history }, { data: invoice }] = await Promise.all([
    supabase.from("book_orders").select("id, order_number, created_at, amount, status").eq("email", order.email).neq("id", order.id).order("created_at", { ascending: false }).limit(10),
    supabase.from("invoices").select("*").eq("book_order_id", order.id).order("created_at", { ascending: false }).limit(1).maybeSingle(),
  ]);
  const chatConfirmations = await getChatConfirmations(supabase, "book", order.id);
  return { chatConfirmations, order, history: history || [], invoice: invoice || null };
}

async function createCourseInvoice(supabase, id, body) {
  const { payment, invoice: existingInvoice } = await getCoursePayment(supabase, id);
  if (payment.invoice_id || payment.invoices || existingInvoice) {
    throw new Error("Faktura jest już wystawiona dla tej płatności.");
  }
  const payload = payment.payload || {};
  const buyerName = (body.buyerName || payload.InvoiceName || payload.invoiceName || "").trim();
  if (!buyerName) throw new Error("Podaj nazwę nabywcy.");
  const gross = Number(payment.amount) || 0;
  const net = +(gross / 1.23).toFixed(2);
  const vat = +(gross - net).toFixed(2);
  const items = [{
    name: `Udział w kursie: ${payment.courses?.title || "Kurs"}`,
    quantity: 1,
    unit: "szt.",
    net_price: net,
    vat_rate: 23,
    vat_amount: vat,
    gross_price: gross,
  }];
  const invoice = await insertInvoiceRecord(supabase, (number) => ({
    invoice_number: number,
    payment_id: id,
    user_id: payment.user_id,
    course_id: payment.course_id,
    buyer_name: buyerName,
    buyer_address: (body.buyerAddress || "").trim(),
    buyer_nip: (body.buyerNip || "").trim() || null,
    buyer_email: payment.users?.email || null,
    total_net: net,
    total_vat: vat,
    total_gross: gross,
    items,
    status: payment.status === "paid" ? "paid" : "issued",
  }));
  const { error: linkError } = await supabase.from("payments").update({ invoice_id: invoice.id }).eq("id", id);
  if (linkError) {
    console.error(`[admin/createCourseInvoice] Błąd powiązania faktury ${invoice.invoice_number} z płatnością ${id}:`, linkError.message);
    throw new Error(`Faktura ${invoice.invoice_number} została zapisana, ale nie udało się powiązać jej z płatnością: ${linkError.message}`);
  }
  return invoice;
}

async function createBookInvoice(supabase, id, body) {
  const { order } = await getBookOrder(supabase, id);
  if (order.invoice_id) throw new Error("Faktura jest już wystawiona dla tego zamówienia.");
  const { data: existing, error: existingError } = await supabase.from("invoices").select("id, invoice_number").eq("book_order_id", order.id).limit(1).maybeSingle();
  if (existingError) throw existingError;
  if (existing) throw new Error(`Faktura ${existing.invoice_number} jest już wystawiona.`);
  const defaults = ops.bookInvoiceDefaults(order);
  const buyerName = (body.buyerName || "").trim() || defaults.name;
  if (!buyerName) throw new Error("Podaj nazwę nabywcy (klient nie uzupełnił danych do faktury).");
  const items = ops.bookInvoiceItems(order);
  const totalNet = +items.reduce((sum, line) => sum + line.net_price, 0).toFixed(2);
  const totalGross = +items.reduce((sum, line) => sum + line.gross_price, 0).toFixed(2);
  const invoice = await insertInvoiceRecord(supabase, (number) => ({
    invoice_number: number,
    payment_id: null,
    book_order_id: order.id,
    user_id: null,
    course_id: null,
    buyer_name: buyerName,
    buyer_address: (body.buyerAddress || "").trim() || defaults.address,
    buyer_nip: (body.buyerNip || "").trim() || defaults.nip || null,
    buyer_email: order.email || null,
    total_net: totalNet,
    total_vat: totalNet ? +(totalGross - totalNet).toFixed(2) : 0,
    total_gross: totalGross,
    items,
    status: ["paid", "shipped", "completed"].includes(order.status) ? "paid" : "issued",
  }));
  const { error: linkError } = await supabase.from("book_orders").update({ invoice_id: invoice.id }).eq("id", order.id);
  if (linkError) {
    console.error(`[admin/createBookInvoice] Błąd powiązania faktury ${invoice.invoice_number} z zamówieniem ${order.id}:`, linkError.message);
    throw new Error(`Faktura ${invoice.invoice_number} została zapisana, ale nie udało się powiązać jej z zamówieniem: ${linkError.message}`);
  }
  return invoice;
}

async function markCoursePaid(supabase, id) {
  const { data: payment, error } = await supabase.from("payments").select("order_number, invoice_id").eq("id", id).single();
  if (error || !payment) throw new Error("Nie znaleziono płatności");
  const json = await apiPost("/mark-paid", { orderNumber: payment.order_number });
  if (payment.invoice_id) {
    const { error: invoiceError } = await supabase.from("invoices").update({ status: "paid" }).eq("id", payment.invoice_id);
    if (invoiceError) {
      console.error(`[admin/markCoursePaid] Błąd aktualizacji faktury ${payment.invoice_id}:`, invoiceError.message);
      throw new Error("Wpłata zaksięgowana, ale nie udało się zaktualizować statusu faktury: " + invoiceError.message);
    }
  }
  return json;
}

async function markBookPaid(supabase, id) {
  const { data: order, error } = await supabase.from("book_orders").select("*").eq("id", id).single();
  if (error || !order) throw new Error("Nie znaleziono zamówienia");
  // Backend zna tylko „paid”: wysłane zamówienie cofnąłby do opłaconego i ponowił mail o wpłacie.
  if (["shipped", "completed"].includes(order.status)) return { alreadyPaid: true, shipmentMessage: "", mailWarning: "" };
  const unpaidBefore = order.status !== "paid";
  let json;
  let mailWarning = "";
  try {
    json = await apiPost("/book-mark-paid", { orderId: id, orderNumber: order.order_number });
  } catch (apiError) {
    // Backend zapisuje paid przed mailem. Błąd SMTP nie może wyglądać jak nieudane księgowanie.
    if (!unpaidBefore) throw apiError;
    const { data: refreshed, error: refreshError } = await supabase
      .from("book_orders")
      .select("id, status, order_number")
      .eq("id", id)
      .maybeSingle();
    if (refreshError || !refreshed || !["paid", "shipped", "completed"].includes(refreshed.status)) {
      throw apiError;
    }
    json = {
      ok: true,
      alreadyPaid: false,
      order_number: refreshed.order_number || order.order_number,
      mailFailed: true,
    };
    mailWarning = " UWAGA: mail z potwierdzeniem mógł nie zostać wysłany.";
  }
  if (!mailWarning && json && (json.mailFailed || json.warning)) {
    mailWarning = " UWAGA: mail z potwierdzeniem mógł nie zostać wysłany.";
  }
  if (order.invoice_id) {
    const { error: invoiceError } = await supabase.from("invoices").update({ status: "paid" }).eq("id", order.invoice_id);
    if (invoiceError) {
      console.error(`[admin/markBookPaid] Błąd aktualizacji faktury ${order.invoice_id}:`, invoiceError.message);
      throw new Error("Wpłata zaksięgowana, ale nie udało się zaktualizować statusu faktury: " + invoiceError.message);
    }
  }
  let shipmentMessage = "";
  try {
    // Bez maila label_ready: po „Zaksięguj wpłatę” maile dostaje tylko klient.
    shipmentMessage = ops.shipMsgFromAuto(await ops.autoCreateShipment(order, { supabase }));
  } catch (shipmentError) {
    shipmentMessage = " UWAGA: nie utworzono przesyłki (" + shipmentError.message + ") — utwórz ją ręcznie ze szczegółów zamówienia.";
  }
  return { ...json, shipmentMessage, mailWarning };
}

async function editCourseParticipant(supabase, id, body) {
  const { data: payment, error } = await supabase.from("payments").select("id, user_id, order_number, users(email)").eq("id", id).single();
  if (error || !payment) throw new Error("Nie znaleziono płatności");
  const name = (body.name || "").trim();
  const surname = (body.surname || "").trim();
  const phone = (body.phone || "").trim();
  const email = (body.email || "").trim().toLowerCase();
  let emailChanged = false;
  if (payment.user_id) {
    if (email && !/\S+@\S+\.\S+/.test(email)) throw new Error("Podany adres e-mail wygląda na nieprawidłowy.");
    const updates = {};
    if (name) updates.name = name;
    if (surname) updates.surname = surname;
    if (phone) updates.phone = phone;
    if (email && email !== payment.users?.email) { updates.email = email; emailChanged = true; }
    if (Object.keys(updates).length) {
      const { error: userError } = await supabase.from("users").update(updates).eq("id", payment.user_id);
      if (userError) throw new Error("Błąd zapisu danych uczestnika: " + userError.message);
    }
  }
  const currentNotes = parseNotes(payment.notes);
  const incomingNotes = (body.notes || "").trim();
  const nextNotes = incomingNotes || (currentNotes.meta ? payment.notes : null);
  const { error: notesError } = await supabase.from("payments").update({ notes: nextNotes }).eq("id", payment.id);
  if (notesError) throw new Error("Błąd zapisu notatek: " + notesError.message);
  return { emailChanged };
}

const { toCsv: formatCsv } = require("../../../utils/csv");

async function cancelCoursePayment(supabase, id) {
  const { data: payment, error } = await supabase
    .from("payments")
    .select("id, status, user_id, course_id")
    .eq("id", id)
    .single();
  if (error || !payment) throw new Error("Nie znaleziono płatności");
  if (payment.status === "canceled") throw new Error("Płatność jest już anulowana.");
  if (payment.status === "paid") throw new Error("Opłaconej płatności nie można anulować tym przyciskiem.");
  if (!["awaiting_transfer", "awaiting_payment"].includes(payment.status)) {
    throw new Error("Tę płatność nie można anulować w jej bieżącym statusie.");
  }

  const { data: updated, error: updateError } = await supabase
    .from("payments")
    .update({ status: "canceled" })
    .eq("id", payment.id)
    .in("status", ["awaiting_transfer", "awaiting_payment"])
    .select("id")
    .maybeSingle();
  if (updateError) throw new Error("Błąd anulowania płatności: " + updateError.message);
  if (!updated) throw new Error("Status płatności zmienił się w międzyczasie — odśwież stronę.");

  if (payment.user_id && payment.course_id != null) {
    const { data: otherPaid, error: paidCheckErr } = await supabase
      .from("payments")
      .select("id")
      .eq("user_id", payment.user_id)
      .eq("course_id", payment.course_id)
      .eq("status", "paid")
      .limit(1)
      .maybeSingle();
    if (paidCheckErr) {
      throw new Error("Błąd weryfikacji innych płatności uczestnika: " + paidCheckErr.message);
    }
    if (!otherPaid) {
      const { error: enrollmentError } = await supabase
        .from("enrollments")
        .update({ status: "canceled" })
        .eq("user_id", payment.user_id)
        .eq("course_id", payment.course_id);
      if (enrollmentError) {
        throw new Error("Błąd cofania zapisu na kurs: " + enrollmentError.message);
      }
    }
  }
}

async function deleteCourseParticipant(supabase, id) {
  const { data: payment, error } = await supabase.from("payments").select("*, users(name, surname, email), courses(title)").eq("id", id).single();
  if (error || !payment) throw new Error("Nie znaleziono płatności");
  const email = payment.users?.email;
  const name = payment.users?.name || "";
  const surname = payment.users?.surname || "";
  const courseTitle = payment.courses?.title || "Kurs CEEA";
  const wasPaid = payment.status === "paid";
  if (payment.user_id && payment.course_id != null) {
    const { error: enrollmentError } = await supabase.from("enrollments").delete().eq("user_id", payment.user_id).eq("course_id", payment.course_id);
    if (enrollmentError) throw new Error("Błąd usuwania zapisu na kurs: " + enrollmentError.message);
  }
  const { error: paymentError } = await supabase.from("payments").delete().eq("id", payment.id);
  if (paymentError) throw new Error("Błąd usuwania płatności: " + paymentError.message);
  if (email) {
    await ops.trySendMail("usunięcie z kursu", () => mailer.sendCourseRemovedEmail(email, { firstName: name, surname, courseTitle, wasPaid }));
  }
  return { name: `${name} ${surname}`.trim() || email, courseTitle, wasPaid };
}

async function createShipment(supabase, id, size, options = {}) {
  const { order, shipment, delivery } = await ops.createManualShipment(supabase, id, {
    size,
    sendingMethod: options.sendingMethod || "dispatch_order",
    inpostClient: options.inpost || inpost,
    now: options.now,
  });
  const notify = options.notifyLabelReady || ops.notifyLabelReady;
  await notify(order, shipment);
  return { ...shipment, deliveryMessage: ops.deliveryMsg(delivery) };
}

async function markOrderShipped(supabase, id) {
  const { data: order, error } = await supabase.from("book_orders").select("*").eq("id", id).single();
  if (error || !order) throw new Error("Nie znaleziono zamówienia");
  if (order.status === "shipped") throw new Error("Zamówienie jest już oznaczone jako wysłane.");
  if (order.status !== "paid") throw new Error("Najpierw zaksięguj płatność (przycisk „Zapłacono”).");
  const delivery = await ops.markShippedAndNotify(supabase, order.id);
  if (!delivery.shipped) throw new Error("Status zamówienia zmienił się w międzyczasie — odśwież stronę.");
  return ops.deliveryMsg(delivery).trim();
}

async function cancelShipment(supabase, id) {
  const { data: order, error } = await supabase.from("book_orders").select("*").eq("id", id).single();
  if (error || !order) throw new Error("Nie znaleziono zamówienia");
  const shipmentId = ops.shipmentIdOf(order);
  if (!shipmentId) throw new Error("To zamówienie nie ma przesyłki InPost.");
  await inpost.cancelShipment(shipmentId);
  await ops.clearShipmentFromOrder(order.id, supabase);
  const { error: updateError } = await supabase.from("book_orders").update({ status: "paid" }).eq("id", order.id);
  if (updateError) {
    console.error(`[admin/cancelShipment] Błąd aktualizacji statusu zamówienia ${order.id}:`, updateError.message);
    throw new Error("Błąd aktualizacji statusu zamówienia: " + updateError.message);
  }
  if (order.email) await ops.trySendMail("anulowanie przesyłki", () => mailer.sendShipmentCanceledEmail(order.email, order));
}

async function cancelOrder(supabase, id) {
  const { data: order, error } = await supabase.from("book_orders").select("*").eq("id", id).single();
  if (error || !order) throw new Error("Nie znaleziono zamówienia");
  if (order.status === "canceled") throw new Error("Zamówienie jest już anulowane.");
  const shipmentId = ops.shipmentIdOf(order);
  if (shipmentId) {
    await inpost.cancelShipment(shipmentId);
    await ops.clearShipmentFromOrder(order.id, supabase);
  }
  const { error: updateError } = await supabase.from("book_orders").update({ status: "canceled" }).eq("id", order.id);
  if (updateError) {
    console.error(`[admin/cancelOrder] Błąd anulowania zamówienia ${order.id}:`, updateError.message);
    throw new Error("Błąd zapisu anulowania zamówienia: " + updateError.message);
  }
  if (order.email) {
    const wasPaid = ["paid", "shipped", "completed"].includes(order.status);
    await ops.trySendMail("anulowanie zamówienia", () => mailer.sendOrderCanceledEmail(order.email, order, { wasPaid }));
  }
}

async function getLabelPdf(supabase, id) {
  const { data: order } = await supabase.from("book_orders").select("id, inpost_shipment_id, tracking_number, inpost_status").eq("id", id).single();
  const shipmentId = order && ops.shipmentIdOf(order);
  if (!shipmentId) throw new Error("Brak przesyłki dla tego zamówienia");
  try {
    return { pdf: await inpost.getLabelPdf(shipmentId), shipmentId };
  } catch (labelError) {
    const ready = await inpost.waitUntilLabelReady(shipmentId, { attempts: 5, delayMs: 1000 });
    if (ready.trackingNumber || ready.status) {
      const patch = { inpost_status_at: new Date().toISOString() };
      if (ready.status) patch.inpost_status = ready.status;
      if (ready.trackingNumber) patch.tracking_number = String(ready.trackingNumber);
      const { error: updateError } = await supabase.from("book_orders").update(patch).eq("id", order.id);
      if (updateError) {
        console.error(`[admin/getLabelPdf] Błąd aktualizacji statusu przesyłki ${order.id}:`, updateError.message);
      }
    }
    return { pdf: await inpost.getLabelPdf(shipmentId), shipmentId };
  }
}

const EXPORT_COLUMNS = [
  "Typ",
  "Numer zamówienia",
  "Imię",
  "Nazwisko",
  "Imię i nazwisko",
  "E-mail",
  "Telefon",
  "Ulica",
  "Numer domu / mieszkania",
  "Kod pocztowy",
  "Miasto",
  "Kurs / zamówienie",
  "ID kursu",
  "Nazwa kursu",
  "Numer PWZ",
  "Specjalista",
  "Drugi specjalista",
  "Specjalista anestezjologii",
  "Rok specjalizacji",
  "Zawód / specjalizacja",
  "Data urodzenia",
  "Ostatni kurs",
  "Wyżywienie",
  "Opcja dodatkowa 1",
  "Opcja dodatkowa 2",
  "Opcja dodatkowa 3",
  "Ocena kursu",
  "Koszt bazowy kursu",
  "Kwota bazowa",
  "Kwota całkowita",
  "Opłata transakcyjna",
  "Zgoda na przetwarzanie danych",
  "Zgoda na utrwalanie wizerunku",
  "Prośba o fakturę",
  "Nazwa do faktury",
  "Ulica (faktura)",
  "Numer domu (faktura)",
  "Kod pocztowy (faktura)",
  "Miasto (faktura)",
  "NIP",
  "Faktura",
  "Status faktury",
  "Kwota",
  "Waluta",
  "Status",
  "Metoda płatności",
  "Wysyłka",
  "Metoda dostawy",
  "Paczkomat",
  "Pozycje",
  "Data zgłoszenia",
  "Data opłacenia",
  "Data utworzenia",
];

const CONSENT_PAYLOAD_KEYS = new Set([
  "imageConsent", "ImageConsent",
  "dataProcessingConsent", "DataProcessingConsent",
  "imageConsentRefused", "ImageConsentRefused",
  "wyrazamZgode", "WyrazamZgode",
]);

const MAPPED_PAYLOAD_KEYS = new Set([
  ...CONSENT_PAYLOAD_KEYS,
  "Token", "token", "FormErrors", "formErrors",
  "CourseId", "courseId", "CourseID", "CourseTitle", "courseTitle",
  "BaseAmount", "baseAmount", "Total", "total", "PaymentMethod", "paymentMethod", "PaymentMethods",
  "Email", "email", "Mail", "FirstName", "firstName", "Name", "name",
  "SurName", "surName", "Surname", "surname", "Phone", "phone",
  "Street", "street", "NumberHome", "numberHome", "ZipCode", "zipCode", "City", "city",
  "WantsInvoice", "wantsInvoice",
  "InvoiceName", "invoiceName", "InvoiceStreet", "invoiceStreet", "InvoiceNumberHome", "invoiceNumberHome",
  "InvoiceZipCode", "invoiceZipCode", "InvoiceCity", "invoiceCity", "InvoiceNip", "invoiceNip",
  "Dishes", "dishes", "Option1", "option1", "Option2", "option2", "Option3", "option3",
  "Npwz", "npwz", "NPWZ", "Specjalist", "specialist", "Specialist", "specjalist", "specialist2",
  "SpecialistAnestezjologii", "specialistAnestezjologii",
  "YearSpecialist", "yearSpecialist", "Profession", "profession", "Birthday", "birthday",
  "BaseCourseCost", "baseCourseCost", "PaymentFee", "paymentFee",
  "LastCourse", "lastcourse", "ocenaKursu", "Created", "created",
  "Order Number", "orderNumber", "order_number",
]);

const SECRET_PAYLOAD_KEY = /^(token|form[_-]?errors|password|passwd|secret|hash|csrf|session|authorization|api[_-]?key|resume[_-]?url)$/i;

function payloadOf(record) {
  const raw = record?.payload;
  if (!raw) return {};
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }
  return typeof raw === "object" && !Array.isArray(raw) ? raw : {};
}

function plGet(payload, ...keys) {
  for (const key of keys) {
    const value = payload[key];
    if (value !== undefined && value !== null && value !== "") return value;
  }
  return "";
}

function hasBool(value) {
  return value === true || value === false || value === "true" || value === "false";
}

function asBool(value) {
  return value === true || value === "true";
}

function exportValue(value) {
  if (value === true || value === "true") return "Tak";
  if (value === false || value === "false") return "Nie";
  if (Array.isArray(value)) return value.map(exportValue).filter((item) => item !== "").join(", ");
  if (value && typeof value === "object") return "";
  if (value === null || value === undefined) return "";
  return String(value);
}

function yesNo(value) {
  if (value === true || value === "true") return "Tak";
  if (value === false || value === "false") return "Nie";
  const text = String(value ?? "").trim();
  if (/^(tak|yes)$/i.test(text)) return "Tak";
  if (/^(nie|no)$/i.test(text)) return "Nie";
  return text;
}

function resolveImageConsent(payload) {
  const modern = plGet(payload, "ImageConsent", "imageConsent");
  if (hasBool(modern)) return asBool(modern);
  const refused = plGet(payload, "ImageConsentRefused", "imageConsentRefused", "WyrazamZgode", "wyrazamZgode");
  if (hasBool(refused)) return !asBool(refused);
  return null;
}

function resolveDataProcessingConsent(payload) {
  const value = plGet(payload, "DataProcessingConsent", "dataProcessingConsent");
  if (hasBool(value)) return asBool(value);
  return null;
}

function consentExportValue(value) {
  if (value === true) return "Tak";
  if (value === false) return "Nie";
  return "brak danych";
}

function invoiceOf(record) {
  const invoice = record?.invoices;
  if (!invoice) return null;
  return Array.isArray(invoice) ? invoice[0] || null : invoice;
}

function isSecretPayloadKey(key) {
  return SECRET_PAYLOAD_KEY.test(String(key || "").replace(/\s+/g, ""));
}

function leftoverPayloadEntries(payload) {
  return Object.entries(payload || {}).filter(([key, value]) => {
    if (MAPPED_PAYLOAD_KEYS.has(key) || isSecretPayloadKey(key)) return false;
    if (value === null || value === undefined || value === "" || typeof value === "object") return false;
    return true;
  });
}

function emptyExportRow() {
  return Object.fromEntries(EXPORT_COLUMNS.map((column) => [column, ""]));
}

function fillRow(base, extras) {
  const row = { ...emptyExportRow(), ...base };
  for (const [label, value] of extras) {
    if (!(label in row) || row[label] === "") row[label] = value;
  }
  return row;
}

function courseExportRow(payment) {
  const payload = payloadOf(payment);
  const user = payment.users || {};
  const invoice = invoiceOf(payment);
  const firstName = user.name || plGet(payload, "FirstName", "firstName", "Name", "name") || "";
  const surname = user.surname || plGet(payload, "SurName", "surName", "Surname", "surname") || "";
  const email = user.email || plGet(payload, "Email", "email", "Mail") || "";
  const phone = user.phone || plGet(payload, "Phone", "phone") || "";
  const courseTitle = payment.courses?.title || plGet(payload, "CourseTitle", "courseTitle") || "";
  const wantsInvoice = yesNo(plGet(payload, "WantsInvoice", "wantsInvoice"))
    || ((plGet(payload, "InvoiceName", "invoiceName") || plGet(payload, "InvoiceNip", "invoiceNip")) ? "Tak" : "");
  const extras = leftoverPayloadEntries(payload).map(([key, value]) => [payloadFieldLabel(key), exportValue(value)]);
  return fillRow({
    "Typ": "Kurs",
    "Numer zamówienia": payment.order_number || plGet(payload, "Order Number", "orderNumber") || payment.id,
    "Imię": firstName,
    "Nazwisko": surname,
    "Imię i nazwisko": [firstName, surname].filter(Boolean).join(" "),
    "E-mail": email,
    "Telefon": phone,
    "Ulica": exportValue(plGet(payload, "Street", "street")),
    "Numer domu / mieszkania": exportValue(plGet(payload, "NumberHome", "numberHome")),
    "Kod pocztowy": exportValue(plGet(payload, "ZipCode", "zipCode")),
    "Miasto": exportValue(plGet(payload, "City", "city")),
    "Kurs / zamówienie": courseTitle,
    "ID kursu": payment.course_id ?? plGet(payload, "CourseId", "courseId", "CourseID") ?? "",
    "Nazwa kursu": courseTitle,
    "Numer PWZ": exportValue(plGet(payload, "Npwz", "npwz", "NPWZ")),
    "Specjalista": yesNo(plGet(payload, "Specjalist", "specialist", "Specialist", "specjalist")),
    "Drugi specjalista": exportValue(plGet(payload, "specialist2")),
    "Specjalista anestezjologii": yesNo(plGet(payload, "SpecialistAnestezjologii", "specialistAnestezjologii")),
    "Rok specjalizacji": exportValue(plGet(payload, "YearSpecialist", "yearSpecialist")),
    "Zawód / specjalizacja": exportValue(plGet(payload, "Profession", "profession")),
    "Data urodzenia": exportValue(plGet(payload, "Birthday", "birthday")),
    "Ostatni kurs": exportValue(plGet(payload, "LastCourse", "lastcourse")),
    "Wyżywienie": exportValue(plGet(payload, "Dishes", "dishes")),
    "Opcja dodatkowa 1": yesNo(plGet(payload, "Option1", "option1")),
    "Opcja dodatkowa 2": yesNo(plGet(payload, "Option2", "option2")),
    "Opcja dodatkowa 3": yesNo(plGet(payload, "Option3", "option3")),
    "Ocena kursu": exportValue(plGet(payload, "ocenaKursu")),
    "Koszt bazowy kursu": exportValue(plGet(payload, "BaseCourseCost", "baseCourseCost")),
    "Kwota bazowa": exportValue(plGet(payload, "BaseAmount", "baseAmount")),
    "Kwota całkowita": exportValue(plGet(payload, "Total", "total")),
    "Opłata transakcyjna": exportValue(plGet(payload, "PaymentFee", "paymentFee")),
    "Zgoda na przetwarzanie danych": consentExportValue(resolveDataProcessingConsent(payload)),
    "Zgoda na utrwalanie wizerunku": consentExportValue(resolveImageConsent(payload)),
    "Prośba o fakturę": wantsInvoice,
    "Nazwa do faktury": exportValue(plGet(payload, "InvoiceName", "invoiceName")),
    "Ulica (faktura)": exportValue(plGet(payload, "InvoiceStreet", "invoiceStreet")),
    "Numer domu (faktura)": exportValue(plGet(payload, "InvoiceNumberHome", "invoiceNumberHome")),
    "Kod pocztowy (faktura)": exportValue(plGet(payload, "InvoiceZipCode", "invoiceZipCode")),
    "Miasto (faktura)": exportValue(plGet(payload, "InvoiceCity", "invoiceCity")),
    "NIP": exportValue(plGet(payload, "InvoiceNip", "invoiceNip")),
    "Faktura": invoice?.invoice_number || "",
    "Status faktury": invoice ? (invoice.status === "paid" ? "Opłacona" : "Wystawiona") : "",
    "Kwota": Number(payment.amount) || 0,
    "Waluta": payment.currency || "PLN",
    "Status": payment.status || "",
    "Metoda płatności": payment.method || plGet(payload, "PaymentMethod", "paymentMethod", "PaymentMethods") || "",
    "Wysyłka": "",
    "Data zgłoszenia": payment.created_at || "",
    "Data opłacenia": payment.paid_at || "",
    "Data utworzenia": exportValue(plGet(payload, "Created", "created")),
  }, extras);
}

function bookExportRow(order) {
  const invoice = invoiceOf(order);
  const firstName = order.name || "";
  const surname = order.surname || "";
  const items = Array.isArray(order.items) ? order.items : [];
  const itemsLabel = items.map((item) => {
    const title = item.title || item.name || "Pozycja";
    const qty = Number(item.qty || item.quantity) || 1;
    return `${title} ×${qty}`;
  }).join(", ");
  return fillRow({
    "Typ": "Książki",
    "Numer zamówienia": order.order_number || order.id,
    "Imię": firstName,
    "Nazwisko": surname,
    "Imię i nazwisko": [firstName, surname].filter(Boolean).join(" "),
    "E-mail": order.email || "",
    "Telefon": order.phone || "",
    "Ulica": order.street || "",
    "Kod pocztowy": order.postcode || "",
    "Miasto": order.city || "",
    "Kurs / zamówienie": `Zamówienie ${order.order_number || order.id}`,
    "Prośba o fakturę": order.want_invoice ? "Tak" : "",
    "Nazwa do faktury": order.invoice_name || "",
    "Ulica (faktura)": order.invoice_street || "",
    "Numer domu (faktura)": order.invoice_number_home || "",
    "Kod pocztowy (faktura)": order.invoice_postcode || "",
    "Miasto (faktura)": order.invoice_city || "",
    "NIP": order.invoice_nip || "",
    "Faktura": invoice?.invoice_number || (order.invoice_id ? "Wystawiona" : ""),
    "Status faktury": invoice ? (invoice.status === "paid" ? "Opłacona" : "Wystawiona") : "",
    "Kwota": Number(order.amount) || 0,
    "Waluta": "PLN",
    "Status": order.status || "",
    "Metoda płatności": order.payment_method || "",
    "Wysyłka": order.inpost_status || order.tracking_number || "",
    "Metoda dostawy": order.delivery_method || "",
    "Paczkomat": order.parcel_locker_code || "",
    "Pozycje": itemsLabel,
    "Data zgłoszenia": order.created_at || "",
    "Data opłacenia": order.paid_at || "",
  }, []);
}

function extraExportColumns(rows) {
  const extras = [];
  const seen = new Set(EXPORT_COLUMNS);
  for (const row of rows) {
    for (const key of Object.keys(row)) {
      if (seen.has(key) || isSecretPayloadKey(key)) continue;
      seen.add(key);
      extras.push(key);
    }
  }
  extras.sort((a, b) => a.localeCompare(b, "pl"));
  return extras;
}

function orderExportRow(row, columns) {
  const ordered = {};
  for (const column of columns) ordered[column] = row[column] ?? "";
  return ordered;
}

function toExportRows({ payments = [], orders = [] } = {}) {
  const rawRows = [...payments.map(courseExportRow), ...orders.map(bookExportRow)];
  const columns = [...EXPORT_COLUMNS, ...extraExportColumns(rawRows)];
  return rawRows.map((row) => orderExportRow(row, columns));
}

function exportColumns(rows) {
  if (rows && rows.length) return Object.keys(rows[0]);
  return [...EXPORT_COLUMNS];
}

function toCsv(rows) {
  return formatCsv(rows, exportColumns(rows));
}

module.exports = {
  listPayments,
  listAwaitingTransfers,
  listToShipOrders,
  getCoursePayment,
  getBookOrder,
  createCourseInvoice,
  createBookInvoice,
  markCoursePaid,
  markBookPaid,
  cancelCoursePayment,
  editCourseParticipant,
  deleteCourseParticipant,
  createShipment,
  markOrderShipped,
  cancelShipment,
  cancelOrder,
  getLabelPdf,
  generateInvoicePDF,
  toExportRows,
  exportColumns,
  toCsv,
  needsInvoice,
};
