const numeral = require("numeral");
const { isMissingSchemaError } = require("./auditLog");

async function loadPuppeteer() {
  const mod = await import("puppeteer");
  return mod.default || mod;
}

const INVOICE_TIMEZONE = "Europe/Warsaw";
const DEFAULT_INVOICE_INSERT_MAX_RETRIES = 5;

// Per-client in-process fallback lock and sequence cache used only when Postgres RPC
// public.allocate_invoice_sequence(p_year) is not yet applied (see supabase/migrations/20261227_03_shared_runtime_state.sql).
const allocationStates = new WeakMap();
let invoiceRpcFallbackWarned = false;

async function tryAllocateSharedInvoiceSequence(supabase, year) {
  if (!supabase || typeof supabase.rpc !== "function") return null;
  try {
    const { data, error } = await supabase.rpc("allocate_invoice_sequence", { p_year: year });
    if (error) {
      if (isMissingSchemaError(error)) {
        if (!invoiceRpcFallbackWarned) {
          invoiceRpcFallbackWarned = true;
          console.warn(
            "[payments] Funkcja public.allocate_invoice_sequence nie istnieje — fallback do lokalnej blokady + retry 23505. Zastosuj supabase/migrations/20261227_03_shared_runtime_state.sql."
          );
        }
        return null;
      }
      throw toDbError(error, `Błąd przydzielania numeru faktury za ${year}`);
    }
    const seq = Number(data);
    return Number.isSafeInteger(seq) && seq > 0 ? seq : null;
  } catch (err) {
    if (isMissingSchemaError(err)) return null;
    throw err;
  }
}

function getAllocationState(supabase) {
  let state = allocationStates.get(supabase);
  if (!state) {
    state = { queue: Promise.resolve(), lastSeqByYear: new Map() };
    allocationStates.set(supabase, state);
  }
  return state;
}

function withInvoiceAllocationLock(supabase, fn) {
  const state = getAllocationState(supabase);
  const run = state.queue.then(() => fn(state));
  state.queue = run.catch(() => {});
  return run;
}

function getInvoiceYear(date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: INVOICE_TIMEZONE,
    year: "numeric",
  }).formatToParts(date);
  const yearPart = parts.find((p) => p.type === "year");
  return Number(yearPart ? yearPart.value : date.getUTCFullYear());
}

// Jan 1 00:00:00 in Europe/Warsaw is always CET (UTC+1) -> Dec 31 23:00:00.000Z of (year - 1).
function getWarsawYearRange(year) {
  return {
    startIso: new Date(Date.UTC(year - 1, 11, 31, 23, 0, 0, 0)).toISOString(),
    endIso: new Date(Date.UTC(year, 11, 31, 23, 0, 0, 0)).toISOString(),
  };
}

function parseInvoiceSequence(invoiceNumber, year) {
  if (typeof invoiceNumber !== "string") return null;
  const match = invoiceNumber.trim().match(/^FV\/(\d{4})\/(\d+)$/);
  if (!match) return null;
  if (Number(match[1]) !== Number(year)) return null;
  const seq = Number.parseInt(match[2], 10);
  return Number.isSafeInteger(seq) && seq > 0 ? seq : null;
}

function formatInvoiceNumber(year, seq) {
  return `FV/${year}/${String(seq).padStart(4, "0")}`;
}

function isUniqueViolation(error) {
  return String(error?.code || "") === "23505";
}

function isInvoiceNumberConflict(error) {
  if (!isUniqueViolation(error)) return false;
  const detail = [error?.constraint, error?.message, error?.details]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
  if (detail.includes("payment_id") || detail.includes("book_order_id")) {
    return false;
  }
  return true;
}

function resolveNowDate(nowOption) {
  if (typeof nowOption === "function") return new Date(nowOption());
  if (nowOption != null) return new Date(nowOption);
  return new Date();
}

function toDbError(error, prefix) {
  if (error instanceof Error) return error;
  const wrapped = new Error(prefix ? `${prefix}: ${error?.message || String(error)}` : (error?.message || String(error)));
  if (error && typeof error === "object") {
    if (error.code !== undefined) wrapped.code = error.code;
    if (error.details !== undefined) wrapped.details = error.details;
    if (error.hint !== undefined) wrapped.hint = error.hint;
  }
  return wrapped;
}

