// routes/agent.js — webhook mailowy agenta AI oraz publiczny czat "Edzio"
// Montowany w routes/admin.js: router.use('/agent', adminOnly, requireAdmin, require('./agent'));
// Autoryzacja /mail-inbound: nagłówek x-agent-secret (fail-closed, timingSafeEqual, rate limit).

const crypto = require('crypto');
const express = require('express');
const rateLimit = require('express-rate-limit');
const OpenAI = require('openai');

const defaultSupabase = require('../config/supabase');
const { handleInbound, handleChat, OPENAI_TIMEOUT_MS } = require('../services/agent/llm');
const {
  defaultBudget,
  BudgetExceededError,
  BudgetUnavailableError,
} = require('../services/agent/budget');
const defaultMailer = require('../services/mailer');
const { notify: defaultNotify } = require('../services/notify');
const { createVerification } = require('../services/agent/verification');
const { createStatusFlow, redactMessage, hideConfirmation } = require('../services/agent/statusFlow');
const { FILE_TYPES, MAX_FILE_BYTES } = require('../services/agent/transferConfirmations');

const MIN_WEBHOOK_SECRET_LEN = 32;
const MAX_CHAT_MESSAGES = 10;
const MAX_CHAT_MESSAGE_CHARS = 1000;
const MAX_CHAT_TOTAL_CHARS = 4500;
const MAX_CONFIRMATION_CHARS = 3000; // wklejone potwierdzenie przelewu bywa dłuższe niż zwykła wiadomość
const INTERNAL_DOMAINS = ['ceea.org.pl'];
const SIMPLE_EMAIL_RE = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;

let cachedOpenAIClient = null;
let cachedOpenAIKey = null;

function getOpenAIClient() {
  const apiKey = String(process.env.OPENAI_API_KEY || '').trim();
  if (!apiKey) return null;
  if (!cachedOpenAIClient || cachedOpenAIKey !== apiKey) {
    cachedOpenAIClient = new OpenAI({
      apiKey,
      timeout: OPENAI_TIMEOUT_MS,
      maxRetries: 1,
    });
    cachedOpenAIKey = apiKey;
  }
  return cachedOpenAIClient;
}

function getSupportEmail() {
  return process.env.SUPPORT_EMAIL || process.env.ORG_EMAIL || 'sekretariat@ceea.org.pl';
}

function getEscalationEmail() {
  return process.env.CHAT_ESCALATION_EMAIL || getSupportEmail();
}

function isDryRun() {
  return (process.env.AGENT_DRY_RUN || 'true') === 'true';
}

function timingSafeSecretEqual(provided, expected) {
  if (typeof provided !== 'string' || typeof expected !== 'string') return false;
  if (!provided || !expected) return false;
  const a = crypto.createHash('sha256').update(provided).digest();
  const b = crypto.createHash('sha256').update(expected).digest();
  return crypto.timingSafeEqual(a, b);
}

