// routes/agent.js — webhook mailowy agenta AI (v2.1, dopasowany do services/mailer.js)
// Montowany w routes/admin.js: router.use('/agent', require('./agent'));
// Trasa PUBLICZNA: bez adminOnly (to nie panel), bez CSRF (API z nagłówkiem —
// dopisz '/agent/mail-inbound' do wyjątków w middleware/csrf.js, obok /api/track).
// Autoryzacja: nagłówek x-agent-secret.

const express = require('express');
const router = express.Router();

const { createClient } = require('@supabase/supabase-js');
const OpenAI = require('openai');
const { handleInbound, handleChat } = require('../services/agent/llm');
const mailer = require('../services/mailer'); // sendMail({to, subject, html, text}) — Polpo Mail SMTP
const { notify } = require('../services/notify');

// TODO: jeśli panel ma już wspólny klient Supabase — użyj jego zamiast tworzyć nowy.
const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY, {
  auth: { persistSession: false },
});
const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });

const DRY_RUN = (process.env.AGENT_DRY_RUN || 'true') === 'true';
const SUPPORT = process.env.SUPPORT_EMAIL || 'sekretariat@ceea.org.pl';

// ── Layout odpowiedzi agenta — spójny z services/email/layout.js ──
// (biała karta, brand bar #dc2626, logo CID ceea-logo dokładane przez mailer.sendMail)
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

function looksLikeAutoReply(headers = {}) {
  const h = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v).toLowerCase()]));
  return h['auto-submitted'] && h['auto-submitted'] !== 'no';
}

router.post('/mail-inbound', express.json({ limit: '512kb' }), async (req, res) => {
  if (req.get('x-agent-secret') !== process.env.AGENT_WEBHOOK_SECRET) {
    return res.status(401).json({ ok: false });
  }

  const from = String(req.body.from || '').trim();
  const subject = String(req.body.subject || '');
  const text = String(req.body.text || '').slice(0, 8000);

  if (!from || !text) return res.status(400).json({ ok: false, error: 'brak from/text' });
  if (looksLikeAutoReply(req.body.headers)) return res.json({ ok: true, skipped: 'auto-reply' });
  if (from.toLowerCase().endsWith('@ceea.org.pl')) return res.json({ ok: true, skipped: 'internal' });

  try {
    const result = await handleInbound({ supabase, openai, fromEmail: from, subject, bodyText: text });

    // audyt — zawsze
    const { error: insErr } = await supabase.from('agent_drafts').insert({
      from_email: from,
      subject,
      inbound_text: text.slice(0, 4000),
      draft_reply: result.replyText || null,
      action: result.action === 'escalate' ? 'escalated' : (DRY_RUN ? 'draft' : 'sent'),
      escalate_reason: result.escalateReason || null,
      meta: { toolLog: result.toolLog },
    });
    if (insErr) console.error('agent_drafts insert:', insErr.message);

    const replySubject = subject.startsWith('Re:') ? subject : `Re: ${subject}`;

    // wysyłka odpowiedzi klientowi (layout panelowy, Polpo Mail)
    if (result.action === 'reply' && !DRY_RUN) {
      await mailer.sendMail({
        to: from,
        subject: replySubject,
        html: agentReplyHtml(result.replyText),
        text: result.replyText,
      });
    }

    // eskalacja → powiadomienie sekretariatu ze skrótem sprawy
    if (result.action === 'escalate') {
      console.warn(`[agent] eskalacja od ${from}: ${result.escalateReason}`);
      try {
        await mailer.sendMail({
          to: SUPPORT,
          subject: `[Agent AI — do przejęcia] ${subject}`.slice(0, 200),
          text: [
            `Agent AI eskalował sprawę do człowieka.`,
            ``,
            `Od: ${from}`,
            `Temat: ${subject}`,
            `Powód eskalacji: ${result.escalateReason}`,
            ``,
            `--- Treść wiadomości klienta ---`,
            text.slice(0, 3000),
          ].join('\n'),
          html: agentReplyHtml(
            `Agent AI eskalował sprawę do człowieka.\n\nOd: ${from}\nTemat: ${subject}\nPowód: ${result.escalateReason}\n\n--- Treść wiadomości ---\n${text.slice(0, 3000)}`
          ),
        });
      } catch (e2) {
        console.error('[agent] powiadomienie o eskalacji nie wyszło:', e2.message);
      }
    }

    res.json({ ok: true, action: result.action, dryRun: DRY_RUN });
  } catch (e) {
    console.error('[agent] błąd:', e.message);
    res.status(500).json({ ok: false });
  }
});

// ─────────────────────────────────────────────────────────────
// Publiczny czat AI z widgetu na ceea.org.pl (ceea-chat.js)
// Trasa PUBLICZNA: bez adminOnly, bez CSRF (patrz middleware/csrf.js),
// CORS + preflight w server.js. Ograniczenie tempa: limiter w pamięci.
// ─────────────────────────────────────────────────────────────

