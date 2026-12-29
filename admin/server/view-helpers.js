const { notificationHref } = require("../../services/notificationLinks");
const { sanitizeHttpUrl } = require("../../utils/safeUrl");
const {
  PARCEL_SIZE_OPTIONS,
  PARCEL_SIZE_HELP,
  parcelSizeLabel,
} = require("../../services/parcelSizeLabels");

const SIMPLE_EMAIL_RE = /^[^\s@?&#<>,"']+@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;

function safeJson(value) {
  return JSON.stringify(value ?? null)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

function safeHttpUrl(value) {
  return sanitizeHttpUrl(value);
}

function isValidEmail(value) {
  const s = String(value || "").trim();
  return s.length > 0 && s.length <= 254 && SIMPLE_EMAIL_RE.test(s);
}

const moneyFormatter = new Intl.NumberFormat("pl-PL", {
  style: "currency",
  currency: "PLN",
  minimumFractionDigits: 2,
});

const dateFormatter = new Intl.DateTimeFormat("pl-PL", {
  day: "numeric",
  month: "short",
});

const dateTimeFormatter = new Intl.DateTimeFormat("pl-PL", {
  day: "numeric",
  month: "short",
  hour: "2-digit",
  minute: "2-digit",
});

const longDateFormatter = new Intl.DateTimeFormat("pl-PL", {
  weekday: "long",
  day: "numeric",
  month: "long",
});

function formatMoney(value) {
  return moneyFormatter.format(Number(value) || 0);
}

function formatDate(value) {
  return value ? dateFormatter.format(new Date(value)) : "—";
}

function formatDateTime(value) {
  return value ? dateTimeFormatter.format(new Date(value)) : "—";
}

function formatLongDate(value) {
  return longDateFormatter.format(new Date(value));
}

function formatAge(value, now = new Date()) {
  if (!value) return "—";
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  const date = new Date(value);
  date.setHours(0, 0, 0, 0);
  const days = Math.max(0, Math.round((start - date) / 864e5));
  if (days === 0) return "dziś";
  if (days === 1) return "wczoraj";
  return `${days} ${days % 10 >= 2 && days % 10 <= 4 && (days % 100 < 12 || days % 100 > 14) ? "dni" : "dni"}`;
}

function plural(value, one, few, many) {
  const n = Math.abs(Number(value) || 0);
  if (n === 1) return one;
  const last = n % 10;
  const lastTwo = n % 100;
  return last >= 2 && last <= 4 && !(lastTwo >= 12 && lastTwo <= 14) ? few : many;
}

function initials(name) {
  const parts = String(name || "?").trim().split(/\s+/).filter(Boolean);
  return (parts[0]?.[0] || "?") + (parts[1]?.[0] || "");
}

function paymentStatus(status) {
  return {
    awaiting_transfer: "Oczekuje na przelew",
    awaiting_payment: "Oczekuje online",
    new: "Nowe",
    paid: "Opłacone",
    shipped: "Wysłane",
    completed: "Zrealizowane",
    canceled: "Anulowane",
    expired: "Wygasło",
  }[status] || status || "Oczekuje";
}

function paymentMethod(method) {
  return { transfer: "Przelew", tpay: "Online" }[method] || method || "";
}

const FIELD_LABELS = {
  ID: "ID", id: "ID", orderNumber: "Numer zamówienia", order_number: "Numer zamówienia",
  courseId: "ID kursu", CourseId: "ID kursu", CourseID: "ID kursu", course_id: "ID kursu",
  courseTitle: "Nazwa kursu", CourseTitle: "Nazwa kursu",
  firstName: "Imię", FirstName: "Imię", name: "Imię", Name: "Imię",
  surName: "Nazwisko", SurName: "Nazwisko", surname: "Nazwisko", Surname: "Nazwisko", lastName: "Nazwisko",
  email: "E-mail", Email: "E-mail", Mail: "E-mail", phone: "Telefon", Phone: "Telefon",
  city: "Miasto", City: "Miasto", street: "Ulica", Street: "Ulica",
  numberHome: "Numer domu / mieszkania", NumberHome: "Numer domu / mieszkania",
  zipCode: "Kod pocztowy", ZipCode: "Kod pocztowy",
  npwz: "Numer PWZ", Npwz: "Numer PWZ", NPWZ: "Numer PWZ",
  birthday: "Data urodzenia", Birthday: "Data urodzenia",
  profession: "Zawód / specjalizacja", Profession: "Zawód / specjalizacja",
  yearSpecialist: "Rok specjalizacji", YearSpecialist: "Rok specjalizacji",
  specialist: "Specjalista", Specialist: "Specjalista", Specjalist: "Specjalista", specjalist: "Specjalista",
  specialist2: "Drugi specjalista",
  lastcourse: "Ostatni kurs", LastCourse: "Ostatni kurs",
  dishes: "Wyżywienie", Dishes: "Wyżywienie",
  option1: "Opcja dodatkowa 1", Option1: "Opcja dodatkowa 1",
  option2: "Opcja dodatkowa 2", Option2: "Opcja dodatkowa 2",
  option3: "Opcja dodatkowa 3", Option3: "Opcja dodatkowa 3",
  total: "Kwota całkowita", Total: "Kwota całkowita", baseAmount: "Kwota bazowa", BaseAmount: "Kwota bazowa",
  baseCourseCost: "Koszt bazowy kursu", BaseCourseCost: "Koszt bazowy kursu",
  paymentFee: "Opłata transakcyjna", PaymentFee: "Opłata transakcyjna",
  paymentMethod: "Metoda płatności", PaymentMethod: "Metoda płatności", PaymentMethods: "Metoda płatności",
  wantsInvoice: "Prośba o fakturę", WantsInvoice: "Prośba o fakturę",
  invoiceName: "Nazwa do faktury", InvoiceName: "Nazwa do faktury",
  invoiceStreet: "Ulica (faktura)", InvoiceStreet: "Ulica (faktura)",
  invoiceZipCode: "Kod pocztowy (faktura)", InvoiceZipCode: "Kod pocztowy (faktura)",
  invoiceCity: "Miasto (faktura)", InvoiceCity: "Miasto (faktura)",
  invoiceNumberHome: "Numer domu (faktura)", InvoiceNumberHome: "Numer domu (faktura)",
  invoiceNip: "NIP", InvoiceNip: "NIP",
  token: "Token formularza", Token: "Token formularza", formErrors: "Błędy formularza", FormErrors: "Błędy formularza",
  "Order Number": "Numer zamówienia", "No agree": "Brak zgody",
  // Zgody: nigdy nie pokazywać humanize → „Image Consent” / „Data Processing Consent”
  imageConsent: "Zgoda na utrwalanie wizerunku",
  ImageConsent: "Zgoda na utrwalanie wizerunku",
  dataProcessingConsent: "Zgoda na przetwarzanie danych",
  DataProcessingConsent: "Zgoda na przetwarzanie danych",
  imageConsentRefused: "Zgoda na utrwalanie wizerunku (odmowa)",
  ImageConsentRefused: "Zgoda na utrwalanie wizerunku (odmowa)",
  // legacy opt-out wizerunku (nie RODO!)
  wyrazamZgode: "Zgoda na utrwalanie wizerunku (odmowa)",
  WyrazamZgode: "Zgoda na utrwalanie wizerunku (odmowa)",
  ocenaKursu: "Ocena kursu", specialistAnestezjologii: "Specjalista anestezjologii", SpecialistAnestezjologii: "Specjalista anestezjologii",
  created: "Data utworzenia", Created: "Data utworzenia",
};

function payloadFieldLabel(key) {
  if (FIELD_LABELS[key]) return FIELD_LABELS[key];
  const humanized = String(key)
    .replace(/([a-ząćęłńóśźż])([A-ZĄĆĘŁŃÓŚŹŻ])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .trim();
  return humanized.charAt(0).toUpperCase() + humanized.slice(1);
}

function payloadFieldValue(value) {
  if (value === true || value === "true") return "Tak";
  if (value === false || value === "false") return "Nie";
  if (Array.isArray(value)) return value.map(payloadFieldValue).join(", ");
  if (value && typeof value === "object") return JSON.stringify(value);
  if (value === null || value === undefined || value === "") return "—";
  return String(value);
}

module.exports = {
  formatMoney,
  formatDate,
  formatDateTime,
  formatLongDate,
  formatAge,
  plural,
  initials,
  paymentStatus,
  paymentMethod,
  payloadFieldLabel,
  payloadFieldValue,
  notificationHref,
  parcelSizeLabel,
  parcelSizeOptions: PARCEL_SIZE_OPTIONS,
  parcelSizeHelp: PARCEL_SIZE_HELP,
  safeJson,
  safeHttpUrl,
  isValidEmail,
};
