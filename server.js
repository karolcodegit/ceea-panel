require("dotenv").config({ path: ".env" });
const express = require("express");
const path = require("path");
const session = require("express-session");
const cookieParser = require("cookie-parser");
const helmet = require("helmet");
const rateLimit = require("express-rate-limit");

const supabase = require("./config/supabase");

const { loadAdminsIntoMemory } = require("./services/admins");
const authRoutes = require("./routes/auth");
const adminRoutes = require("./routes/admin");
const userRoutes = require("./routes/user");
const { ADMIN_PREFIX, setAdminPathFlag } = require("./middleware/auth");
const { csrfToken, csrfProtect } = require("./middleware/csrf");
const SupabaseSessionStore = require("./services/sessionStore");
const adminSessions = require("./services/adminSessions");
const EmailQueue = require("./services/emailQueue");

const maintenanceGate = require("./middleware/maintenance");
const { siteCors } = require("./middleware/siteCors");
const { flagsEndpoint } = require("./routes/serwis");
const { createAdminV2AssetsRouter } = require("./admin-v2/server/assets");

// H4 / C1: fail-fast outside development when security-critical env is missing.
(function assertSecurityEnv() {
  if (process.env.NODE_ENV === "development") return;
  const secret = process.env.SESSION_SECRET || "";
  if (secret.length < 32) {
    console.error(
      "❌ SESSION_SECRET missing or too short (min 32 chars). Refusing to start outside development."
    );
    process.exit(1);
  }
  if (!String(process.env.PANEL_URL || "").trim()) {
    console.error(
      "❌ PANEL_URL is required outside development (password-reset / 2FA setup links)."
    );
    process.exit(1);
  }
})();

// ===== EXPRESS =====
const app = express();
app.set("trust proxy", 1);
app.set("view engine", "ejs");
app.set("views", path.join(__dirname, "views"));

// ===== NAGŁÓWKI BEZPIECZEŃSTWA (helmet) =====
// H3: Tailwind jest lokalnym buildem (/css/style.css) — usunięto CDN z CSP.
// Residual: 'unsafe-inline' w scriptSrc / scriptSrcAttr / styleSrc nadal potrzebne
// przez inline <script> i onclick/onsubmit w widokach EJS (pełne usunięcie = nonce + refactor UI).
app.use(
  helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],

        scriptSrc: [
          "'self'",
          "'unsafe-inline'",
          "https://cdn.jsdelivr.net",
          "https://cdn.quilljs.com",
          "https://widget.cloudinary.com",
          "https://upload-widget.cloudinary.com",
          "https://cdn.cookie-script.com",
        ],

        // Panel używa inline'owych onclick/onsubmit.
        scriptSrcAttr: ["'unsafe-inline'"],

        styleSrc: [
          "'self'",
          "'unsafe-inline'",
          "https://fonts.googleapis.com",
          "https://cdn.quilljs.com",
        ],

        fontSrc: [
          "'self'",
          "https://fonts.gstatic.com",
        ],

        imgSrc: [
          "'self'",
          "data:",
          "blob:",
          "https://res.cloudinary.com",
          "https://cdn.cookie-script.com",
        ],

        connectSrc: [
          "'self'",
          "https://api.cloudinary.com",
          "https://kdksdqfnfqoauphpippu.supabase.co",
          "https://cdn.cookie-script.com",
        ],

        frameSrc: [
          "'self'",
          "https://upload-widget.cloudinary.com",
        ],

        mediaSrc: [
          "'self'",
          "https://res.cloudinary.com",
        ],

        objectSrc: ["'none'"],
        baseUri: ["'self'"],
        formAction: ["'self'"],
        frameAncestors: ["'none'"],
      },
    },

    // Wyłączenie COEP, bo Cloudinary nie wysyła wymaganych nagłówków CORP.
    crossOriginEmbedderPolicy: false,
  })
);

app.use(cookieParser());
app.use(csrfToken); // token CSRF -> res.locals.csrfToken (potrzebuje req.cookies)
app.use(express.urlencoded({ extended: true }));
app.use(express.json());
app.use(
  session({
    // Sesje uczestników w Supabase (tabela app_sessions) — restart serwera
    // nie wylogowuje nikogo i nie zjada pamięci procesu.
    store: new SupabaseSessionStore(),
    secret: process.env.SESSION_SECRET,
    resave: false,
    saveUninitialized: false,
    cookie: {
      secure: process.env.NODE_ENV === "production",
      httpOnly: true,
      sameSite: "lax", // ochrona CSRF na poziomie przeglądarki
      maxAge: 30 * 24 * 60 * 60 * 1000,
    },
  })
);
app.use(csrfProtect); // weryfikacja tokenu — PO parserach body, PRZED routerami
app.use(express.static(path.join(__dirname, "public")));
app.use(setAdminPathFlag);

