// services/agent/transferConfirmations.js — potwierdzenia przelewów i prośby o wysyłkę z czatu
// Tekst od klienta NIGDY nie oznacza zamówienia jako opłacone. Zatwierdzeniem jest dopiero
// akcja „Zaksięguj wpłatę” w panelu; ona wywołuje handlePaymentApproved().

const { isMissingSchemaError } = require("../auditLog");
const { getTemplate } = require("../email");

const TABLE = "chat_transfer_confirmations";
const PUBLIC_COLUMNS = "id, created_at, kind, order_kind, order_id, status, approved_at, emails";
const ADMIN_COLUMNS = `${PUBLIC_COLUMNS}, order_number, confirmation_text, file_type, analysis, approved_by`;
const MAX_PENDING_PER_ORDER = 3;
const PANEL_URL = process.env.PANEL_URL || "https://panel.ceea.org.pl";

// Adresy pochodzą wyłącznie z tabeli employees (panel → Pracownicy).
const TOMASZ = { name: "Tomasz", surname: "Koszel" };
const NATALIA = { name: "Natalia", surname: "Znojkiewicz" };
const REMINDERS = {
  book: [
    { template: "transfer_booked", person: TOMASZ },
    { template: "ship_parcel", person: NATALIA },
  ],
  course: [{ template: "transfer_booked", person: TOMASZ }],
};

const KEYWORD_RE = /przelew|potwierdzen|transakcj|operacj|zlecen|nadawc|odbiorc|rachun|konto(?!\p{L})|tytu[łl]|kwota|iban|transfer|(?<!\p{L})bank/iu;
const ACCOUNT_RE = /(?:PL\s?)?\d{2}(?:[ -]?\d{4}){6}(?!\d)/gi;
const DATE_RE =
  /(?<!\d)(?:\d{1,2}[.\-/]\d{1,2}[.\-/]\d{2,4}|\d{4}-\d{2}-\d{2}|\d{1,2}\s+(?:stycz|lut|mar|kwie|maj|czerw|lip|sierp|wrze|pa[zź]dz|listop|grud)\p{L}*(?:\s+\d{4})?)(?!\d)/giu;
const AMOUNT_RE = /(?<![\d.,])(\d{1,3}(?:[ \u00a0]\d{3})+|\d{1,6})(?:[.,](\d{2}))?(?!\d)\s*(zł|pln)?/giu;

function emailsEnabled() {
  return process.env.CHAT_TRANSFER_EMAILS_ENABLED === "true";
}

function maskAccounts(text) {
  return String(text).replace(ACCOUNT_RE, "[numer rachunku]");
}

function findAmounts(text) {
  const amounts = [];
  for (const [, whole, cents, currency] of text.matchAll(AMOUNT_RE)) {
    if (!cents && !currency) continue;
    amounts.push(Number(`${whole.replace(/\D/g, "")}.${cents || "00"}`));
  }
  return amounts;
}

/**
 * Kontrola deterministyczna: odrzuca puste i niezwiązane teksty. Wynik „ok” znaczy tylko
 * „warto pokazać administratorowi”, nie „przelew dotarł”.
 * @returns {{ ok: boolean, reason?: 'empty'|'unrelated'|'no_details', checks: object }}
 */
function analyzeConfirmation(text, order = {}) {
  const raw = String(text || "").trim();
  if (!raw) return { ok: false, reason: "empty", checks: {} };

  const orderNumber = String(order.orderNumber || "").trim();
  const hasOrderNumber = !!orderNumber && raw.toLowerCase().includes(orderNumber.toLowerCase());
  const hasAccount = raw.match(ACCOUNT_RE) !== null;
  const hasDate = raw.match(DATE_RE) !== null;
  let rest = raw.replace(ACCOUNT_RE, " ").replace(DATE_RE, " ");
  if (hasOrderNumber) rest = rest.toLowerCase().split(orderNumber.toLowerCase()).join(" ");
  const amounts = findAmounts(rest);
  const expected = Number(order.amount) || 0;
  const checks = {
    orderNumber: hasOrderNumber,
    account: hasAccount,
    date: hasDate,
    amount: amounts.length > 0,
    amountMatches: expected > 0 && amounts.some((a) => Math.abs(a - expected) < 0.005),
  };

  const keyword = KEYWORD_RE.test(raw);
  const evidence = [hasOrderNumber, hasAccount, hasDate, amounts.length > 0].filter(Boolean).length;
  if (evidence >= 2 && (keyword || hasAccount)) return { ok: true, checks };
  return { ok: false, reason: keyword ? "no_details" : "unrelated", checks };
}

