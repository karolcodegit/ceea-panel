const express = require("express");
const speakeasy = require("speakeasy");
const bcrypt = require("bcryptjs");
const rateLimit = require("express-rate-limit");
const crypto = require("crypto");

const router = express.Router();

// Rate limiting — max 5 prób na 15 min
const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 5,
  message: { error: "Za dużo prób. Spróbuj za 15 minut." },
  standardHeaders: true,
});

// GSC crawls GET /api/auth/verify and previously hit the HTML soft-404.
// Auth is POST-only — answer GET/HEAD with a hard JSON 404 + noindex.
// Prefer 404 over 410: POST /verify remains live; GET was never a page.
function authGetNotFound(req, res) {
  res.set("X-Robots-Tag", "noindex, nofollow");
  res.status(404).json({ error: "Not found" });
}
router.get(["/verify", "/verify-setup", "/start", "/wyloguj"], authGetNotFound);

// ── Zapis admina do bazy (dawniej config/admins.js) ──
const supabase = require("../config/supabase");
const adminsService = require("../services/admins");
const adminSessions = require("../services/adminSessions");
const { recordAuditEvent, isMissingSchemaError } = require("../services/auditLog");
const { asyncHandler } = require("../utils/asyncHandler");

const TOTP_STEP_SECONDS = 30;
// In-process fast-path + fallback cache when admin_users.last_totp_step migration is not yet applied.
const lastTotpStepByEmail = new Map();
let totpColumnFallbackWarned = false;

function computeVerifiedTotpStep(admin, rawToken) {
  if (!admin || !admin.secret || typeof rawToken !== "string") return null;
  const cleanToken = rawToken.replace(/\s/g, "");
  if (!/^\d{6}$/.test(cleanToken)) return null;

  const delta = speakeasy.totp.verifyDelta({
    secret: admin.secret,
    encoding: "base32",
    token: cleanToken,
    window: 1,
    step: TOTP_STEP_SECONDS,
  });
  if (!delta || typeof delta.delta !== "number") return null;

  const currentStep = Math.floor(Date.now() / (TOTP_STEP_SECONDS * 1000));
  return currentStep + delta.delta;
}

function verifyTotpWithReplayProtection(admin, rawToken) {
  const usedStep = computeVerifiedTotpStep(admin, rawToken);
  if (usedStep === null) return false;
  const lastStep = lastTotpStepByEmail.get(admin.email);
  if (typeof lastStep === "number" && usedStep <= lastStep) {
    return false;
  }
  lastTotpStepByEmail.set(admin.email, usedStep);
  return true;
}

// INF-01: Cross-instance TOTP replay protection via atomic conditional UPDATE on admin_users.last_totp_step.
// Falls back to in-memory lastTotpStepByEmail only when the column migration has not been applied yet.
async function verifyTotpWithSharedReplayProtection(admin, rawToken, supabaseClient = supabase) {
  const usedStep = computeVerifiedTotpStep(admin, rawToken);
  if (usedStep === null) return false;

  const localLastStep = lastTotpStepByEmail.get(admin.email);
  if (typeof localLastStep === "number" && usedStep <= localLastStep) {
    return false;
  }

  if (supabaseClient && typeof supabaseClient.from === "function") {
    try {
      const { data, error } = await supabaseClient
        .from("admin_users")
        .update({ last_totp_step: usedStep })
        .eq("email", admin.email)
        .or(`last_totp_step.is.null,last_totp_step.lt.${usedStep}`)
        .select("email");

      if (!error) {
        if (!Array.isArray(data) || data.length === 0) {
          return false;
        }
        lastTotpStepByEmail.set(admin.email, usedStep);
        return true;
      }

      if (isMissingSchemaError(error)) {
        if (!totpColumnFallbackWarned) {
          totpColumnFallbackWarned = true;
          console.warn(
            "[auth] Kolumna admin_users.last_totp_step nie istnieje — fallback do pamięci procesu. Zastosuj supabase/migrations/20261227_03_shared_runtime_state.sql."
          );
        }
      } else {
        console.error("[auth] Błąd zapisu last_totp_step (fail-closed):", error.message || error);
        return false;
      }
    } catch (err) {
      console.error("[auth] Wyjątek zapisu last_totp_step (fail-closed):", err.message || err);
      return false;
    }
  }

  lastTotpStepByEmail.set(admin.email, usedStep);
  return true;
}