// ===== INICJALIZACJA (najpierw Mapy, potem reszta) =====
app.locals.admins = new Map();
// Sesje adminów żyją w tabeli admin_sessions (services/adminSessions.js) —
// nie w pamięci procesu.
app.locals.getIcon = require("./config/user-icons").getIcon;
const parcelSizeLabels = require("./services/parcelSizeLabels");
app.locals.parcelSizeLabel = parcelSizeLabels.parcelSizeLabel;
app.locals.parcelSizeOptions = parcelSizeLabels.PARCEL_SIZE_OPTIONS;
app.locals.parcelSizeHelp = parcelSizeLabels.PARCEL_SIZE_HELP;
app.locals.parcelSizeLabelMap = parcelSizeLabels.parcelSizeLabelMap();

const emailQueue = new EmailQueue(supabase);
app.set("emailQueue", emailQueue);

// ===== CORS dla publicznego czatu AI (widget ceea-chat.js z ceea.org.pl) =====
// Tylko wąska lista originów; preflight (OPTIONS) odpowiadamy tutaj, przed
// routerami panelu — inaczej łapałby je ich notFoundHandler.
const CHAT_ORIGINS = new Set([
  "https://ceea.org.pl",
  "https://www.ceea.org.pl",
  "http://localhost:8000",
  "http://localhost:9000",
]);
app.use(`${ADMIN_PREFIX}/agent`, (req, res, next) => {
  const origin = req.get("origin");
  if (origin && CHAT_ORIGINS.has(origin)) {
    res.set("Access-Control-Allow-Origin", origin);
    res.set("Vary", "Origin");
    res.set("Access-Control-Allow-Headers", "Content-Type");
    res.set("Access-Control-Allow-Methods", "POST, OPTIONS");
  }
  if (req.method === "OPTIONS") return res.status(204).end();
  next();
});

// ===== ROUTERY =====
app.use("/api/auth", authRoutes);
// Admin-v2 under ADMIN_PREFIX (before legacy), so root stays the user panel.
app.use("/v2/assets", createAdminV2AssetsRouter());
app.use("/v2", (req, res) => {
  const target = req.path === "/" ? `${ADMIN_PREFIX}/pulpit` : `${ADMIN_PREFIX}${req.url}`;
  res.redirect(target);
});
app.use(ADMIN_PREFIX, require("./routes/admin-v2"));
app.use(ADMIN_PREFIX, adminRoutes);
app.use(ADMIN_PREFIX, require("./admin-v2/server/router").notFoundHandler);
// Internal: Cloud Run / silent Tpay → auto InPost shipment (x-admin-key)
const platnosciRoutes = require("./routes/platnosci");
app.post(
  "/api/internal/book-orders/ensure-shipment",
  platnosciRoutes.ensureShipmentHandler
);
// Public Gatsby endpoints (ceea.org.pl) — CORS + CORP override for cross-origin fetch/beacon
const flagsLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 120,
  standardHeaders: true,
  legacyHeaders: false,
});
app.options("/api/flags", siteCors);
app.get("/api/flags", siteCors, flagsLimiter, flagsEndpoint);
app.options("/api/track", siteCors);
app.use(maintenanceGate);
app.use("/", userRoutes);

// ===== 404 =====
app.use((req, res) => {
  res.status(404).render("error", {
    title: "404 — Nie znaleziono",
    message: "Strona nie istnieje lub została przeniesiona.",
  });
});

// ===== M9: błędy — zawsze generyczna odpowiedź dla klienta =====
app.use((err, req, res, _next) => {
  console.error("[error]", err && err.stack ? err.stack : err);
  if (res.headersSent) return;
  const wantsJson =
    req.xhr ||
    (req.get("accept") || "").includes("application/json") ||
    (req.path || "").startsWith("/api/");
  if (wantsJson) {
    return res.status(500).json({ error: "Internal server error" });
  }
  return res.status(500).render("error", {
    title: "Błąd serwera",
    message: "Wystąpił nieoczekiwany błąd. Spróbuj ponownie później.",
  });
});

// ===== START =====
const PORT = process.env.PORT || 3000;
let server;

async function start() {
  try {
    await loadAdminsIntoMemory(app);          // ✅ admin_users -> app.locals.admins
    console.log("Admini TOTP załadowani z bazy:", app.locals.admins.size);
  } catch (err) {
    console.error("❌ Błąd ładowania adminów:", err.message);
    process.exit(1);
  }

  server = app.listen(PORT, () => {
    console.log(`✅ Panel działa na http://localhost:${PORT}`);
  });

  // Porządki: usuwanie wygasłych sesji raz na godzinę (+ na starcie)
  const cleanupSessions = () => {
    SupabaseSessionStore.cleanup();
    adminSessions.cleanup();
  };
  cleanupSessions();
  setInterval(cleanupSessions, 60 * 60 * 1000).unref();
}

// Graceful shutdown
const shutdown = () => {
  if (typeof emailQueue.stop === "function") emailQueue.stop();
  if (server) server.close(() => process.exit(0));
  else process.exit(0);
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);

if (require.main === module) {
  start();
} else {
  module.exports = app;
}
