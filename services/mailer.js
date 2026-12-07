// services/mailer.js — wysyłka maili z panelu admina
// Strategia: Polpo Mail SMTP (primary) → MailerSend (fallback, free 100/mies.)
// API publiczne bez zmian: sendMail({to, subject, html, text}) + sendPasswordEmail
//
// Cutover: DNS może iść równolegle z deployem. Brak POLPO_MAIL_TOKEN / błąd SMTP
// → MailerSend (mail działa bez Polpo DNS). Docs: https://polpomail.com/developers
const nodemailer = require("nodemailer");

const POLPO_TOKEN = process.env.POLPO_MAIL_TOKEN; // personal access token, scope `send` (pm_…)
const POLPO_USER =
  process.env.POLPO_MAIL_USER ||
  process.env.MAIL_FROM_EMAIL ||
  "sekretariat@ceea.org.pl";
const POLPO_FROM =
  process.env.POLPO_FROM_EMAIL ||
  process.env.MAIL_FROM_EMAIL ||
  POLPO_USER;
const POLPO_HOST = process.env.POLPO_SMTP_HOST || "mx.polpomail.com";
const POLPO_PORT = Number(process.env.POLPO_SMTP_PORT || 587);
const MAILERSEND_API_KEY = process.env.MAILERSEND_API_KEY;

// ── Logo (inline CID) – pobierane raz, cache'owane ──
let logoB64 = null;
async function getLogoBase64() {
  if (logoB64) return logoB64;
  try {
    const res = await fetch("https://panel.ceea.org.pl/images/logo-header-color-black.jpg");
    if (!res.ok) return null;
    logoB64 = Buffer.from(await res.arrayBuffer()).toString("base64");
  } catch {
    logoB64 = null; // bez logo mail i tak się wyśle
  }
  return logoB64;
}
const FROM_EMAIL = process.env.MAIL_FROM_EMAIL || "sekretariat@ceea.org.pl";
const FROM_NAME = process.env.MAIL_FROM_NAME || "CEEA Panel";

let polpoTransport = null;
function getPolpoTransport() {
  if (polpoTransport) return polpoTransport;
  if (!POLPO_TOKEN) throw new Error("Brak POLPO_MAIL_TOKEN");
  // SMTP: mx.polpomail.com, 587 STARTTLS (lub 465 TLS); user = pełny adres, pass = token
  polpoTransport = nodemailer.createTransport({
    host: POLPO_HOST,
    port: POLPO_PORT,
    secure: POLPO_PORT === 465,
    auth: {
      user: POLPO_USER,
      pass: POLPO_TOKEN,
    },
  });
  return polpoTransport;
}

// ── Polpo Mail (SMTP; zachowuje CID logo) ──
async function sendViaPolpo({ to, toName, subject, html, text }) {
  const transport = getPolpoTransport();
  const fromAddress = POLPO_FROM;
  await transport.sendMail({
    from: `"${FROM_NAME}" <${fromAddress}>`,
    to: toName ? `"${toName}" <${to}>` : to,
    replyTo: fromAddress,
    subject,
    html,
    text: text || "",
    ...(logoB64
      ? {
          attachments: [
            {
              filename: "logo.jpg",
              content: Buffer.from(logoB64, "base64"),
              cid: "ceea-logo",
              contentType: "image/jpeg",
            },
          ],
        }
      : {}),
  });
}

// ── MailerSend (fallback — required for zero-downtime cutover) ──
async function sendViaMailerSend({ to, toName, subject, html, text }) {
  if (!MAILERSEND_API_KEY) throw new Error("Brak MAILERSEND_API_KEY");
  const res = await fetch("https://api.mailersend.com/v1/email", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${MAILERSEND_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      from: { email: FROM_EMAIL, name: FROM_NAME },
      to: [{ email: to, name: toName || to }],
      reply_to: [{ email: FROM_EMAIL }],
      subject,
      html,
      text,
      ...(logoB64
        ? { attachments: [{ content: logoB64, filename: "logo.png", disposition: "inline", id: "ceea-logo" }] }
        : {}),
    }),
  });
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`MailerSend ${res.status}: ${body}`);
  }
}