const FILE_SIGNATURES = {
  "application/pdf": (b) => b.subarray(0, 5).toString("latin1") === "%PDF-",
  "image/png": (b) => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
  "image/jpeg": (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
};
const FILE_TYPES = Object.keys(FILE_SIGNATURES);
const MAX_FILE_BYTES = 3 * 1024 * 1024;

function isAcceptedFile(file) {
  return (
    Buffer.isBuffer(file?.data) &&
    file.data.length > 0 &&
    file.data.length <= MAX_FILE_BYTES &&
    Object.prototype.hasOwnProperty.call(FILE_SIGNATURES, file.type) &&
    FILE_SIGNATURES[file.type](file.data)
  );
}

function logDbError(scope, error) {
  console.error(
    isMissingSchemaError(error)
      ? `[transfer-confirmations] ${scope}: brak tabeli public.${TABLE} — uruchom supabase/migrations/20261228_chat_transfer_confirmations.sql w Supabase SQL Editor.`
      : `[transfer-confirmations] ${scope}: ${error.message}`
  );
}

/** Błąd bazy lub brak tabeli = null, nigdy wyjątek: czat i panel mają działać dalej. */
async function safely(scope, run) {
  try {
    const { data, error } = await run();
    if (error) throw error;
    return data;
  } catch (error) {
    logDbError(scope, error);
    return null;
  }
}

async function save(supabase, { kind, order, text = null, file = null, analysis = {} }) {
  const row = {
    kind,
    order_kind: order.orderKind,
    order_id: String(order.id),
    order_number: order.orderNumber || null,
    confirmation_text: text,
    file_type: file?.type || null,
    file_base64: file ? file.data.toString("base64") : null,
    analysis,
    status: kind === "confirmation" ? "pending" : "noted",
  };
  return (await safely("zapis", () => supabase.from(TABLE).insert(row).select("id"))) !== null;
}

/** @returns {Promise<object[]|null>} najnowsze pierwsze; null = tabela niedostępna */
async function listForOrders(supabase, orders, { admin = false } = {}) {
  const ids = [...new Set(orders.map((o) => String(o.id)))];
  if (!ids.length) return [];
  const rows = await safely("odczyt", () =>
    supabase
      .from(TABLE)
      .select(admin ? ADMIN_COLUMNS : PUBLIC_COLUMNS)
      .in("order_id", ids)
      .order("created_at", { ascending: false })
  );
  return rows && rows.filter((row) => orders.some((o) => o.orderKind === row.order_kind && String(o.id) === row.order_id));
}

async function getFile(supabase, id) {
  const rows = await safely("plik", () => supabase.from(TABLE).select("file_type, file_base64").eq("id", id).limit(1));
  const row = rows?.[0];
  if (!row?.file_base64 || !FILE_TYPES.includes(row.file_type)) return null;
  return { type: row.file_type, data: Buffer.from(row.file_base64, "base64") };
}

async function reject(supabase, id) {
  const rows = await safely("odrzucenie", () =>
    supabase.from(TABLE).update({ status: "rejected" }).eq("id", id).eq("status", "pending").select("id, order_kind, order_id")
  );
  return rows?.[0] || null;
}

async function findPerson(supabase, { name, surname }) {
  const rows = await safely("pracownicy", () =>
    supabase.from("employees").select("name, surname, email").eq("name", name).eq("surname", surname).eq("is_active", true)
  );
  const email = String(rows?.[0]?.email || "").trim();
  return /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/.test(email) ? email : null;
}

async function prepareReminder(supabase, emailQueue, { template, person }, { orderKind, orderId, orderNumber }) {
  const to = `${person.name} ${person.surname}`;
  const email = await findPerson(supabase, person);
  if (!email) {
    console.error(`[transfer-confirmations] Brak adresu e-mail: ${to} (panel → Pracownicy).`);
    return { template, to, state: "missing_address" };
  }
  const tpl = getTemplate(template);
  const defaults = tpl.defaults({ course: null });
  const path = orderKind === "book" ? "ksiazki" : "kursy";
  const mail = tpl.render({
    subject: defaults.subject,
    preheader: defaults.preheader,
    values: {
      ...defaults.values,
      orderNumber: orderNumber || String(orderId),
      panelUrl: `${PANEL_URL}/ceea-poznan-admin/platnosci/${path}/${orderId}`,
    },
    recipient: { firstName: person.name },
  });
  if (!emailsEnabled()) return { template, to, state: "disabled" };
  try {
    await emailQueue.enqueue({
      recipientEmail: email,
      recipientName: to,
      subject: mail.subject,
      html: mail.html,
      text: mail.text,
      courseId: null,
      templateKey: template,
    });
    return { template, to, state: "queued" };
  } catch (error) {
    console.error(`[transfer-confirmations] kolejka (${template}):`, error.message);
    return { template, to, state: "failed" };
  }
}

/**
 * Wywoływane po udanym „Zaksięguj wpłatę”. Zmiana pending → approved jest warunkowa,
 * więc ponowne kliknięcie nie przygotuje maili drugi raz.
 * @returns {Promise<null|{ emails: object[] }>} null = do tej wpłaty nie było potwierdzenia z czatu
 */
async function handlePaymentApproved({ supabase, emailQueue, orderKind, orderId, approvedBy }) {
  const approved = await safely("zatwierdzenie", () =>
    supabase
      .from(TABLE)
      .update({ status: "approved", approved_at: new Date().toISOString(), approved_by: approvedBy || null })
      .eq("order_kind", orderKind)
      .eq("order_id", String(orderId))
      .eq("kind", "confirmation")
      .eq("status", "pending")
      .select("id, order_number")
  );
  if (!approved?.length) return null;

  const emails = [];
  for (const reminder of REMINDERS[orderKind]) {
    emails.push(await prepareReminder(supabase, emailQueue, reminder, { orderKind, orderId, orderNumber: approved[0].order_number }));
  }
  await safely("zapis maili", () =>
    supabase.from(TABLE).update({ emails }).in("id", approved.map((row) => row.id)).select("id")
  );
  return { emails };
}

const EMAIL_STATES = {
  queued: "w kolejce do wysyłki",
  disabled: "przygotowane, wysyłka wyłączona",
  missing_address: "brak adresu w Pracownikach",
  failed: "błąd kolejki, nie wysłano",
};

function describeEmails(emails) {
  return (emails || []).map((e) => `${e.to}: ${EMAIL_STATES[e.state] || e.state}`).join("; ");
}

const warsawDay = (date) => new Date(date).toLocaleDateString("sv-SE", { timeZone: "Europe/Warsaw" });

/** Zdanie dla klienta o jego potwierdzeniu; nie obiecuje niczego, czego system nie zrobił. */
function describeProgress(order, rows, now = Date.now()) {
  const own = (rows || []).filter(
    (row) => row.kind === "confirmation" && row.order_kind === order.orderKind && row.order_id === String(order.id)
  );
  if (!own.length) return null;

  if (order.status === "awaiting_transfer") {
    if (own.some((row) => row.status === "pending")) {
      return `Mamy już potwierdzenie przelewu (${order.label}) i właśnie je sprawdzamy.`;
    }
    return own[0].status === "rejected"
      ? `Nie udało się przyjąć poprzedniego potwierdzenia przelewu (${order.label}). Wyślij proszę nowe.`
      : null;
  }

  const approved = own.find((row) => row.status === "approved");
  if (order.status !== "paid" || !approved || order.sent) return null;
  const lead = `Potwierdzenie przelewu (${order.label}) zostało zatwierdzone.`;
  const emails = approved.emails || [];
  const notified = emails.length === REMINDERS[order.orderKind].length && emails.every((e) => e.state === "queued");
  if (!notified) return lead;
  if (order.orderKind === "course") return `${lead} Tomasz Koszel dostał przypomnienie o zaksięgowanej wpłacie.`;

  const people = `${lead} Tomasz Koszel i Natalia Znojkiewicz dostali przypomnienie`;
  const today = warsawDay(now);
  const approvedDay = warsawDay(approved.approved_at);
  const deadline = new Date(`${approvedDay}T12:00:00Z`);
  deadline.setUTCDate(deadline.getUTCDate() + 1);
  if (today === approvedDay) return `${people}, a paczka powinna wyjść najpóźniej jutro.`;
  if (today === warsawDay(deadline)) return `${people}, a paczka powinna wyjść najpóźniej dzisiaj.`;
  return `${people}.`;
}

module.exports = {
  TABLE,
  FILE_TYPES,
  MAX_FILE_BYTES,
  MAX_PENDING_PER_ORDER,
  analyzeConfirmation,
  isAcceptedFile,
  maskAccounts,
  emailsEnabled,
  save,
  listForOrders,
  getFile,
  reject,
  handlePaymentApproved,
  describeEmails,
  describeProgress,
};
