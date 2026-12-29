// services/agent/verification.js — potwierdzenie adresu e-mail rozmówcy czatu
// Jednorazowy kod na e-mail z zamówienia/zapisu; dopiero po nim wolno czytać status.
// Stan żyje w pamięci procesu: restart lub inna instancja = weryfikacja od nowa (fail-closed).

const crypto = require("crypto");

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
const CODE_TTL_MS = 10 * MINUTE_MS;
const VERIFIED_TTL_MS = 30 * MINUTE_MS;
const SESSION_TTL_MS = 2 * HOUR_MS;
const MAX_SESSIONS = 5000;
const MAX_CODE_ATTEMPTS = 5;
// Skrzynka Polpo ma wspólny limit 50/h i 200/dobę — kody nie mogą go wyczerpać.
const SEND_LIMITS = {
  email: { max: 3, windowMs: HOUR_MS },
  ip: { max: 10, windowMs: HOUR_MS },
  globalHour: { max: 20, windowMs: HOUR_MS },
  globalDay: { max: 60, windowMs: 24 * HOUR_MS },
};

function hashCode(sessionId, code) {
  return crypto.createHash("sha256").update(`${sessionId}:${code}`).digest();
}

function createVerification({
  sendCode,
  now = () => Date.now(),
  generateCode = () => String(crypto.randomInt(0, 1_000_000)).padStart(6, "0"),
  limits = SEND_LIMITS,
} = {}) {
  const sessions = new Map();
  const sends = new Map();

  function prune() {
    const t = now();
    for (const [id, s] of sessions) {
      if (t - s.touchedAt > SESSION_TTL_MS) sessions.delete(id);
    }
    while (sessions.size >= MAX_SESSIONS) sessions.delete(sessions.keys().next().value);
  }

  function open(id) {
    const existing = typeof id === "string" ? sessions.get(id) : null;
    if (existing && now() - existing.touchedAt <= SESSION_TTL_MS) {
      existing.touchedAt = now();
      return existing;
    }
    prune();
    const session = {
      id: crypto.randomBytes(32).toString("base64url"),
      touchedAt: now(),
      topic: null,
      awaitingEmail: false,
      pending: null,
      verified: null,
      transfer: null, // nieopłacone zamówienia i krok rozmowy o przelewie (statusFlow.js)
      hidden: new Set(), // skróty wklejonych potwierdzeń — nie trafiają do logów ani modelu
    };
    sessions.set(session.id, session);
    return session;
  }

  function recentSends(key, windowMs) {
    const recent = (sends.get(key) || []).filter((at) => now() - at < windowMs);
    if (recent.length) sends.set(key, recent);
    else sends.delete(key);
    return recent;
  }

  function reserveSend(email, ip) {
    for (const [key, times] of sends) {
      if (now() - times[times.length - 1] >= 24 * HOUR_MS) sends.delete(key);
    }
    const buckets = [
      [`email:${email}`, limits.email],
      [`ip:${ip}`, limits.ip],
      ["globalHour", limits.globalHour],
      ["globalDay", limits.globalDay],
    ];
    if (buckets.some(([key, l]) => recentSends(key, l.windowMs).length >= l.max)) return false;
    for (const [key] of buckets) sends.set(key, [...(sends.get(key) || []), now()]);
    return true;
  }

  async function requestCode(session, email, ip) {
    session.verified = null;
    session.pending = null;
    session.transfer = null;
    if (!reserveSend(email, ip)) return "limited";

    const code = generateCode();
    try {
      await sendCode(email, { code });
    } catch (err) {
      console.error("[agent/verification] wysyłka kodu nie powiodła się:", err.message);
      return "mail_failed";
    }
    session.awaitingEmail = false;
    session.pending = {
      email,
      hash: hashCode(session.id, code),
      expiresAt: now() + CODE_TTL_MS,
      attempts: 0,
    };
    return "sent";
  }

  function submitCode(session, code) {
    const pending = session.pending;
    if (!pending || now() > pending.expiresAt) {
      return "expired";
    }
    if (pending.attempts >= MAX_CODE_ATTEMPTS) return "locked";
    pending.attempts += 1;
    if (!crypto.timingSafeEqual(pending.hash, hashCode(session.id, code))) {
      return pending.attempts >= MAX_CODE_ATTEMPTS ? "locked" : "wrong";
    }
    session.verified = { email: pending.email, expiresAt: now() + VERIFIED_TTL_MS };
    session.pending = null;
    return "ok";
  }

  function verifiedEmail(session) {
    if (!session?.verified || now() > session.verified.expiresAt) return null;
    return session.verified.email;
  }

  return { open, requestCode, submitCode, verifiedEmail };
}

module.exports = { createVerification, CODE_TTL_MS, MAX_CODE_ATTEMPTS, SEND_LIMITS };