async function fetchMaxInvoiceSequence(supabase, year) {
  const { startIso, endIso } = getWarsawYearRange(year);
  const { data, error } = await supabase
    .from("invoices")
    .select("invoice_number")
    .gte("created_at", startIso)
    .lt("created_at", endIso);

  if (error) {
    console.error(`[generateInvoiceNumber] Błąd odczytu numeracji faktur za ${year}:`, error.message);
    throw toDbError(error, `Błąd odczytu numeracji faktur za ${year}`);
  }

  let maxSeq = 0;
  for (const row of data || []) {
    const seq = parseInvoiceSequence(row?.invoice_number, year);
    if (seq !== null && seq > maxSeq) maxSeq = seq;
  }
  return maxSeq;
}

// ── BEZPIECZEŃSTWO (injection w PDF) ─────────────────────────
// Dane nabywcy i pozycje faktury pochodzą z formularza checkoutu,
// czyli od użytkownika. Wszystko ląduje w HTML renderowanym przez
// serwerowy Chromium — bez escapowania atakujący mógł wstrzyknąć
// własny HTML/JS do faktury. Dlatego KAŻDA wartość z zewnątrz
// przechodzi przez esc() przed wstawieniem do szablonu.
const esc = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => (
    { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]
  ));

// adres bywa wielolinijkowy (\n z checkoutu) — po escapowaniu zamieniamy na <br>
const escNl2br = (s) => esc(s).replace(/\r?\n/g, "<br>");

// liczby z jsonb mogą przyjść jako string — przepuszczamy tylko sensowne znaki
const escNum = (v) => esc(String(v ?? "").replace(/[^\d.,\s-]/g, ""));

async function generateInvoiceNumber(supabase, options = {}) {
  const year = getInvoiceYear(resolveNowDate(options.now));
  const sharedSeq = await tryAllocateSharedInvoiceSequence(supabase, year);
  if (sharedSeq !== null) {
    return formatInvoiceNumber(year, sharedSeq);
  }
  return withInvoiceAllocationLock(supabase, async (state) => {
    const dbMax = await fetchMaxInvoiceSequence(supabase, year);
    const inMemMax = state.lastSeqByYear.get(year) || 0;
    const next = Math.max(dbMax, inMemMax) + 1;
    state.lastSeqByYear.set(year, next);
    return formatInvoiceNumber(year, next);
  });
}

async function insertInvoiceWithNumber(supabase, buildRow, options = {}) {
  const maxRetries = Math.max(
    1,
    Number(options.maxRetries) || DEFAULT_INVOICE_INSERT_MAX_RETRIES
  );

  return withInvoiceAllocationLock(supabase, async (state) => {
    let minNextSeq = 0;
    let lastError = null;

    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      const year = getInvoiceYear(resolveNowDate(options.now));
      const sharedSeq = await tryAllocateSharedInvoiceSequence(supabase, year);
      let nextSeq;
      if (sharedSeq !== null) {
        nextSeq = Math.max(sharedSeq, minNextSeq);
      } else {
        const dbMax = await fetchMaxInvoiceSequence(supabase, year);
        const inMemMax = state.lastSeqByYear.get(year) || 0;
        nextSeq = Math.max(dbMax + 1, inMemMax + 1, minNextSeq);
      }
      const invoiceNumber = formatInvoiceNumber(year, nextSeq);
      const row =
        typeof buildRow === "function"
          ? buildRow(invoiceNumber)
          : { ...buildRow, invoice_number: invoiceNumber };

      const { data: invoice, error } = await supabase
        .from("invoices")
        .insert(row)
        .select()
        .single();

      if (!error) {
        if (!invoice) {
          throw new Error("Nie udało się zapisać faktury w bazie danych (brak rekordu).");
        }
        state.lastSeqByYear.set(year, nextSeq);
        return invoice;
      }

      lastError = error;
      if (isUniqueViolation(error)) {
        if (!isInvoiceNumberConflict(error)) {
          throw new Error("Faktura jest już wystawiona dla tej operacji.");
        }
        console.warn(
          `[insertInvoiceWithNumber] Konflikt numeru faktury ${invoiceNumber} (23505), próba ${attempt}/${maxRetries}`
        );
        state.lastSeqByYear.set(year, nextSeq);
        minNextSeq = nextSeq + 1;
        continue;
      }

      console.error("[insertInvoiceWithNumber] Błąd zapisu faktury:", error.message);
      throw toDbError(error, "Błąd zapisu faktury");
    }

    console.error(
      "[insertInvoiceWithNumber] Wyczerpano próby nadania unikalnego numeru faktury:",
      lastError?.message
    );
    throw lastError
      ? toDbError(lastError, "Nie udało się nadać unikalnego numeru faktury")
      : new Error("Nie udało się nadać unikalnego numeru faktury.");
  });
}