// ── Główna funkcja: primary → fallback ──
async function sendMail(payload) {
  await getLogoBase64(); // logoB64 używane wewnątrz providerów
  try {
    return await sendViaPolpo(payload);
  } catch (e) {
    console.warn(`⚠️ Polpo Mail nie powiódł się (${e.message}) – fallback do MailerSend`);
    return await sendViaMailerSend(payload);
  }
}

// ── Wysyłka przez szablon (treść MIESZKA W services/email/) ──
// WAŻNE: getTemplate eksportuje ./email/index.js (nie ./email/templates!).
// Szablon to OBIEKT z metodami defaults()/render() — nie funkcja.
const { getTemplate } = require("./email");

function sendPasswordEmail(to, password, extra = {}) {
  const tpl = getTemplate("password");
  const d = tpl.defaults({ course: null });
  const rendered = tpl.render({
    subject: d.subject,
    preheader: d.preheader,
    values: { ...d.values, password },
    course: null,
    recipient: {
      firstName: extra.firstName || "",
      lastName: extra.surname || "",
      email: to,
    },
  });
  return sendMail({
    to,
    toName: extra.firstName ? `${extra.firstName} ${extra.surname || ""}`.trim() : undefined,
    subject: rendered.subject,
    html: rendered.html,
    text: rendered.text,
  });
}

// ── Wspólny helper dla maili transakcyjnych ──
// Renderuje szablon systemowy (TRANSACTIONAL_TEMPLATES) i wysyła.
// extraValues → dane dynamiczne doklejane do domyślnych values szablonu.
async function _sendTemplateEmail(templateKey, to, extraValues = {}, extra = {}) {
  const tpl = getTemplate(templateKey);
  const d = tpl.defaults({ course: null });
  const rendered = tpl.render({
    subject: d.subject,
    preheader: d.preheader,
    values: { ...d.values, ...extraValues },
    course: null,
    recipient: {
      firstName: extra.firstName || "",
      lastName: extra.surname || "",
      email: to,
    },
  });
  return sendMail({
    to,
    toName: extra.firstName ? `${extra.firstName} ${extra.surname || ""}`.trim() : undefined,
    subject: rendered.subject,
    html: rendered.html,
    text: rendered.text,
  });
}

// Anulowanie przesyłki InPost — zamówienie zostaje opłacone
function sendShipmentCanceledEmail(to, order, extra = {}) {
  return _sendTemplateEmail("shipment_canceled", to, {
    orderNumber: order.order_number || "",
    trackingNumber: order.tracking_number || "",
  }, {
    firstName: order.name || order.first_name || extra.firstName || "",
    surname: order.surname || extra.surname || "",
  });
}

// Anulowanie CAŁEGO zamówienia książek
// wasPaid=true → w treści informacja o zwrocie środków
function sendOrderCanceledEmail(to, order, { wasPaid = false, ...extra } = {}) {
  return _sendTemplateEmail("order_canceled", to, {
    orderNumber: order.order_number || "",
    amountLabel: order.amount != null ? `${Number(order.amount).toFixed(2).replace(".", ",")} zł` : "",
    note: wasPaid
      ? "Zamówienie było opłacone — zwrot środków na konto, z którego dokonano płatności, zaksięgujemy w ciągu kilku dni roboczych. W razie pytań prosimy o kontakt z sekretariatem."
      : "Zamówienie nie zostało opłacone, więc nie pobierzemy żadnych środków. Jeśli to pomyłka, możesz złożyć zamówienie ponownie w księgarni.",
  }, {
    firstName: order.name || order.first_name || extra.firstName || "",
    surname: order.surname || extra.surname || "",
  });
}

