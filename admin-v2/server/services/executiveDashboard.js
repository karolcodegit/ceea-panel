const polpoMail = require("./polpoMail");
const { getMailSendUsage, EMAIL_DAILY_LIMIT } = require("../../../services/mailUsage");
const { paymentStatus } = require("../view-helpers");

function dayKey(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function sumAmount(rows) {
  return (rows || []).reduce((sum, row) => sum + (Number(row.amount) || 0), 0);
}

function buildDailySeries(now, days, rows, getDate, getValue = () => 1) {
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  start.setDate(start.getDate() - days + 1);
  const buckets = new Map();
  for (let i = 0; i < days; i++) {
    const date = new Date(start);
    date.setDate(start.getDate() + i);
    buckets.set(dayKey(date), 0);
  }
  (rows || []).forEach((row) => {
    const key = dayKey(getDate(row));
    if (!buckets.has(key)) return;
    buckets.set(key, buckets.get(key) + getValue(row));
  });
  return Array.from(buckets.entries()).map(([date, value]) => ({
    date,
    label: `${Number(date.slice(8, 10))}.${Number(date.slice(5, 7))}`,
    value: Math.round(value * 100) / 100,
  }));
}

function paymentAt(row) {
  return row.paid_at || row.created_at;
}

async function getExecutiveDashboard({ supabase, now = new Date(), adminPrefix = "" }) {
  const monthAgo = new Date(now.getTime() - 30 * 864e5).toISOString();
  const prefix = adminPrefix || "";

  const empty = {
    kpis: {},
    charts: { revenue30: [], visits14: [], paymentMix: [] },
    queues: {},
    polpo: { configured: false, unread: 0, recent: [], needsReadScope: false, error: null },
    mailLocal: {
      pending: 0,
      failed: 0,
      sentToday: 0,
      limit: EMAIL_DAILY_LIMIT,
      remaining: EMAIL_DAILY_LIMIT,
      usageSource: "none",
      usageSourceLabel: "",
      usageNote: null,
      polpoLimits: null,
    },
    activeCourse: null,
    infra: [],
    generatedAt: now.toISOString(),
  };

  try {
    const [
      activeCourseResult,
      paidPaymentsResult,
      allPaymentsResult,
      pendingCourseResult,
      pendingBookResult,
      toShipResult,
      invoiceCandidatesResult,
      usersResult,
      visitsResult,
      productsResult,
      queuePendingResult,
      queueFailedResult,
      mailUsageResult,
      polpo,
    ] = await Promise.all([
      supabase
        .from("courses")
        .select("course_id, title, start_date")
        .eq("is_active", true)
        .order("start_date", { ascending: false, nullsFirst: false })
        .order("course_id", { ascending: true })
        .limit(1),
      supabase
        .from("payments")
        .select("amount, paid_at, created_at, status, course_id, user_id")
        .eq("status", "paid")
        .or(`paid_at.gte.${monthAgo},created_at.gte.${monthAgo}`),
      supabase.from("payments").select("status").limit(2000),
      supabase
        .from("payments")
        .select("id", { count: "exact", head: true })
        .in("status", ["awaiting_payment", "awaiting_transfer"]),
      supabase
        .from("book_orders")
        .select("id", { count: "exact", head: true })
        .in("status", ["new", "awaiting_payment", "awaiting_transfer"]),
      supabase
        .from("book_orders")
        .select("id, shipped_at")
        .eq("status", "paid")
        .is("shipped_at", null)
        .limit(300),
      supabase
        .from("payments")
        .select("id, payload, invoice_id")
        .is("invoice_id", null)
        .limit(500),
      supabase.from("users").select("id", { count: "exact", head: true }),
      supabase
        .from("page_views")
        .select("created_at")
        .gte("created_at", new Date(now.getTime() - 30 * 864e5).toISOString())
        .limit(20000),
      supabase.from("products").select("id, name, stock_quantity").lte("stock_quantity", 5).order("stock_quantity").limit(8),
      supabase.from("email_queue").select("id", { count: "exact", head: true }).eq("status", "pending"),
      supabase.from("email_queue").select("id", { count: "exact", head: true }).eq("status", "failed"),
      getMailSendUsage({ supabase }),
      polpoMail.getInboxSnapshot({ limit: 5 }),
    ]);

    const activeCourse = activeCourseResult.data?.[0] || null;
    let paidOnActive = 0;
    if (activeCourse) {
      const paidUsers = await supabase
        .from("payments")
        .select("user_id")
        .eq("course_id", activeCourse.course_id)
        .eq("status", "paid");
      paidOnActive = new Set((paidUsers.data || []).map((row) => row.user_id).filter(Boolean)).size;
    }

    const revenueRows = (paidPaymentsResult.data || []).filter((row) => {
      const at = paymentAt(row);
      return at && at >= monthAgo;
    });
    const revenue30 = sumAmount(revenueRows);
    const revenueSeries = buildDailySeries(now, 30, revenueRows, paymentAt, (row) => Number(row.amount) || 0);

    const statusCounts = {};
    (allPaymentsResult.data || []).forEach((row) => {
      const key = row.status || "unknown";
      statusCounts[key] = (statusCounts[key] || 0) + 1;
    });
    const paymentMix = Object.entries(statusCounts)
      .map(([status, count]) => ({ status, label: paymentStatus(status), count }))
      .sort((a, b) => b.count - a.count);

    const visitRows = visitsResult.data || [];
    const startToday = new Date(now);
    startToday.setHours(0, 0, 0, 0);
    const visitsToday = visitRows.filter((row) => new Date(row.created_at) >= startToday).length;
    const visits30 = visitRows.length;
    const visitsSeries = buildDailySeries(now, 14, visitRows, (row) => row.created_at);

    const needsInvoice = (payload) => {
      const p = payload || {};
      return Boolean(
        p.wantsInvoice === true ||
        p.wantsInvoice === "true" ||
        String(p.InvoiceName || p.invoiceName || "").trim() ||
        String(p.InvoiceNip || p.invoiceNip || "").trim()
      );
    };
    const invoicesDue = (invoiceCandidatesResult.data || []).filter(
      (row) => needsInvoice(row.payload) && !row.invoice_id
    ).length;

    const awaitingPayments = (pendingCourseResult.count || 0) + (pendingBookResult.count || 0);
    const toShip = (toShipResult.data || []).length;

    return {
      generatedAt: now.toISOString(),
      activeCourse: activeCourse
        ? { id: activeCourse.course_id, title: activeCourse.title, paidParticipants: paidOnActive }
        : null,
      kpis: {
        revenue30,
        paidOnActive,
        awaitingPayments,
        toShip,
        invoicesDue,
        usersTotal: usersResult.count || 0,
        visitsToday,
        visits30,
        polpoUnread: polpo.unread || 0,
        mailFailed: queueFailedResult.count || 0,
      },
      charts: {
        revenue30: revenueSeries,
        visits14: visitsSeries,
        paymentMix,
      },
      queues: {
        awaiting: { count: awaitingPayments, href: `${prefix}/platnosci/oczekujace` },
        shipping: { count: toShip, href: `${prefix}/platnosci/do-wyslania` },
        invoices: { count: invoicesDue, href: `${prefix}/faktury/do-wystawienia` },
        payments: { href: `${prefix}/platnosci` },
        pulpit: { href: `${prefix}/pulpit` },
        polpo: { href: "https://polpomail.com" },
      },
      polpo: {
        configured: Boolean(polpo.configured),
        unread: polpo.unread || 0,
        needsReadScope: Boolean(polpo.needsReadScope),
        error: polpo.error || null,
        recent: polpo.recent || [],
      },
      mailLocal: {
        pending: queuePendingResult.count || 0,
        failed: queueFailedResult.count || 0,
        sentToday: mailUsageResult.sentToday || 0,
        limit: mailUsageResult.limit || EMAIL_DAILY_LIMIT,
        remaining: mailUsageResult.remaining != null
          ? mailUsageResult.remaining
          : Math.max(0, (mailUsageResult.limit || EMAIL_DAILY_LIMIT) - (mailUsageResult.sentToday || 0)),
        usageSource: mailUsageResult.source || "none",
        usageSourceLabel: mailUsageResult.sourceLabel || "",
        usageNote: mailUsageResult.note || null,
        polpoLimits: mailUsageResult.polpoLimits || null,
      },
      lowStock: productsResult.data || [],
      infra: [
        { name: "Supabase", ok: usersResult.count != null, desc: "Baza danych" },
        { name: "Polpo Mail", ok: !!(process.env.POLPO_MAIL_TOKEN_READ && process.env.POLPO_MAIL_TOKEN), desc: "Poczta API / SMTP" },
        { name: "Cloudinary", ok: !!(process.env.CLOUDINARY_CLOUD_NAME && process.env.CLOUDINARY_UPLOAD_PRESET), desc: "Media" },
        { name: "InPost ShipX", ok: !!(process.env.INPOST_API_TOKEN && process.env.INPOST_ORG_ID), desc: process.env.INPOST_ENV === "production" ? "Produkcja" : "Sandbox" },
        { name: "GA4", ok: !!(process.env.GA4_PROPERTY_ID && (process.env.GA4_CREDENTIALS_JSON_B64 || process.env.GA4_CLIENT_EMAIL)), desc: "Analytics" },
      ],
    };
  } catch (error) {
    console.error("[executive-dashboard]", error.message || error);
    return { ...empty, error: error.message || "Błąd pulpitu ownerskiego" };
  }
}

module.exports = { getExecutiveDashboard, buildDailySeries, paymentAt };
