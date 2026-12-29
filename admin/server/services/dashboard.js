const polpoMail = require("./polpoMail");
const { getMailSendUsage, EMAIL_DAILY_LIMIT } = require("../../../services/mailUsage");
const { paymentStatus } = require("../view-helpers");
const { syncPaymentNotifications } = require("../../../services/paymentNotifications");

const COURSE_PENDING_STATUSES = ["awaiting_payment", "awaiting_transfer"];
const BOOK_PENDING_STATUSES = ["new", "awaiting_payment", "awaiting_transfer"];

function needsInvoice(payload) {
  const p = payload || {};
  return Boolean(
    p.wantsInvoice === true ||
    p.wantsInvoice === "true" ||
    String(p.InvoiceName || p.invoiceName || "").trim() ||
    String(p.InvoiceNip || p.invoiceNip || "").trim()
  );
}

function fullName(person) {
  const name = [person?.name, person?.surname].filter(Boolean).join(" ").trim();
  return name || person?.email || "Nieznany adresat";
}

function sumAmount(rows) {
  return (rows || []).reduce((sum, row) => sum + (Number(row.amount) || 0), 0);
}

function itemsSummary(items) {
  if (!Array.isArray(items) || !items.length) return "Zamówienie książek";
  return items
    .slice(0, 2)
    .map((item) => {
      const title = item.title || item.name || "Książka";
      const qty = Number(item.qty || item.quantity) || 1;
      return qty > 1 ? `${title} × ${qty}` : title;
    })
    .join(", ") + (items.length > 2 ? ` i ${items.length - 2} inne` : "");
}

function invoiceName(payload) {
  const p = payload || {};
  return String(p.InvoiceName || p.invoiceName || "").trim();
}

function mapCoursePayment(payment, adminPrefix) {
  return {
    id: payment.id,
    name: fullName(payment.users),
    detail: payment.courses?.title || "Kurs",
    orderNumber: payment.order_number || null,
    amount: Number(payment.amount) || 0,
    currency: payment.currency || "PLN",
    status: payment.status,
    method: payment.method,
    createdAt: payment.created_at,
    href: `${adminPrefix}/platnosci/kursy/${payment.id}`,
  };
}

function mapBookPayment(order, adminPrefix) {
  return {
    id: order.id,
    name: fullName(order),
    detail: `Zamówienie ${order.order_number || order.id}`,
    orderNumber: order.order_number || null,
    amount: Number(order.amount) || 0,
    currency: "PLN",
    status: order.status,
    method: null,
    createdAt: order.created_at,
    href: `${adminPrefix}/platnosci/ksiazki/${order.id}`,
  };
}

function mapShipment(order, adminPrefix) {
  const hasShipment = Boolean(order.inpost_shipment_id || order.tracking_number);
  return {
    id: order.id,
    name: fullName(order),
    detail: `${order.order_number || order.id} · ${itemsSummary(order.items)}`,
    amount: Number(order.amount) || 0,
    createdAt: order.created_at,
    delivery: order.delivery_method || "Dostawa",
    shipmentState: hasShipment
      ? order.inpost_status || "Przesyłka utworzona"
      : "Przesyłka do utworzenia",
    hasShipment,
    href: `${adminPrefix}/platnosci/ksiazki/${order.id}`,
  };
}

function mapInvoice(payment, adminPrefix) {
  return {
    id: payment.id,
    name: invoiceName(payment.payload) || fullName(payment.users),
    detail: payment.courses?.title || `Zamówienie ${payment.order_number || payment.id}`,
    amount: Number(payment.amount) || 0,
    createdAt: payment.created_at,
    href: `${adminPrefix}/platnosci/kursy/${payment.id}`,
  };
}