async function persistAdmin(admin) {
  const { error } = await supabase
    .from("admin_users")
    .update({
      name: admin.name,
      totp_secret: admin.secret,
      qr_setup: admin.qrSetup,
      backup_codes: admin.backupCodes || [],
      updated_at: new Date().toISOString(),
    })
    .eq("email", admin.email);
  if (error) console.error("persistAdmin:", error.message);
}

// Ostatnie logowanie — wywoływane przy KAŻDym udanym zalogowaniu
async function touchLastLogin(email) {
  const { error } = await supabase
    .from("admin_users")
    .update({ last_login: new Date().toISOString() })
    .eq("email", email);
  if (error) console.error("touchLastLogin:", error.message);
}

// Sesja admina w bazie (hash tokenu) — przetrwa restart serwera (audyt #9)
async function issueAdminSession(req, res, admin) {
  const sessionToken = await adminSessions.createSession(admin.email);
  if (!sessionToken) throw new Error("Nie udało się utworzyć sesji admina");

  res.cookie("adminToken", sessionToken, {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    maxAge: 8 * 60 * 60 * 1000,
    path: "/",
  });
}

// KROK 1: Podaj email
// BEZPIECZEŃSTWO: odpowiedź jest IDENTYCZNA dla trzech przypadków:
//   a) email nie należy do admina,
//   b) admin z aktywnym 2FA,
//   c) admin bez 2FA, ale bez ważnego tokenu konfiguracji.
// Dzięki temu endpoint nie zdradza, kto jest administratorem (brak enumeracji),
// a kod QR (sekret TOTP) trafia wyłącznie do posiadacza jednorazowego linku z maila.
router.post("/start", loginLimiter, asyncHandler(async (req, res) => {
  const email = typeof req.body?.email === "string" ? req.body.email.trim().toLowerCase() : "";
  const setupToken = typeof req.body?.setupToken === "string" ? req.body.setupToken : "";
  const admin = email ? await adminsService.refreshAdminByEmail(email, req.app) : null;

  const VERIFY_RESPONSE = { step: "verify", message: "Wpisz kod z aplikacji" };

  if (!admin) {
    return res.json(VERIFY_RESPONSE); // bez zdradzania, że email nie istnieje
  }

  if (!admin.qrSetup) {
    // Konto czeka na konfigurację 2FA — QR tylko z ważnym tokenem z linku mailowego
    if (!adminsService.verifySetupToken(admin, setupToken)) {
      return res.json(VERIFY_RESPONSE); // celowo: taka sama odpowiedź jak wyżej
    }

    const otpauthUrl = `otpauth://totp/${encodeURIComponent(
      admin.email
    )}?secret=${admin.secret}&issuer=Panel%20Admin`;
    const QRCode = require("qrcode");
    const qrDataUrl = await QRCode.toDataURL(otpauthUrl);

    return res.json({
      step: "setup",
      message: "Zeskanuj kod QR w Google Authenticator",
      qrCode: qrDataUrl,
    });
  }

  res.json(VERIFY_RESPONSE);
}));