// Etykieta InPost gotowa — mail WEWNĘTRZNY do sekretariatu / ORG_EMAIL (nie do klienta)
function sendLabelReadyEmail(to, order, extra = {}) {
  const PANEL_URL = process.env.PANEL_URL || "https://panel.ceea.org.pl";
  const ADMIN_PREFIX = "/ceea-poznan-admin";
  const panelUrl =
    extra.panelUrl ||
    `${PANEL_URL}${ADMIN_PREFIX}/platnosci/ksiazki/${order.id}`;
  const tracking =
    extra.trackingNumber ||
    order.tracking_number ||
    (order.trackingNumber ? String(order.trackingNumber) : "") ||
    "";
  return _sendTemplateEmail(
    "label_ready",
    to,
    {
      orderNumber: order.order_number || String(order.id || ""),
      trackingNumber: tracking,
      inpostStatus: extra.inpostStatus || order.inpost_status || "",
      panelUrl,
    },
    { firstName: extra.firstName || "Zespole", surname: extra.surname || "" }
  );
}

// Zamówienie książek oznaczone jako WYSŁANE (osobna akcja „Wysłane" w panelu)
function sendShipmentSentEmail(to, order, extra = {}) {
  const m = String(order.delivery_method || "").toLowerCase();
  const deliveryLabel =
    m.includes("paczkomat") || m.includes("parcel") || m.includes("inpost")
      ? `Paczkomat InPost${order.parcel_locker_code ? ` (${order.parcel_locker_code})` : ""}`
      : m.includes("kurier") || m.includes("courier")
      ? "Kurier InPost"
      : order.delivery_method || "";
  return _sendTemplateEmail("shipment_sent", to, {
    orderNumber: order.order_number || "",
    trackingNumber: order.tracking_number || "",
    deliveryLabel,
    trackingUrl: order.tracking_number
      ? `https://inpost.pl/sledzenie-przesylek?number=${encodeURIComponent(order.tracking_number)}`
      : "",
  }, {
    firstName: order.name || order.first_name || extra.firstName || "",
    surname: order.surname || extra.surname || "",
  });
}

// Usunięcie uczestnika z listy kursu
// wasPaid=true → w treści informacja o zwrocie wpłaty
function sendCourseRemovedEmail(to, { firstName = "", surname = "", courseTitle = "", wasPaid = false } = {}) {
  return _sendTemplateEmail("course_removed", to, {
    courseTitle,
    note: wasPaid
      ? "Twoja wpłata za kurs została zaksięgowana — zwrot środków na konto, z którego dokonano płatności, zaksięgujemy w ciągu kilku dni roboczych. W razie pytań prosimy o kontakt z sekretariatem."
      : "Twoja płatność nie została zaksięgowana, więc nie pobierzemy żadnych środków. Jeśli chcesz wziąć udział w kursie, możesz zapisać się ponownie na stronie.",
  }, { firstName, surname });
}

// Jednorazowy link do ustawienia hasła uczestnika (audyt #7)
function sendPasswordResetEmail(to, { resetLink, firstName = "" } = {}) {
  return _sendTemplateEmail("password_reset", to, { resetLink }, { firstName });
}

// Link konfiguracji 2FA dla administratora (nowe konto lub reset 2FA)
// setupLink = jednorazowy, ważny 24 h; trafia TYLKO mailem do adresata.
function sendAdminSetupEmail(to, { setupLink, firstName = "" } = {}) {
  return _sendTemplateEmail("admin_setup", to, { setupLink }, { firstName });
}

module.exports = {
  sendMail,
  sendPasswordEmail,
  sendPasswordResetEmail,
  sendLabelReadyEmail,
  sendShipmentCanceledEmail,
  sendShipmentSentEmail,
  sendOrderCanceledEmail,
  sendCourseRemovedEmail,
  sendAdminSetupEmail,
  sendViaPolpo,
  sendViaMailerSend,
};
