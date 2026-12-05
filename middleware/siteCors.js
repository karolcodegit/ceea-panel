// middleware/siteCors.js — CORS for public Gatsby → panel API calls
// Only ceea.org.pl (+ www). Sets CORP cross-origin so helmet's default
// Cross-Origin-Resource-Policy: same-origin does not trigger
// ERR_BLOCKED_BY_RESPONSE.NotSameOrigin on cross-origin fetch/beacon.

const ALLOWED_ORIGINS = new Set([
  "https://ceea.org.pl",
  "https://www.ceea.org.pl",
]);

function siteCors(req, res, next) {
  const origin = req.get("Origin");
  if (origin && ALLOWED_ORIGINS.has(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type");
    res.setHeader("Access-Control-Max-Age", "86400");
    // Override helmet CORP for these cross-origin public endpoints only
    res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
  }

  if (req.method === "OPTIONS") {
    return res.sendStatus(204);
  }
  return next();
}

module.exports = { siteCors, ALLOWED_ORIGINS };