// 20 zapytań/min na IP — wystarczy na realny ruch, tłumi roboty
const chatHits = new Map();
function chatRateLimit(req, res) {
  const ip = req.ip || 'unknown';
  const now = Date.now();
  const rec = chatHits.get(ip) || { count: 0, reset: now + 60_000 };
  if (now > rec.reset) { rec.count = 0; rec.reset = now + 60_000; }
  rec.count += 1;
  chatHits.set(ip, rec);
  // okazjonalne sprzątanie mapy
  if (chatHits.size > 5000) {
    for (const [k, v] of chatHits) if (now > v.reset) chatHits.delete(k);
  }
  if (rec.count > 20) {
    res.status(429).json({ ok: false, error: 'Za dużo zapytań — spróbuj za chwilę.' });
    return false;
  }
  return true;
}

function validMessages(body) {
  if (!Array.isArray(body.messages)) return null;
  const cleaned = body.messages
    .slice(-20)
    .map(m => ({
      role: m.role === 'assistant' ? 'assistant' : 'user',
      content: String(m.content || '').slice(0, 2000),
    }))
    .filter(m => m.content.trim());
  return cleaned.length ? cleaned : null;
}

// POST /agent/chat — główna rozmowa z Edziem
router.post('/chat', async (req, res) => {
  if (!chatRateLimit(req, res)) return;
  const messages = validMessages(req.body || {});
  if (!messages) return res.status(400).json({ ok: false, error: 'brak wiadomości' });

  try {
    const result = await handleChat({ supabase, openai, messages });

    // audyt — jak w mail-inbound
    const { error: insErr } = await supabase.from('agent_drafts').insert({
      from_email: 'chat-widget@ceea.org.pl',
      subject: 'czat www',
      inbound_text: JSON.stringify(messages).slice(0, 4000),
      draft_reply: result.replyText || null,
      action: result.action === 'escalate' ? 'escalated' : 'chat',
      escalate_reason: result.escalateReason || null,
      meta: { toolLog: result.toolLog, channel: 'chat' },
    });
    if (insErr) console.error('agent_drafts insert (chat):', insErr.message);

    if (result.action === 'escalate') {
      // brak pola `reply` — widget wtedy przeprasza i podaje kontakt do ludzi
      return res.json({ ok: true, action: 'escalate', escalateReason: result.escalateReason });
    }
    res.json({ ok: true, action: 'reply', reply: result.replyText });
  } catch (e) {
    console.error('[agent] błąd /chat:', e.message);
    res.status(500).json({ ok: false, error: 'błąd serwera' });
  }
});

// POST /agent/escalate — zgłoszenie z czatu do człowieka (ticket + e-mail + dzwonek)
// Wymaga tabeli public.chat_tickets — patrz supabase/migrations/20261226_chat_tickets.sql
// (uruchom raz, ręcznie w Supabase SQL Editor).
const ESCALATION_EMAIL = process.env.CHAT_ESCALATION_EMAIL || 'nznojkiewicz@ump.edu.pl';

router.post('/escalate', async (req, res) => {
  if (!chatRateLimit(req, res)) return;
  const messages = validMessages(req.body || {});
  if (!messages) return res.status(400).json({ ok: false, error: 'brak wiadomości' });
  const contact = String(req.body.contact || '').trim().slice(0, 300);
  const reason = String(req.body.reason || '').trim().slice(0, 500) || null;

  // ticket w bazie (nie jest krytyczny — e-mail i tak wyjdzie)
  try {
    const { error } = await supabase.from('chat_tickets').insert({
      contact: contact || null,
      transcript: messages,
      escalate_reason: reason,
      status: 'new',
      assigned_to: ESCALATION_EMAIL,
    });
    if (error) console.error('[agent] chat_tickets insert:', error.message);
  } catch (e) {
    console.error('[agent] chat_tickets:', e.message);
  }

  const transcriptText = messages
    .map(m => `${m.role === 'user' ? 'Klient' : 'Edzio'}: ${m.content}`)
    .join('\n');

  try {
    await mailer.sendMail({
      to: ESCALATION_EMAIL,
      subject: `[Czat CEEA — do przejęcia] ${messages.length ? messages[messages.length - 1].content.slice(0, 80) : 'nowe zgłoszenie'}`,
      text: [
        'Klient czatu AI na ceea.org.pl nie dostał odpowiedzi i prosi o kontakt.',
        contact ? `Kontakt klienta: ${contact}` : 'Kontakt klienta: brak (klient nie zostawił danych).',
        '',
        '--- Transkrypcja rozmowy ---',
        transcriptText.slice(0, 6000),
      ].join('\n'),
    });
  } catch (e) {
    console.error('[agent] e-mail eskalacji z czatu nie wyszedł:', e.message);
    return res.status(500).json({ ok: false, error: 'nie udało się wysłać zgłoszenia' });
  }

  // dzwonek w panelu admina (moduł /zgloszenia)
  const lastUserMsg = [...messages].reverse().find(m => m.role === 'user');
  await notify({
    type: 'chat',
    title: `Zgłoszenie z czatu: ${(lastUserMsg ? lastUserMsg.content : 'nowe zgłoszenie').slice(0, 60)}`,
    body: contact ? `Kontakt: ${contact}` : 'Bez kontaktu od użytkownika.',
    link: '/zgloszenia',
  });

  res.json({ ok: true });
});

module.exports = router;