const DEFAULT_SELLER = {
  name: "Europejska Fundacja ds. Szkolenia w Anestezjologii",
  address: "ul. Sokolnicka 56, 62-021 Paczkowo",
  nip: "777-314-61-00",
  bankAccount: "47 1140 2004 0000 3202 8319 5381",
  email: process.env.ORG_EMAIL || "sekretariat@ceea.org.pl",
};

function resolveSellerInfo(company) {
  if (!company) return DEFAULT_SELLER;
  const streetLine = [company.street, company.number_home].filter(Boolean).join(" ").trim();
  const cityLine = [company.zip_code, company.city].filter(Boolean).join(" ").trim();
  const address = [streetLine, cityLine].filter(Boolean).join(", ");
  return {
    name: company.name_company || DEFAULT_SELLER.name,
    address: address || DEFAULT_SELLER.address,
    nip: company.nip || DEFAULT_SELLER.nip,
    bankAccount: company.bank_account || DEFAULT_SELLER.bankAccount,
    email: company.email || DEFAULT_SELLER.email,
  };
}

function invoiceTemplate(inv, courseName, userEmail, seller = DEFAULT_SELLER) {
  const items = inv.items || [];
  const fmt = (n) => numeral(n).format("0,0.00");
  const s = seller || DEFAULT_SELLER;
  const heading = courseName || items[0]?.name || "Udział w kursie";

  const rows = items.map((it, i) => `
    <tr>
      <td>${i + 1}</td>
      <td>${esc(it.name)}</td>
      <td>${escNum(it.quantity)}</td>
      <td>${esc(it.unit)}</td>
      <td>${fmt(it.net_price)}</td>
      <td>${escNum(it.vat_rate)}%</td>
      <td>${fmt(it.vat_amount)}</td>
      <td>${fmt(it.gross_price)}</td>
    </tr>`
  ).join("");

  return `<!DOCTYPE html>
<html lang="pl">
<head>
  <meta charset="UTF-8">
  <style>
    @page { size: A4; margin: 20mm; }
    body { font-family: Arial, Helvetica, sans-serif; font-size: 12px; color: #333; line-height: 1.5; margin: 0; }
    .header { display: flex; justify-content: space-between; align-items: flex-start; margin-bottom: 30px; }
    .logo { font-size: 24px; font-weight: bold; color: #c0392b; }
    .meta { text-align: right; font-size: 11px; color: #555; }
    h1 { font-size: 18px; margin: 0 0 15px; color: #c0392b; }
    .box { border: 1px solid #ddd; padding: 12px; margin-bottom: 15px; border-radius: 4px; }
    .box strong { display: block; margin-bottom: 4px; font-size: 11px; text-transform: uppercase; color: #777; }
    table { width: 100%; border-collapse: collapse; margin: 15px 0; }
    th { background: #f7f7f7; padding: 8px; text-align: left; font-size: 11px; border-bottom: 2px solid #c0392b; }
    td { padding: 8px; border-bottom: 1px solid #eee; }
    .totals { margin-top: 15px; text-align: right; }
    .totals div { margin: 3px 0; }
    .totals .big { font-size: 14px; font-weight: bold; color: #c0392b; }
    .footer { margin-top: 40px; font-size: 10px; color: #777; border-top: 1px solid #ddd; padding-top: 10px; }
  </style>
</head>
<body>
  <div class="header">
    <div class="logo">CEEA Poznań</div>
    <div class="meta">
      Faktura VAT nr <strong>${esc(inv.invoice_number)}</strong><br>
      Data wystawienia: ${esc(inv.issue_date)}<br>
      Termin płatności: ${esc(inv.due_date)}
    </div>
  </div>
  <div style="display:flex; gap:15px;">
    <div class="box" style="flex:1;">
      <strong>Sprzedawca</strong>
      ${esc(s.name)}<br>
      ${esc(s.address)}<br>
      NIP: ${esc(s.nip)}
    </div>
    <div class="box" style="flex:1;">
      <strong>Nabywca</strong>
      ${esc(inv.buyer_name)}<br>
      ${escNl2br(inv.buyer_address)}<br>
      ${inv.buyer_nip ? `NIP: ${esc(inv.buyer_nip)}` : ""}
    </div>
  </div>
  <h1>${esc(heading)}</h1>
  <table>
    <thead>
      <tr>
        <th>Lp.</th><th>Nazwa</th><th>Ilość</th><th>j.m.</th>
        <th>Cena netto</th><th>VAT</th><th>Kwota VAT</th><th>Wartość brutto</th>
      </tr>
    </thead>
    <tbody>${rows}</tbody>
  </table>
  <div class="totals">
    <div>Razem netto: ${fmt(inv.total_net)} zł</div>
    <div>Razem VAT: ${fmt(inv.total_vat)} zł</div>
    <div class="big">Do zapłaty: ${fmt(inv.total_gross)} zł</div>
  </div>
  <div class="footer">
    Konto: ${esc(s.bankAccount)}<br>
    Tytuł: ${esc(inv.invoice_number)}<br>
    kontakt: ${esc(s.email)}
  </div>
</body>
</html>`;
}

