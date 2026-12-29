/** Polpo Mail REST helpers (dashboard unread). Docs: https://polpomail.com/developers */
const POLPO_API = "https://polpomail.com/api/v1";
const CACHE_TTL_MS = 60_000;
const POLPO_TIMEOUT_MS = Number(process.env.POLPO_TIMEOUT_MS || 8000);

let cache = { at: 0, value: null };

/** Read-only token for GET mailboxes / messages — never fall back to POLPO_MAIL_TOKEN (send). */
function readToken() {
  return process.env.POLPO_MAIL_TOKEN_READ || null;
}

function authHeaders() {
  const token = readToken();
  if (!token) return null;
  return {
    Authorization: `Bearer ${token}`,
    Accept: "application/json",
  };
}

function emptyResult(overrides = {}) {
  return {
    configured: Boolean(readToken()),
    unread: 0,
    needsReadScope: false,
    error: null,
    ...overrides,
  };
}

function sumUnread(mailboxes) {
  const list = Array.isArray(mailboxes) ? mailboxes : [];
  const inbox = list.find(
    (box) =>
      String(box.name || "").toUpperCase() === "INBOX" ||
      String(box.role || "").toLowerCase() === "inbox"
  );
  if (inbox) return Number(inbox.unread) || 0;

  return list
    .filter((box) => {
      const role = String(box.role || "").toLowerCase();
      const name = String(box.name || "").toLowerCase();
      return !["trash", "junk", "spam", "drafts", "sent"].includes(role) &&
        !/^(trash|junk|spam|kosz|drafts|sent|sent items)$/i.test(name);
    })
    .reduce((sum, box) => sum + (Number(box.unread) || 0), 0);
}

async function fetchUnreadFromApi() {
  const headers = authHeaders();
  if (!headers) {
    return emptyResult({
      configured: false,
      error: "Brak POLPO_MAIL_TOKEN_READ (token ze scope „read” do odczytu skrzynek)",
    });
  }

  const response = await fetch(`${POLPO_API}/mailboxes`, {
    headers,
    signal: AbortSignal.timeout(POLPO_TIMEOUT_MS),
  });
  if (response.status === 401) {
    return emptyResult({ error: "Token Polpo nieważny lub wygasły" });
  }
  if (response.status === 403) {
    let code = "";
    try {
      const body = await response.json();
      code = body?.error?.code || "";
    } catch (_) { /* ignore */ }
    if (code === "insufficient_scope") {
      return emptyResult({
        needsReadScope: true,
        error: "Token Polpo nie ma scope „read” — dodaj uprawnienie read w Settings › Access tokens",
      });
    }
    return emptyResult({ error: "Brak dostępu do skrzynek Polpo" });
  }
  if (!response.ok) {
    return emptyResult({ error: `Polpo API HTTP ${response.status}` });
  }

  const data = await response.json();
  return emptyResult({
    unread: sumUnread(data.mailboxes),
    error: null,
  });
}

async function getUnreadCount({ force = false } = {}) {
  const now = Date.now();
  if (!force && cache.value && now - cache.at < CACHE_TTL_MS) {
    return cache.value;
  }
  try {
    const value = await fetchUnreadFromApi();
    cache = { at: now, value };
    return value;
  } catch (error) {
    const value = emptyResult({
      error: error.message || "Nie udało się pobrać Polpo",
    });
    cache = { at: now, value };
    return value;
  }
}

/** Unread + recent INBOX messages for executive dashboard. */
async function getInboxSnapshot({ limit = 5 } = {}) {
  const unread = await getUnreadCount();
  const base = {
    ...unread,
    recent: [],
  };
  if (!unread.configured || unread.needsReadScope || unread.error) return base;

  const headers = authHeaders();
  if (!headers) return base;

  try {
    const response = await fetch(
      `${POLPO_API}/messages?mailbox=INBOX&limit=${Math.min(Number(limit) || 5, 20)}`,
      { headers, signal: AbortSignal.timeout(POLPO_TIMEOUT_MS) }
    );
    if (response.status === 403) {
      return { ...base, needsReadScope: true, error: "Token Polpo nie ma scope „read”" };
    }
    if (!response.ok) return base;
    const data = await response.json();
    base.recent = (data.messages || []).map((msg) => ({
      id: msg.id,
      from: msg.from || "",
      subject: msg.subject || "(bez tematu)",
      date: msg.date || null,
      unseen: msg.seen === false,
    }));
    return base;
  } catch (_) {
    return base;
  }
}

function clearCache() {
  cache = { at: 0, value: null };
}

module.exports = {
  getUnreadCount,
  getInboxSnapshot,
  clearCache,
  CACHE_TTL_MS,
};
