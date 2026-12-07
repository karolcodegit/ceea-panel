// Absolute panel URLs from PANEL_URL only — never Host / X-Forwarded-*.

function panelBaseUrl() {
  const base = String(process.env.PANEL_URL || "")
    .trim()
    .replace(/\/+$/, "");
  if (!base) {
    throw new Error("PANEL_URL is not configured");
  }
  return base;
}

function absoluteUrl(path = "/") {
  const p = path.startsWith("/") ? path : `/${path}`;
  return `${panelBaseUrl()}${p}`;
}

module.exports = { absoluteUrl, panelBaseUrl };