// KROK 2a: Potwierdź QR (pierwszy raz)
// Token konfiguracji wymagany PONOWNIE — to on, a nie sam email, uprawnia do setupu.
router.post("/verify-setup", loginLimiter, asyncHandler(async (req, res) => {
  const email = typeof req.body?.email === "string" ? req.body.email.trim().toLowerCase() : "";
  const token = typeof req.body?.token === "string" ? req.body.token : "";
  const setupToken = typeof req.body?.setupToken === "string" ? req.body.setupToken : "";
  const admin = email ? await adminsService.refreshAdminByEmail(email, req.app) : null;

  if (!admin || admin.qrSetup || !token) {
    return res.status(400).json({ error: "Nieprawidłowe dane" });
  }
  if (!adminsService.verifySetupToken(admin, setupToken)) {
    await recordAuditEvent({
      req,
      actorEmail: admin.email,
      action: "admin.login_setup",
      targetType: "admin_user",
      targetId: admin.email,
      status: "failure",
      metadata: { reason: "invalid_setup_token" },
    });
    return res
      .status(400)
      .json({ error: "Link konfiguracyjny jest nieprawidłowy lub wygasł. Poproś super administratora o nowy." });
  }

  const verified = await verifyTotpWithSharedReplayProtection(admin, token);

  if (!verified) {
    await recordAuditEvent({
      req,
      actorEmail: admin.email,
      action: "admin.login_setup",
      targetType: "admin_user",
      targetId: admin.email,
      status: "failure",
      metadata: { reason: "invalid_totp" },
    });
    return res.status(400).json({ error: "Nieprawidłowy kod" });
  }

  admin.qrSetup = true;
  await persistAdmin(admin);
  await adminsService.clearSetupToken(admin.email, req.app); // token jednorazowy

  await issueAdminSession(req, res, admin);

  // ← ostatnie logowanie (pierwsze — po aktywacji QR)
  await touchLastLogin(admin.email);

  await recordAuditEvent({
    req,
    actorEmail: admin.email,
    action: "admin.login_setup",
    targetType: "admin_user",
    targetId: admin.email,
    status: "success",
  });

  res.json({ success: true, admin: { email: admin.email, name: admin.name } });
}));

// KROK 2b: Standardowe logowanie (kod TOTP lub backup)
router.post("/verify", loginLimiter, asyncHandler(async (req, res) => {
  const email = typeof req.body?.email === "string" ? req.body.email.trim().toLowerCase() : "";
  const token = typeof req.body?.token === "string" ? req.body.token : "";
  const admin = email ? await adminsService.refreshAdminByEmail(email, req.app) : null;

  if (!admin || !admin.qrSetup || !token) {
    return res.status(400).json({ error: "Nieprawidłowe dane" });
  }

  let verified = await verifyTotpWithSharedReplayProtection(admin, token);
  let method = "totp";

  if (!verified && Array.isArray(admin.backupCodes)) {
    const cleanBackup = token.trim();
    const backupIndex = admin.backupCodes.findIndex(
      (bc) => !bc.used && typeof bc.code === "string" && bcrypt.compareSync(cleanBackup, bc.code)
    );
    if (backupIndex !== -1) {
      admin.backupCodes[backupIndex].used = true;
      await persistAdmin(admin);
      verified = true;
      method = "backup_code";
    }
  }

  if (!verified) {
    await recordAuditEvent({
      req,
      actorEmail: admin.email,
      action: "admin.login",
      targetType: "admin_user",
      targetId: admin.email,
      status: "failure",
      metadata: { reason: "invalid_code" },
    });
    return res.status(400).json({ error: "Nieprawidłowy kod" });
  }

  await issueAdminSession(req, res, admin);

  // ← ostatnie logowanie (standardowe logowanie)
  await touchLastLogin(admin.email);

  await recordAuditEvent({
    req,
    actorEmail: admin.email,
    action: "admin.login",
    targetType: "admin_user",
    targetId: admin.email,
    status: "success",
    metadata: { method },
  });

  res.json({ success: true, admin: { email: admin.email, name: admin.name } });
}));

// Wylogowanie
router.post("/wyloguj", asyncHandler(async (req, res) => {
  const token =
    req.headers.authorization?.replace("Bearer ", "") ||
    req.cookies?.adminToken;
  const existing = token ? await adminSessions.getSession(token).catch(() => null) : null;
  await adminSessions.deleteSession(token);
  if (existing?.email) {
    await recordAuditEvent({
      req,
      actorEmail: existing.email,
      action: "admin.logout",
      targetType: "admin_user",
      targetId: existing.email,
    });
  }
  res.clearCookie("adminToken");
  res.json({ success: true });
}));

router._helpers = {
  verifyTotpWithReplayProtection,
  verifyTotpWithSharedReplayProtection,
  lastTotpStepByEmail,
};

module.exports = router;