function dayKey(value) {
  const date = new Date(value);
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function buildSeries(rows, now, days = 14) {
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  start.setDate(start.getDate() - days + 1);
  const counts = new Map();
  (rows || []).forEach((row) => {
    if (!row.created_at) return;
    const key = dayKey(row.created_at);
    counts.set(key, (counts.get(key) || 0) + 1);
  });
  return Array.from({ length: days }, (_, index) => {
    const date = new Date(start);
    date.setDate(start.getDate() + index);
    const key = dayKey(date);
    return { date: key, count: counts.get(key) || 0 };
  });
}

function summarize({ payments, shipping, invoices, mail, notifications }) {
  const pendingPaymentsCount = payments.courses.length + payments.books.length;
  const pendingPaymentsAmount =
    sumAmount(payments.courses) + sumAmount(payments.books);
  const total =
    pendingPaymentsCount +
    shipping.count +
    invoices.count +
    mail.failed +
    notifications.count;

  return {
    total,
    pendingPaymentsCount,
    pendingPaymentsAmount,
    toShipCount: shipping.count,
    invoicesCount: invoices.count,
    mailPending: mail.pending,
    mailFailed: mail.failed,
    mailUnread: mail.polpoUnread || 0,
    mailNeedsReadScope: Boolean(mail.polpoNeedsReadScope),
    unreadNotifications: notifications.count,
  };
}

function assertOk(response) {
  if (response?.error) throw response.error;
  return response || {};
}

async function section(name, fallback, work) {
  try {
    return await work();
  } catch (error) {
    console.error(`[admin/${name}]`, error.message || error);
    return { ...fallback, error: true };
  }
}

async function getDashboard({ supabase, now = new Date(), adminPrefix }) {
  try {
    await syncPaymentNotifications(supabase);
  } catch (error) {
    console.error("[dashboard/payment-notifications]", error.message || error);
  }
  const monthAgo = new Date(now.getTime() - 30 * 864e5).toISOString();
  const twoWeeksAgo = new Date(now.getTime() - 13 * 864e5);
  twoWeeksAgo.setHours(0, 0, 0, 0);

  const payments = await section("payments", {
    courses: [],
    books: [],
    coursesTotal: 0,
    booksTotal: 0,
    coursesAmount: 0,
    booksAmount: 0,
  }, async () => {
    const [courseResult, bookResult] = await Promise.all([
      supabase
        .from("payments")
        .select("id, order_number, amount, currency, method, status, created_at, users(name, surname, email), courses(title)", { count: "exact" })
        .in("status", COURSE_PENDING_STATUSES)
        .order("created_at", { ascending: true })
        .limit(200),
      supabase
        .from("book_orders")
        .select("id, order_number, name, surname, email, amount, status, created_at", { count: "exact" })
        .in("status", BOOK_PENDING_STATUSES)
        .order("created_at", { ascending: true })
        .limit(200),
    ]);
    const courseRows = assertOk(courseResult).data || [];
    const bookRows = assertOk(bookResult).data || [];
    const courses = courseRows.map((row) => mapCoursePayment(row, adminPrefix));
    const books = bookRows.map((row) => mapBookPayment(row, adminPrefix));
    return {
      courses,
      books,
      coursesTotal: courseResult.count || courses.length,
      booksTotal: bookResult.count || books.length,
      coursesAmount: sumAmount(courses),
      booksAmount: sumAmount(books),
    };
  });

  const shipping = await section("shipping", { count: 0, items: [] }, async () => {
    const result = assertOk(await supabase
      .from("book_orders")
      .select("id, order_number, name, surname, email, amount, items, created_at, delivery_method, inpost_shipment_id, tracking_number, inpost_status, shipped_at")
      .eq("status", "paid")
      .order("created_at", { ascending: true })
      .limit(100));
    const items = (result.data || [])
      .filter((order) => !order.shipped_at)
      .map((order) => mapShipment(order, adminPrefix));
    return { count: items.length, items: items.slice(0, 6) };
  });

  const invoices = await section("invoices", { count: 0, items: [] }, async () => {
    const result = assertOk(await supabase
      .from("payments")
      .select("id, order_number, amount, status, payload, invoice_id, created_at, users(name, surname, email), courses(title)")
      .neq("status", "canceled")
      .neq("status", "expired")
      .order("created_at", { ascending: true })
      .limit(1000));
    const candidates = (result.data || []).filter(
      (payment) => !["canceled", "expired"].includes(payment.status) && needsInvoice(payment.payload) && !payment.invoice_id
    );
    if (!candidates.length) return { count: 0, items: [] };

    const existing = assertOk(await supabase
      .from("invoices")
      .select("payment_id")
      .in("payment_id", candidates.map((payment) => payment.id)));
    const issuedIds = new Set((existing.data || []).map((invoice) => invoice.payment_id));
    const items = candidates
      .filter((payment) => !issuedIds.has(payment.id))
      .map((payment) => mapInvoice(payment, adminPrefix));
    return { count: items.length, items: items.slice(0, 6) };
  });

  const mail = await section("mail", {
    pending: 0,
    failed: 0,
    sentToday: 0,
    limit: EMAIL_DAILY_LIMIT,
    remaining: EMAIL_DAILY_LIMIT,
    usageSource: "none",
    usageSourceLabel: "",
    usageNote: null,
    polpoLimits: null,
    recentFailures: [],
    recentPending: [],
    recentSent: [],
    polpoUnread: 0,
    polpoRecent: [],
    polpoConfigured: false,
    polpoNeedsReadScope: false,
    polpoError: null,
  }, async () => {
    const [pendingResult, failedResult, recentResult, pendingRecentResult, sentRecentResult, polpo, usage] = await Promise.all([
      supabase.from("email_queue").select("id", { count: "exact", head: true }).eq("status", "pending"),
      supabase.from("email_queue").select("id", { count: "exact", head: true }).eq("status", "failed"),
      supabase.from("email_queue").select("id, recipient_email, subject, error_message, created_at").eq("status", "failed").order("created_at", { ascending: false }).limit(5),
      supabase.from("email_queue").select("id, recipient_email, subject, created_at").eq("status", "pending").order("created_at", { ascending: false }).limit(3),
      supabase.from("email_queue").select("id, recipient_email, subject, sent_at, created_at").eq("status", "sent").order("sent_at", { ascending: false, nullsFirst: false }).limit(3),
      polpoMail.getInboxSnapshot({ limit: 5 }),
      getMailSendUsage({ supabase }),
    ]);
    [pendingResult, failedResult, recentResult, pendingRecentResult, sentRecentResult].forEach(assertOk);
    return {
      pending: pendingResult.count || 0,
      failed: failedResult.count || 0,
      sentToday: usage.sentToday,
      limit: usage.limit,
      remaining: usage.remaining,
      usageSource: usage.source,
      usageSourceLabel: usage.sourceLabel,
      usageNote: usage.note,
      polpoLimits: usage.polpoLimits || null,
      recentFailures: recentResult.data || [],
      recentPending: pendingRecentResult.data || [],
      recentSent: sentRecentResult.data || [],
      polpoUnread: polpo.unread || 0,
      polpoRecent: polpo.recent || [],
      polpoConfigured: Boolean(polpo.configured),
      polpoNeedsReadScope: Boolean(polpo.needsReadScope),
      polpoError: polpo.error || null,
    };
  });

  const notifications = await section("notifications", { count: 0, items: [] }, async () => {
    const result = assertOk(await supabase
      .from("notifications")
      .select("id, type, title, body, link, created_at", { count: "exact" })
      .neq("type", "calendar")
      .is("read_at", null)
      .order("created_at", { ascending: false })
      .limit(5));
    return { count: result.count || 0, items: result.data || [] };
  });

  const team = await section("team", { admins: [], activeSessions: 0 }, async () => {
    const [adminsResult, sessionsResult] = await Promise.all([
      supabase.from("admin_users").select("email, name, last_login, avatar_url, position").order("name"),
      supabase.from("admin_sessions").select("email, expires_at").gt("expires_at", now.toISOString()).limit(500),
    ]);
    const admins = assertOk(adminsResult).data || [];
    const sessions = assertOk(sessionsResult).data || [];
    const activeByEmail = sessions.reduce((map, session) => {
      map[session.email] = (map[session.email] || 0) + 1;
      return map;
    }, {});
    return {
      activeSessions: sessions.length,
      admins: admins.map((admin) => ({
        ...admin,
        activeSessions: activeByEmail[admin.email] || 0,
      })),
    };
  });

  const activity = await section("activity", { items: [] }, async () => {
    const [enrollmentsResult, coursesResult, paymentsResult, ordersResult] = await Promise.all([
      supabase.from("enrollments").select("course_id, created_at, users(name, surname)").order("created_at", { ascending: false }).limit(5),
      supabase.from("courses").select("course_id, title"),
      supabase.from("payments").select("created_at, amount, status, users(name, surname, email)").order("created_at", { ascending: false }).limit(5),
      supabase.from("book_orders").select("id, order_number, email, amount, status, created_at").order("created_at", { ascending: false }).limit(5),
    ]);
    [enrollmentsResult, coursesResult, paymentsResult, ordersResult].forEach(assertOk);
    const courseTitles = new Map((coursesResult.data || []).map((course) => [String(course.course_id), course.title]));
    const items = [
      ...(enrollmentsResult.data || []).map((row) => ({
        type: "enrollment",
        date: row.created_at,
        title: `Nowy zapis: ${fullName(row.users)}`,
        detail: courseTitles.get(String(row.course_id)) || "Kurs",
        href: `${adminPrefix}/kursy`,
      })),
      ...(paymentsResult.data || []).map((row) => ({
        type: "payment",
        date: row.created_at,
        title: `Płatność ${(Number(row.amount) || 0).toFixed(2)} zł`,
        detail: `${fullName(row.users)} · ${paymentStatus(row.status)}`,
        href: `${adminPrefix}/platnosci`,
      })),
      ...(ordersResult.data || []).map((row) => ({
        type: "order",
        date: row.created_at,
        title: `Zamówienie ${row.order_number || row.id}`,
        detail: `${row.email || "Klient"} · ${paymentStatus(row.status)} · ${(Number(row.amount) || 0).toFixed(2)} zł`,
        href: `${adminPrefix}/platnosci/ksiazki/${row.id}`,
      })),
    ].sort((a, b) => new Date(b.date) - new Date(a.date)).slice(0, 8);
    return { items };
  });

  const background = await section("background", {
    activeCourse: null,
    enrollments: 0,
    users: 0,
    revenue30: 0,
    lowStock: [],
    visitsToday: 0,
    visits30: 0,
    series: [],
  }, async () => {
    const [courseResult, usersResult, revenueResult, bookRevenueResult, lowStockResult, visits30Result, visits14Result] = await Promise.all([
      supabase
        .from("courses")
        .select("course_id, title, start_date")
        .eq("is_active", true)
        .order("start_date", { ascending: false, nullsFirst: false })
        .order("course_id", { ascending: true })
        .limit(1),
      supabase.from("users").select("id", { count: "exact", head: true }),
      supabase
        .from("payments")
        .select("amount, paid_at, created_at")
        .eq("status", "paid")
        .or(`paid_at.gte.${monthAgo},created_at.gte.${monthAgo}`),
      supabase
        .from("book_orders")
        // book_orders nie ma kolumny paid_at, więc przychód liczymy od daty zamówienia
        .select("amount, created_at")
        .in("status", ["paid", "shipped", "completed"])
        .gte("created_at", monthAgo),
      supabase.from("products").select("id, name, stock_quantity").lte("stock_quantity", 5).order("stock_quantity").limit(10),
      supabase.from("page_views").select("id", { count: "exact", head: true }).gte("created_at", monthAgo),
      supabase.from("page_views").select("created_at").gte("created_at", twoWeeksAgo.toISOString()).limit(10000),
    ]);
    [courseResult, usersResult, revenueResult, bookRevenueResult, lowStockResult, visits30Result, visits14Result].forEach(assertOk);
    const activeCourse = courseResult.data?.[0] || null;
    let enrollments = 0;
    if (activeCourse) {
      const paidForCourse = assertOk(await supabase
        .from("payments")
        .select("user_id")
        .eq("course_id", activeCourse.course_id)
        .eq("status", "paid"));
      enrollments = new Set(
        (paidForCourse.data || []).map((row) => row.user_id).filter(Boolean)
      ).size;
    }
    const revenue30Rows = [...(revenueResult.data || []), ...(bookRevenueResult.data || [])].filter((row) => {
      const paidAt = row.paid_at || row.created_at;
      return paidAt && paidAt >= monthAgo;
    });
    const visitRows = visits14Result.data || [];
    const todayKey = dayKey(now);
    return {
      activeCourse,
      enrollments,
      users: usersResult.count || 0,
      revenue30: sumAmount(revenue30Rows),
      lowStock: lowStockResult.data || [],
      visitsToday: visitRows.filter((row) => dayKey(row.created_at) === todayKey).length,
      visits30: visits30Result.count || 0,
      series: buildSeries(visitRows, now),
    };
  });

  const summary = summarize({ payments, shipping, invoices, mail, notifications });
  return {
    generatedAt: now.toISOString(),
    summary,
    payments,
    shipping,
    invoices,
    mail,
    notifications,
    team,
    activity,
    background,
  };
}

module.exports = {
  needsInvoice,
  itemsSummary,
  sumAmount,
  mapCoursePayment,
  mapShipment,
  buildSeries,
  summarize,
  getDashboard,
};
