// services/mailer.js — wysyłka maili z panelu admina
// Jedyny transport: Polpo Mail SMTP (mx.polpomail.com).
// API publiczne bez zmian: sendMail({to, subject, html, text}) + sendPasswordEmail
// Docs: https://polpomail.com/developers
const fs = require("fs");
const path = require("path");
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
const SMTP_CONNECTION_TIMEOUT_MS = Number(process.env.SMTP_CONNECTION_TIMEOUT_MS || 10000);
const SMTP_SOCKET_TIMEOUT_MS = Number(process.env.SMTP_SOCKET_TIMEOUT_MS || 15000);

const LOCAL_LOGO_PATH = path.join(__dirname, "..", "public", "images", "logo-header-color-black.png");

function sanitizeHeaderField(value, maxLen = 200) {
  return String(value || "")
    .replace(/[\r\n\u0000-\u001f\u007f]+/g, " ")
    .replace(/["\\<>]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen);
}

// ── Logo (inline CID) – wczytywane raz z lokalnego pliku PNG, cache'owane ──
let logoBuffer = null;
let logoLoaded = false;
async function getLogoBuffer() {
  if (logoLoaded) return logoBuffer;
  logoLoaded = true;
  try {
    logoBuffer = await fs.promises.readFile(LOCAL_LOGO_PATH);
  } catch {
    logoBuffer = null; // bez logo mail i tak się wyśle
  }
  return logoBuffer;
}
const FROM_NAME = sanitizeHeaderField(process.env.MAIL_FROM_NAME || "CEEA Panel", 100);

let polpoTransport = null;
function getPolpoTransport() {
  if (polpoTransport) return polpoTransport;
  if (!POLPO_TOKEN) throw new Error("Brak POLPO_MAIL_TOKEN");
  // SMTP: mx.polpomail.com, 587 STARTTLS (lub 465 TLS); user = pełny adres, pass = token
  polpoTransport = nodemailer.createTransport({
    host: POLPO_HOST,
    port: POLPO_PORT,
    secure: POLPO_PORT === 465,
    connectionTimeout: SMTP_CONNECTION_TIMEOUT_MS,
    greetingTimeout: SMTP_CONNECTION_TIMEOUT_MS,
    socketTimeout: SMTP_SOCKET_TIMEOUT_MS,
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
  const cleanTo = String(to || "").replace(/[\r\n\u0000-\u001f\u007f]+/g, "").trim();
  const cleanToName = sanitizeHeaderField(toName, 120);
  const cleanSubject = String(subject || "")
    .replace(/[\r\n\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 300);
  await transport.sendMail({
    from: { name: FROM_NAME, address: fromAddress },
    to: cleanToName ? { name: cleanToName, address: cleanTo } : cleanTo,
    replyTo: fromAddress,
    subject: cleanSubject,
    html,
    text: text || "",
    ...(logoBuffer
      ? {
          attachments: [
            {
              filename: "logo.png",
              content: logoBuffer,
              cid: "ceea-logo",
              contentType: "image/png",
            },
          ],
        }
      : {}),
  });
}

// ── Główna funkcja: wyłącznie Polpo Mail ──
async function sendMail(payload) {
  await getLogoBuffer(); // logoBuffer używane wewnątrz sendViaPolpo
  return sendViaPolpo(payload);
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

function getShipmentNoticeEmail() {
  return String(
    process.env.SHIPMENT_NOTICE_EMAIL ||
      process.env.ORG_EMAIL ||
      "sekretariat@ceea.org.pl"
  ).trim();
}

const SHIPMENT_NOTICE_EMAIL = getShipmentNoticeEmail();

// Etykieta InPost gotowa — mail do osoby obsługującej wysyłki (SHIPMENT_NOTICE_EMAIL)
function sendLabelReadyEmail(_to, order, extra = {}) {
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
    getShipmentNoticeEmail(),
    {
      orderNumber: order.order_number || String(order.id || ""),
      trackingNumber: tracking,
      inpostStatus: extra.inpostStatus || order.inpost_status || "",
      panelUrl,
    },
    { firstName: extra.firstName || "Obsługa wysyłek", surname: extra.surname || "" }
  );
}

// Mail do klienta po utworzeniu przesyłki, czyli przed nadaniem — dlatego „przygotowujemy".
// InPost nadaje numer z opóźnieniem; link do śledzenia dodajemy tylko, gdy numer już jest.
function sendShipmentSentEmail(to, order, extra = {}) {
  const m = String(order.delivery_method || "").toLowerCase();
  const isLocker = m.includes("paczkomat") || m.includes("parcel") || m.includes("inpost");
  const deliveryLabel =
    isLocker
      ? `Paczkomat InPost${order.parcel_locker_code ? ` (${order.parcel_locker_code})` : ""}`
      : m.includes("kurier") || m.includes("courier")
      ? "Kurier InPost"
      : order.delivery_method || "";
  const recipient = {
    firstName: order.name || order.first_name || extra.firstName || "",
    surname: order.surname || extra.surname || "",
  };
  return _sendTemplateEmail("shipment_preparing", to, {
    orderNumber: order.order_number || "",
    deliveryLabel,
    ...(order.tracking_number
      ? {
          trackingNumber: order.tracking_number,
          trackingUrl: `https://inpost.pl/sledzenie-przesylek?number=${encodeURIComponent(order.tracking_number)}`,
        }
      : {}),
    ...(isLocker ? {} : { note: "O doręczeniu paczki powiadomi Cię InPost." }),
  }, recipient);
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

// Jednorazowy kod potwierdzający adres e-mail w czacie "Edzio"
function sendChatCodeEmail(to, { code } = {}) {
  return _sendTemplateEmail("chat_code", to, { code });
}

module.exports = {
  sendChatCodeEmail,
  sendMail,
  sendPasswordEmail,
  sendPasswordResetEmail,
  sendLabelReadyEmail,
  getShipmentNoticeEmail,
  SHIPMENT_NOTICE_EMAIL,
  sanitizeHeaderField,
  getLogoBuffer,
  sendShipmentCanceledEmail,
  sendShipmentSentEmail,
  sendOrderCanceledEmail,
  sendCourseRemovedEmail,
  sendAdminSetupEmail,
  sendViaPolpo,
};
