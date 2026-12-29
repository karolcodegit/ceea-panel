// services/auditLog.js — INF-02: audit trail for sensitive admin actions.
// Never records secrets, tokens, passwords, TOTP secrets, or raw request bodies.
const defaultSupabase = require("../config/supabase");

const SENSITIVE_KEY_RE =
  /(secret|password|passwd|token|cookie|authorization|totp|backup_?code|api_?key|private_?key|credential|raw_?body|req_?body|^value$|^body$|^html$|^transcript$|^setup_?link$)/i;

const MAX_METADATA_KEYS = 20;
const MAX_STRING_LEN = 200;

let missingTableWarned = false;

function isMissingSchemaError(error) {
  if (!error) return false;
  const code = String(error.code || "").toUpperCase();
  const msg = String(error.message || "").toLowerCase();
  return (
    code === "42P01" ||
    code === "42703" ||
    code === "42883" ||
    code === "PGRST205" ||
    code === "PGRST204" ||
    code === "PGRST202" ||
    msg.includes("does not exist") ||
    msg.includes("could not find the table") ||
    msg.includes("could not find the function") ||
    msg.includes("schema cache")
  );
}

function sanitizeScalar(val) {
  if (val === null || val === undefined) return null;
  if (typeof val === "boolean") return val;
  if (typeof val === "number") return Number.isFinite(val) ? val : null;
  if (typeof val === "string") {
    return val.replace(/[\r\n\u0000-\u001f\u007f]+/g, " ").trim().slice(0, MAX_STRING_LEN);
  }
  return null;
}

function sanitizeMetadata(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return {};
  const out = {};
  let count = 0;
  for (const [rawKey, rawVal] of Object.entries(input)) {
    if (count >= MAX_METADATA_KEYS) break;
    const key = String(rawKey || "").trim().slice(0, 64);
    if (!key || SENSITIVE_KEY_RE.test(key)) continue;
    if (Array.isArray(rawVal)) {
      const cleaned = rawVal
        .slice(0, 10)
        .map(sanitizeScalar)
        .filter((v) => v !== null);
      out[key] = cleaned;
      count += 1;
      continue;
    }
    const scalar = sanitizeScalar(rawVal);
    if (scalar !== null) {
      out[key] = scalar;
      count += 1;
    }
  }
  return out;
}

function extractRequestMeta(req) {
  if (!req) return { ip: null, userAgent: null };
  const rawIp =
    (typeof req.ip === "string" && req.ip) ||
    req.socket?.remoteAddress ||
    null;
  const rawUa =
    typeof req.get === "function"
      ? req.get("user-agent")
      : req.headers?.["user-agent"] || null;
  return {
    ip: rawIp ? String(rawIp).trim().slice(0, 64) : null,
    userAgent: rawUa ? String(rawUa).replace(/[\r\n\u0000-\u001f]+/g, " ").trim().slice(0, 256) : null,
  };
}

async function recordAuditEvent({
  supabase = defaultSupabase,
  req = null,
  actorEmail = null,
  actorType = "admin",
  action,
  targetType = null,
  targetId = null,
  status = "success",
  metadata = {},
} = {}) {
  if (!action || !supabase || typeof supabase.from !== "function") {
    return { ok: false, skipped: true };
  }

  const { ip, userAgent } = extractRequestMeta(req);
  const resolvedActor =
    actorEmail ||
    req?.admin?.email ||
    req?.res?.locals?.adminUser?.email ||
    null;

  const row = {
    actor_email: resolvedActor ? String(resolvedActor).trim().toLowerCase().slice(0, 254) : null,
    actor_type: actorType === "system" ? "system" : "admin",
    action: String(action).trim().slice(0, 100),
    target_type: targetType ? String(targetType).trim().slice(0, 64) : null,
    target_id: targetId !== null && targetId !== undefined ? String(targetId).trim().slice(0, 128) : null,
    status: status === "failure" ? "failure" : "success",
    ip,
    user_agent: userAgent,
    metadata: sanitizeMetadata(metadata),
  };

  try {
    const { error } = await supabase.from("audit_logs").insert(row);
    if (error) {
      if (isMissingSchemaError(error)) {
        if (!missingTableWarned) {
          missingTableWarned = true;
          console.warn(
            "[auditLog] Tabela public.audit_logs nie istnieje — zastosuj supabase/migrations/20261227_02_audit_logs.sql."
          );
        }
        return { ok: false, missingTable: true };
      }
      console.error("[auditLog] Błąd zapisu zdarzenia:", error.message || error);
      return { ok: false, error };
    }
    return { ok: true };
  } catch (err) {
    console.error("[auditLog] Wyjątek zapisu zdarzenia:", err.message || err);
    return { ok: false, error: err };
  }
}

function resetAuditLogWarningsForTests() {
  missingTableWarned = false;
}

module.exports = {
  recordAuditEvent,
  sanitizeMetadata,
  isMissingSchemaError,
  resetAuditLogWarningsForTests,
};
