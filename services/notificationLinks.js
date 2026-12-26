// services/notificationLinks.js — docelowy URL powiadomienia w panelu admina.
const { ADMIN_PREFIX } = require("../middleware/auth");

const TYPE_PATHS = {
  book: "/platnosci?type=books",
  books: "/platnosci?type=books",
  ksiazka: "/platnosci?type=books",
  order: "/platnosci",
  payment: "/platnosci",
  platnosc: "/platnosci",
  platnosci: "/platnosci",
  enrollment: "/platnosci",
  invoice: "/faktury",
  faktura: "/faktury",
  faktury: "/faktury",
  ksef: "/faktury",
  mail: "/maile",
  email: "/maile",
  maile: "/maile",
  contact: "/maile",
  course: "/kursy",
  kurs: "/kursy",
  kursy: "/kursy",
  ksiazki: "/ksiazki",
  shipping: "/platnosci/do-wyslania",
  shipment: "/platnosci/do-wyslania",
  wysylka: "/platnosci/do-wyslania",
  sponsor: "/sponsorzy",
  sponsorzy: "/sponsorzy",
  faq: "/faq",
  chat: "/zgloszenia",
  zgloszenia: "/zgloszenia",
  media: "/media",
};

function stripTrailingSlash(value) {
  const text = String(value || "");
  if (text.length > 1 && text.endsWith("/")) return text.replace(/\/+$/, "");
  return text;
}

function isGenericLink(link, prefix) {
  if (link == null) return true;
  const trimmed = String(link).trim();
  if (!trimmed || trimmed === "#") return true;
  const bare = stripTrailingSlash(trimmed.split("?")[0]) || "/";
  const base = stripTrailingSlash(prefix);
  return (
    bare === "/" ||
    bare === base ||
    bare === "/pulpit" ||
    bare === `${base}/pulpit` ||
    bare === "/dashboard" ||
    bare === `${base}/dashboard`
  );
}

function withPrefix(link, prefix) {
  const base = prefix || "";
  if (!link) return `${base}/powiadomienia`;
  if (/^https?:\/\//i.test(link)) return link;
  if (base && (link === base || link.startsWith(`${base}/`) || link.startsWith(`${base}?`))) return link;
  if (link.startsWith("/")) return `${base}${link}`;
  return `${base}/${link}`;
}

function pathForType(type) {
  return TYPE_PATHS[String(type || "").toLowerCase()] || "/powiadomienia";
}

function notificationHref(notification, prefix = ADMIN_PREFIX) {
  const link = notification && notification.link;
  if (!isGenericLink(link, prefix)) return withPrefix(String(link).trim(), prefix);
  return withPrefix(pathForType(notification && notification.type), prefix);
}

function defaultNotificationLink(type, link) {
  if (!isGenericLink(link, ADMIN_PREFIX)) return withPrefix(String(link).trim(), ADMIN_PREFIX);
  return withPrefix(pathForType(type), ADMIN_PREFIX);
}

module.exports = {
  TYPE_PATHS,
  notificationHref,
  defaultNotificationLink,
  isGenericLink,
};