async function resolveInvoiceTitle(supabase, inv) {
  if (inv.payment_id) {
    try {
      const { data: payment } = await supabase
        .from("payments")
        .select("course_id, courses(title)")
        .eq("id", inv.payment_id)
        .maybeSingle();
      if (payment?.courses?.title) return payment.courses.title;
      if (payment?.course_id) {
        const { data: course } = await supabase
          .from("courses")
          .select("title")
          .eq("course_id", payment.course_id)
          .maybeSingle();
        if (course?.title) return course.title;
      }
    } catch (_) { /* fallback below */ }
  }
  if (inv.book_order_id) {
    try {
      const { data: order } = await supabase
        .from("book_orders")
        .select("order_number")
        .eq("id", inv.book_order_id)
        .maybeSingle();
      if (order?.order_number) return `Zamówienie książek ${order.order_number}`;
      return "Zamówienie książek";
    } catch (_) {
      return "Zamówienie książek";
    }
  }
  return inv.items?.[0]?.name || "Udział w kursie";
}

async function generateInvoicePDF(supabase, invoiceId) {
  const { data: inv, error: invError } = await supabase
    .from("invoices")
    .select("*")
    .eq("id", invoiceId)
    .single();

  if (invError) throw invError;
  if (!inv) throw new Error("Brak faktury");

  const [userRes, companyRes, resolvedTitle] = await Promise.all([
    inv.user_id
      ? supabase.from("users").select("email").eq("id", inv.user_id).maybeSingle()
      : Promise.resolve({ data: null }),
    (async () => {
      try {
        const result = await supabase.from("company_settings").select("*").eq("id", 1).maybeSingle();
        if (result?.error) return { data: null };
        return result;
      } catch (_) {
        return { data: null };
      }
    })(),
    resolveInvoiceTitle(supabase, inv),
  ]);

  const seller = resolveSellerInfo(companyRes?.data);
  const html = invoiceTemplate(inv, resolvedTitle, userRes?.data?.email || null, seller);

  // M6: sandbox on by default; set PUPPETEER_NO_SANDBOX=1 only on hosts that require it.
  // Residual: HTML is escaped + all network aborted (request interception below).
  const launchArgs =
    process.env.PUPPETEER_NO_SANDBOX === "1" ? ["--no-sandbox"] : [];
  const puppeteer = await loadPuppeteer();
  const browser = await puppeteer.launch({ headless: "new", args: launchArgs });
  try {
    const page = await browser.newPage();

    // Tarcza nr 2: faktura jest w 100% self-contained, więc odcinamy
    // WSZYSTKIE żądania sieciowe — gdyby kiedykolwiek do HTML-a wszedł
    // zewnętrzny zasób/skrypt (błąd w escapowaniu, nowy kod), nie wykona się.
    await page.setRequestInterception(true);
    page.on("request", (req) => {
      const url = req.url();
      if (url.startsWith("data:") || url.startsWith("about:")) return req.continue();
      return req.abort();
    });

    await page.setContent(html, { waitUntil: "domcontentloaded" });
    const pdfBytes = await page.pdf({ format: "A4", printBackground: true });
    const pdfBuffer = Buffer.from(pdfBytes);

    return { pdfBuffer, invoice: inv };
  } finally {
    await browser.close(); // przy błędzie renderu proces Chromium nie zostaje w tle
  }
}

module.exports = {
  generateInvoiceNumber,
  insertInvoiceWithNumber,
  generateInvoicePDF,
  invoiceTemplate,
  resolveSellerInfo,
  resolveInvoiceTitle,
  getInvoiceYear,
  getWarsawYearRange,
  parseInvoiceSequence,
};