function sanitizeHeaderText(value, maxLen = 200) {
  return String(value || '')
    .replace(/[\r\n\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

function extractSingleEmail(raw) {
  if (typeof raw !== 'string') return null;
  if (/[\r\n\u0000-\u001f\u007f]/.test(raw)) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 320) return null;
  // Reject multiple recipients / header smuggling separators
  if (trimmed.includes(',') || trimmed.includes(';')) return null;

  let addr = trimmed;
  if (trimmed.includes('<') || trimmed.includes('>')) {
    const match = trimmed.match(/^[^<>]*<\s*([^<>\s]+)\s*>$/);
    if (!match) return null;
    addr = match[1];
  }
  addr = addr.trim().toLowerCase();
  if (!addr || addr.length > 254 || !SIMPLE_EMAIL_RE.test(addr)) return null;
  return addr;
}

function isInternalDomain(email) {
  const parsed = extractSingleEmail(email) || String(email || '').trim().toLowerCase();
  const at = parsed.lastIndexOf('@');
  if (at === -1) return false;
  const domain = parsed.slice(at + 1).replace(/>+$/, '');
  return INTERNAL_DOMAINS.some((d) => domain === d || domain.endsWith(`.${d}`));
}

function looksLikeAutoReply(headers = {}) {
  if (!headers || typeof headers !== 'object') return false;
  const h = Object.fromEntries(
    Object.entries(headers).map(([k, v]) => [String(k).toLowerCase(), String(v || '').toLowerCase()])
  );
  if (h['auto-submitted'] && h['auto-submitted'] !== 'no') return true;
  if (h['x-auto-response-suppress'] && /\b(all|oof|auto)\b/.test(h['x-auto-response-suppress'])) return true;
  if (h.precedence && /\b(bulk|junk|list|auto_reply)\b/.test(h.precedence)) return true;
  if (h['list-id']) return true;
  return false;
}

function isSenderAuthenticated(body = {}) {
  if (process.env.AGENT_REQUIRE_EMAIL_AUTH === 'false') return true;
  const auth = body && typeof body.auth === 'object' && body.auth ? body.auth : {};
  const spf = String(auth.spf ?? body.spf ?? '').toLowerCase().trim();
  const dkim = String(auth.dkim ?? body.dkim ?? '').toLowerCase().trim();
  const dmarc = String(auth.dmarc ?? body.dmarc ?? '').toLowerCase().trim();

  if (dmarc === 'pass') return true;
  if (spf === 'pass' && dkim === 'pass') return true;

  const headers = body && typeof body.headers === 'object' && body.headers ? body.headers : {};
  const authResultsEntry = Object.entries(headers).find(
    ([k]) => String(k).toLowerCase() === 'authentication-results'
  );
  if (authResultsEntry) {
    const val = String(authResultsEntry[1] || '').toLowerCase();
    if (/\bdmarc=pass\b/.test(val)) return true;
    if (/\bspf=pass\b/.test(val) && /\bdkim=pass\b/.test(val)) return true;
  }
  return false;
}

// ── Layout odpowiedzi agenta — spójny z services/email/layout.js ──
function escapeHtml(s) {
  return String(s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
function textToHtml(text) {
  return escapeHtml(text)
    .split(/\n{2,}/)
    .map(p => `<p style="margin:0 0 14px;line-height:1.6;color:#1f2937;">${p.replace(/\n/g, '<br>')}</p>`)
    .join('');
}
function agentReplyHtml(replyText) {
  return `<!doctype html><html lang="pl"><body style="margin:0;padding:0;background:#f3f4f6;font-family:Arial,Helvetica,sans-serif;">
  <div style="max-width:600px;margin:0 auto;padding:24px 12px;">
    <div style="background:#ffffff;border-radius:12px;overflow:hidden;box-shadow:0 1px 3px rgba(0,0,0,.08);">
      <div style="height:6px;background:#dc2626;"></div>
      <div style="padding:28px 28px 8px;">
        <img src="cid:ceea-logo" alt="CEEA" style="height:36px;margin-bottom:20px;">
        ${textToHtml(replyText)}
        <p style="margin:24px 0 0;padding-top:16px;border-top:1px solid #e5e7eb;font-size:12px;line-height:1.5;color:#6b7280;">
          Ta odpowiedź została przygotowana przez asystenta CEEA. Jeśli sprawa wymaga uwagi sekretariatu,
          po prostu odpisz na tego maila — Twoja wiadomość trafi do człowieka.
        </p>
      </div>
      <div style="padding:16px 28px 24px;font-size:12px;color:#9ca3af;">CEEA — ceea.org.pl</div>
    </div>
  </div>
</body></html>`;
}

function validMessages(body) {
  if (!body || !Array.isArray(body.messages)) return null;
  const cleaned = body.messages
    .slice(-MAX_CHAT_MESSAGES)
    .filter((m) => m && typeof m === 'object')
    .map((m) => ({
      role: m.role === 'assistant' ? 'assistant' : 'user',
      content: String(m.content || '').trim().slice(0, MAX_CHAT_MESSAGE_CHARS),
    }))
    .filter((m) => m.content.length > 0);
  if (!cleaned.length) return null;

  // Enforce total character budget across history, keeping the newest messages.
  const bounded = [];
  let totalChars = 0;
  for (let i = cleaned.length - 1; i >= 0; i--) {
    const msg = cleaned[i];
    if (totalChars + msg.content.length > MAX_CHAT_TOTAL_CHARS) {
      if (bounded.length === 0) {
        bounded.unshift({ role: msg.role, content: msg.content.slice(0, MAX_CHAT_TOTAL_CHARS) });
      }
      break;
    }
    bounded.unshift(msg);
    totalChars += msg.content.length;
  }
  return bounded.length ? bounded : null;
}

function createAgentRouter(deps = {}) {
  const router = express.Router();
  const supabase = deps.supabase || defaultSupabase;
  const mailer = deps.mailer || defaultMailer;
  const notify = deps.notify || defaultNotify;
  const budget = deps.budget || defaultBudget;
  const resolveOpenAI = deps.getOpenAIClient || getOpenAIClient;
  const inboundHandler = deps.handleInbound || handleInbound;
  const chatHandler = deps.handleChat || handleChat;
  const verification =
    deps.verification || createVerification({ sendCode: (to, data) => mailer.sendChatCodeEmail(to, data) });
  const statusFlow = createStatusFlow({
    supabase,
    verification,
    supportEmail: getSupportEmail,
    extractSingleEmail,
    notify,
  });

  const inboundLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: deps.inboundMaxPerMinute || 30,
    standardHeaders: true,
    legacyHeaders: false,
    message: { ok: false, error: 'Za dużo żądań webhooka.' },
  });

  const chatMinuteLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: deps.chatMaxPerMinute || 12,
    standardHeaders: true,
    legacyHeaders: false,
    message: { ok: false, error: 'Za dużo zapytań — spróbuj za chwilę.' },
  });

  const chatHourLimiter = rateLimit({
    windowMs: 60 * 60 * 1000,
    max: deps.chatMaxPerHour || 60,
    standardHeaders: true,
    legacyHeaders: false,
    message: { ok: false, error: 'Przekroczono godzinowy limit zapytań — spróbuj później.' },
  });

  const escalateLimiter = rateLimit({
    windowMs: 60 * 60 * 1000,
    max: deps.escalateMaxPerHour || 3,
    standardHeaders: true,
    legacyHeaders: false,
    message: { ok: false, error: 'Zbyt wiele zgłoszeń — skontaktuj się bezpośrednio z sekretariatem.' },
  });

  const fileLimiter = rateLimit({
    windowMs: 60 * 60 * 1000,
    max: deps.filesMaxPerHour || 10,
    standardHeaders: true,
    legacyHeaders: false,
    message: { ok: false, error: 'Zbyt wiele plików — spróbuj później.' },
  });

  const chatReply = (session, result) => ({
    ok: true,
    action: 'reply',
    reply: result.replyText,
    choices: result.choices || [],
    upload: !!result.upload,
    sessionId: session.id,
  });

  router.post('/mail-inbound', inboundLimiter, express.json({ limit: '512kb' }), async (req, res) => {
    const expectedSecret = String(process.env.AGENT_WEBHOOK_SECRET || '');
    if (expectedSecret.length < MIN_WEBHOOK_SECRET_LEN) {
      return res.status(503).json({ ok: false, error: 'Webhook nie jest skonfigurowany.' });
    }
    const providedSecret = req.get('x-agent-secret') || '';
    if (!timingSafeSecretEqual(providedSecret, expectedSecret)) {
      return res.status(401).json({ ok: false });
    }

    const fromEmail = extractSingleEmail(req.body?.from);
    const subject = sanitizeHeaderText(req.body?.subject || '', 180);
    const text = String(req.body?.text || '').slice(0, 6000);

    if (!fromEmail || !text.trim()) {
      return res.status(400).json({ ok: false, error: 'nieprawidłowy from lub brak text' });
    }
    if (looksLikeAutoReply(req.body?.headers)) {
      return res.json({ ok: true, skipped: 'auto-reply' });
    }
    if (isInternalDomain(fromEmail)) {
      return res.json({ ok: true, skipped: 'internal' });
    }

    const openai = resolveOpenAI();
    if (!openai) {
      return res.status(503).json({ ok: false, error: 'Asystent AI nie jest skonfigurowany.' });
    }

    const senderVerified = isSenderAuthenticated(req.body);
    const dryRun = isDryRun();
    const supportEmail = getSupportEmail();

    try {
      const result = await inboundHandler({
        supabase,
        openai,
        fromEmail,
        subject,
        bodyText: text,
        senderVerified,
        budget,
      });

      const { error: insErr } = await supabase.from('agent_drafts').insert({
        from_email: fromEmail,
        subject,
        inbound_text: text.slice(0, 2000),
        draft_reply: result.replyText || null,
        action: result.action === 'escalate' ? 'escalated' : (dryRun ? 'draft' : 'sent'),
        escalate_reason: result.escalateReason || null,
        meta: {
          toolLog: result.toolLog,
          senderVerified,
          usage: result.usage || null,
          costUsd: result.costUsd ?? 0,
        },
      });
      if (insErr) console.error('agent_drafts insert:', insErr.message);

      const cleanBaseSubject = subject || 'Wiadomość CEEA';
      const replySubject = sanitizeHeaderText(
        /^re:/i.test(cleanBaseSubject) ? cleanBaseSubject : `Re: ${cleanBaseSubject}`,
        200
      );

      if (result.action === 'reply' && !dryRun) {
        const queue = req.app?.get?.('emailQueue');
        if (queue && typeof queue.enqueue === 'function') {
          await queue.enqueue({
            recipientEmail: fromEmail,
            recipientName: '',
            subject: replySubject,
            html: agentReplyHtml(result.replyText),
            text: result.replyText,
            courseId: null,
            templateKey: 'agent_reply',
          });
        } else {
          await mailer.sendMail({
            to: fromEmail,
            subject: replySubject,
            html: agentReplyHtml(result.replyText),
            text: result.replyText,
          });
        }
      }

      if (result.action === 'escalate') {
        console.warn(`[agent] eskalacja od ${fromEmail}: ${result.escalateReason}`);
        try {
          const escSubject = sanitizeHeaderText(`[Agent AI — do przejęcia] ${cleanBaseSubject}`, 200);
          const escText = [
            'Agent AI eskalował sprawę do człowieka.',
            '',
            `Od: ${fromEmail}${senderVerified ? '' : ' (SPF/DKIM/DMARC niezweryfikowany)'}`,
            `Temat: ${cleanBaseSubject}`,
            `Powód eskalacji: ${result.escalateReason}`,
            '',
            '--- Treść wiadomości klienta ---',
            text.slice(0, 3000),
          ].join('\n');
          const escHtml = agentReplyHtml(escText);
          const queue = req.app?.get?.('emailQueue');
          if (queue && typeof queue.enqueue === 'function') {
            await queue.enqueue({
              recipientEmail: supportEmail,
              recipientName: 'Sekretariat CEEA',
              subject: escSubject,
              html: escHtml,
              text: escText,
              courseId: null,
              templateKey: 'agent_escalation',
            });
          } else {
            await mailer.sendMail({
              to: supportEmail,
              subject: escSubject,
              text: escText,
              html: escHtml,
            });
          }
        } catch (e2) {
          console.error('[agent] powiadomienie o eskalacji nie wyszło:', e2.message);
        }
      }

      return res.json({ ok: true, action: result.action, dryRun });
    } catch (e) {
      if (e instanceof BudgetExceededError) {
        return res.status(429).json({ ok: false, error: 'Dzienny limit budżetu AI został wyczerpany.', code: e.code });
      }
      if (e instanceof BudgetUnavailableError) {
        console.error('[agent] błąd budżetu /mail-inbound:', e.message);
        return res.status(503).json({ ok: false, error: 'Usługa asystenta tymczasowo niedostępna.' });
      }
      console.error('[agent] błąd:', e.message);
      return res.status(500).json({ ok: false });
    }
  });

  // POST /agent/chat — główna rozmowa z Edziem
  router.post('/chat', chatMinuteLimiter, chatHourLimiter, express.json({ limit: '32kb' }), async (req, res) => {
    const messages = validMessages(req.body || {});
    if (!messages) return res.status(400).json({ ok: false, error: 'brak wiadomości' });

    const session = verification.open(req.body.sessionId);
    const lastMessage = messages[messages.length - 1];
    let text = lastMessage.role === 'user' ? lastMessage.content : '';
    const fullText = String(req.body.messages.at(-1)?.content || '').trim().slice(0, MAX_CONFIRMATION_CHARS);
    if (text && fullText.startsWith(text)) text = fullText;
    // Liczone dopiero po handlePending, bo tam wiadomość może zostać rozpoznana jako potwierdzenie przelewu.
    const redactAll = () => messages.map((m) => redactMessage(hideConfirmation(session, m)));

    try {
      let result = await statusFlow.handlePending(session, text, req.ip);
      if (!result) {
        const openai = resolveOpenAI();
        if (!openai) {
          return res.status(503).json({ ok: false, error: 'Asystent AI jest tymczasowo niedostępny.' });
        }
        result = await chatHandler({ supabase, openai, messages: redactAll(), budget });
        if (result.action === 'status') {
          result = { ...result, ...(await statusFlow.handleStatusRequest(session, result.topic, text, req.ip)) };
        } else if (result.action === 'escalate') {
          result = { ...result, ...(await statusFlow.selfServiceInsteadOfEscalation(session, text, req.ip)) };
        }
      }

      const safeMessages = redactAll();
      const { error: insErr } = await supabase.from('agent_drafts').insert({
        from_email: 'chat-widget@ceea.org.pl',
        subject: 'czat www',
        inbound_text: JSON.stringify(safeMessages).slice(0, 2000),
        draft_reply: result.replyText ? redactMessage({ role: 'assistant', content: result.replyText }).content : null,
        action: result.action === 'escalate' ? 'escalated' : 'chat',
        escalate_reason: result.escalateReason || null,
        meta: {
          toolLog: result.toolLog,
          channel: 'chat',
          usage: result.usage || null,
          costUsd: result.costUsd ?? 0,
        },
      });
      if (insErr) console.error('agent_drafts insert (chat):', insErr.message);

      if (result.action === 'escalate') {
        return res.json({
          ok: true,
          action: 'escalate',
          escalateReason: result.escalateReason,
          sessionId: session.id,
        });
      }
      return res.json({
        ...chatReply(session, result),
        // widget podmienia u siebie treść ostatniej wiadomości, żeby potwierdzenie nie krążyło w historii
        replaceLast: hideConfirmation(session, lastMessage).content !== lastMessage.content ? safeMessages.at(-1).content : undefined,
      });
    } catch (e) {
      if (e instanceof BudgetExceededError) {
        return res.status(429).json({
          ok: false,
          error: 'Dzienny limit zapytań asystenta został wyczerpany.',
          code: e.code,
        });
      }
      if (e instanceof BudgetUnavailableError) {
        console.error('[agent] błąd budżetu /chat:', e.message);
        return res.status(503).json({ ok: false, error: 'Asystent AI jest tymczasowo niedostępny.' });
      }
      console.error('[agent] błąd /chat:', e.message);
      return res.status(500).json({ ok: false, error: 'błąd serwera' });
    }
  });

  // POST /agent/transfer-file — plik z potwierdzeniem przelewu; tylko po kodzie z e-maila i przy nieopłaconym zamówieniu
  router.post(
    '/transfer-file',
    fileLimiter,
    (req, res, next) => {
      req.chatSession = verification.open(req.get('x-chat-session'));
      if (statusFlow.canAttach(req.chatSession)) return next();
      return res.status(403).json({ ok: false, error: 'Najpierw sprawdź status zamówienia w czacie.' });
    },
    express.raw({ type: FILE_TYPES, limit: MAX_FILE_BYTES }),
    async (req, res) => {
      try {
        const type = String(req.get('content-type') || '').split(';')[0].trim().toLowerCase();
        const result = await statusFlow.handleFile(req.chatSession, { type, data: req.body });
        return res.json(chatReply(req.chatSession, result));
      } catch (e) {
        console.error('[agent] błąd /transfer-file:', e.message);
        return res.status(500).json({ ok: false, error: 'błąd serwera' });
      }
    }
  );

  // POST /agent/escalate — zgłoszenie z czatu do człowieka (ticket + kolejka mailowa + dzwonek)
  router.post('/escalate', escalateLimiter, express.json({ limit: '32kb' }), async (req, res) => {
    const received = validMessages(req.body || {});
    if (!received) return res.status(400).json({ ok: false, error: 'brak wiadomości' });
    const session = verification.open(req.body.sessionId);
    const messages = received.map((m) => hideConfirmation(session, m));
    const contact = sanitizeHeaderText(req.body?.contact || '', 300);
    const reason = sanitizeHeaderText(req.body?.reason || '', 500) || null;
    const escalationEmail = getEscalationEmail();

    try {
      await budget.consumeDailyEscalation({ supabase });
    } catch (e) {
      if (e instanceof BudgetExceededError) {
        return res.status(429).json({
          ok: false,
          error: 'Osiągnięto dzienny limit zgłoszeń — skontaktuj się bezpośrednio z sekretariatem.',
        });
      }
      console.error('[agent] błąd limitu /escalate:', e.message);
      return res.status(503).json({ ok: false, error: 'Nie udało się zweryfikować limitu zgłoszeń.' });
    }

    try {
      const { error } = await supabase.from('chat_tickets').insert({
        contact: contact || null,
        transcript: messages,
        escalate_reason: reason,
        status: 'new',
        assigned_to: escalationEmail,
      });
      if (error) console.error('[agent] chat_tickets insert:', error.message);
    } catch (e) {
      console.error('[agent] chat_tickets:', e.message);
    }

    const transcriptText = messages
      .map((m) => `${m.role === 'user' ? 'Klient' : 'Edzio'}: ${m.content}`)
      .join('\n');

    const lastPreview = sanitizeHeaderText(
      messages.length ? messages[messages.length - 1].content.slice(0, 80) : 'nowe zgłoszenie',
      80
    );
    const escSubject = sanitizeHeaderText(`[Czat CEEA — do przejęcia] ${lastPreview}`, 200);
    const escText = [
      'Klient czatu AI na ceea.org.pl nie dostał odpowiedzi i prosi o kontakt.',
      contact ? `Kontakt klienta: ${contact}` : 'Kontakt klienta: brak (klient nie zostawił danych).',
      '',
      '--- Transkrypcja rozmowy ---',
      transcriptText.slice(0, 4000),
    ].join('\n');

    try {
      const queue = req.app?.get?.('emailQueue');
      if (!queue || typeof queue.enqueue !== 'function') {
        throw new Error('Kolejka mailowa nie jest dostępna');
      }
      await queue.enqueue({
        recipientEmail: escalationEmail,
        recipientName: 'Obsługa czatu CEEA',
        subject: escSubject,
        html: agentReplyHtml(escText),
        text: escText,
        courseId: null,
        templateKey: 'chat_escalation',
      });
    } catch (e) {
      console.error('[agent] kolejkowanie e-maila eskalacji nie powiodło się:', e.message);
      return res.status(503).json({ ok: false, error: 'nie udało się zapisać zgłoszenia do wysyłki' });
    }

    const lastUserMsg = [...messages].reverse().find((m) => m.role === 'user');
    try {
      await notify({
        type: 'chat',
        title: `Zgłoszenie z czatu: ${sanitizeHeaderText(lastUserMsg ? lastUserMsg.content : 'nowe zgłoszenie', 60)}`,
        body: contact ? `Kontakt: ${contact}` : 'Bez kontaktu od użytkownika.',
        link: '/zgloszenia',
      });
    } catch (e) {
      console.error('[agent] notify /escalate:', e.message);
    }

    return res.json({ ok: true });
  });

  return router;
}

const defaultRouter = createAgentRouter();
defaultRouter.createAgentRouter = createAgentRouter;
defaultRouter._helpers = {
  getOpenAIClient,
  timingSafeSecretEqual,
  sanitizeHeaderText,
  extractSingleEmail,
  isInternalDomain,
  looksLikeAutoReply,
  isSenderAuthenticated,
  validMessages,
  MIN_WEBHOOK_SECRET_LEN,
  MAX_CHAT_MESSAGES,
  MAX_CHAT_MESSAGE_CHARS,
  MAX_CHAT_TOTAL_CHARS,
};

module.exports = defaultRouter;
