const { needsInvoice } = require("./payments");

async function listInvoices(supabase, { status = "all", courseId = "", q = "" } = {}) {
  const [paymentsResult, coursesResult] = await Promise.all([
    supabase
      .from("payments")
      .select("id, order_number, amount, status, course_id, payload, invoice_id, created_at, users(name, surname, email), courses(title)")
      .order("created_at", { ascending: false })
      .limit(500),
    supabase.from("courses").select("course_id, title").order("title"),
  ]);
  if (paymentsResult.error) throw paymentsResult.error;
  if (coursesResult.error) throw coursesResult.error;

  const invoicesResult = await supabase.from("invoices").select("*").order("created_at", { ascending: false });
  if (invoicesResult.error) throw invoicesResult.error;
  const byPayment = new Map((invoicesResult.data || []).filter((invoice) => invoice.payment_id).map((invoice) => [invoice.payment_id, invoice]));
  const search = q.trim().toLowerCase();

  const items = (paymentsResult.data || [])
    .filter((payment) => needsInvoice(payment))
    .map((payment) => {
      const payload = payment.payload || {};
      const invoice = byPayment.get(payment.id) || null;
      const ksef = (invoice?.ksef_status || "not_sent").toLowerCase();
      return {
        id: payment.id,
        orderNumber: payment.order_number || payment.id,
        participant: [payment.users?.name, payment.users?.surname].filter(Boolean).join(" ") || payment.users?.email || "—",
        email: payment.users?.email || "",
        buyerName: payload.InvoiceName || payload.invoiceName || "",
        nip: payload.InvoiceNip || payload.invoiceNip || "",
        address: [
          [payload.InvoiceStreet || payload.invoiceStreet, payload.InvoiceNumberHome || payload.invoiceNumberHome].filter(Boolean).join(" "),
          [payload.InvoiceZipCode || payload.invoiceZipCode, payload.InvoiceCity || payload.invoiceCity].filter(Boolean).join(" "),
        ].filter(Boolean).join(", "),
        course: payment.courses?.title || "",
        courseId: payment.course_id,
        amount: Number(payment.amount) || 0,
        status: payment.status,
        invoice,
        ksef,
        createdAt: payment.created_at,
      };
    })
    .filter((item) => {
      const matchesSearch = !search || [item.participant, item.email, item.buyerName, item.nip, item.orderNumber].filter(Boolean).join(" ").toLowerCase().includes(search);
      const matchesCourse = !courseId || String(item.courseId) === String(courseId);
      const matchesStatus = status === "all" || (status === "missing" && !item.invoice) || (status === "pdf" && item.invoice && item.ksef === "not_sent") || (status === "ksef" && item.ksef !== "not_sent");
      return matchesSearch && matchesCourse && matchesStatus;
    });

  return { items, courses: coursesResult.data || [] };
}

/** Only payments needing an invoice that have none yet (filter key: status=missing, UI: do wystawienia). */
async function listPendingInvoices(supabase, { courseId = "", q = "" } = {}) {
  const data = await listInvoices(supabase, { status: "missing", courseId, q });
  const items = data.items.map((item) => ({
    ...item,
    invoiceStatus: "missing",
    invoiceStatusLabel: "do wystawienia",
    href: `/platnosci/kursy/${item.id}`,
    createAction: `/faktury/${item.id}/faktura`,
  }));
  return {
    items,
    courses: data.courses,
    summary: {
      count: items.length,
      amount: items.reduce((sum, item) => sum + item.amount, 0),
    },
  };
}

function toExportRows(items) {
  return items.map((item) => ({
    "Numer faktury": item.invoice?.invoice_number || "",
    "Status KSeF": item.invoice ? item.ksef : "Nie wystawiona",
    "Uczestnik": item.participant,
    "E-mail": item.email,
    "Nabywca": item.buyerName,
    "NIP": item.nip,
    "Adres nabywcy": item.address,
    "Kurs": item.course,
    "Kwota (PLN)": item.amount,
    "Status płatności": item.status,
  }));
}

function toCsv(rows) {
  if (!rows.length) return "\uFEFF";
  const headers = Object.keys(rows[0]);
  const escapeCell = (value) => {
    const text = String(value ?? "");
    return /["\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  };
  return "\uFEFF" + [headers.join(";"), ...rows.map((row) => headers.map((key) => escapeCell(row[key])).join(";"))].join("\n");
}

module.exports = { listInvoices, listPendingInvoices, toExportRows, toCsv };
