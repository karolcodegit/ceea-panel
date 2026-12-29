// ============================================================
// CEEA Chat Widget — „Edzio", asystent strony ceea.org.pl
// ============================================================
// Osadzenie na stronie (Gatsby / HTML):
//   <script>
//     window.CEEA_CHAT_CONFIG = {
//       apiUrl: 'https://panel.ceea.org.pl/ceea-poznan-admin/agent',
//       // position: 'bottom-left', // gdy w prawym dolnym rogu stoi widget feedbacku
//     };
//   </script>
//   <script src="https://panel.ceea.org.pl/js/ceea-chat.js" defer></script>
//
// API: POST {apiUrl}/chat      → { ok, action: 'reply'|'escalate', reply?, escalateReason? }
//      POST {apiUrl}/escalate  → ticket + e-mail do opiekuna (gdy AI nie odpowie)
//
// Eskalacja (profesjonalny flow): widget PRZEPRASZA, pokazuje kontakt do
// opiekunki (tel. + e-mail) i pozwala zostawić własny kontakt — zgłoszenie
// trafia do tabeli chat_tickets, na maila opiekunki i do dzwonka w panelu
// (/ceea-poznan-admin/zgloszenia).
// ============================================================

(function () {
  'use strict';

  var DEFAULT_CONFIG = {
    apiUrl: '',
    position: 'bottom-right',
    primaryColor: '#dc2626',
    assistantName: 'Edzio',
    greeting: 'Cześć! Jestem Edzio, asystent CEEA. W czym mogę pomóc? Chętnie odpowiem na pytania o kursy, książki, płatności i panel.',
    contact: {
      name: 'Natalia Znojkiewicz',
      role: 'administracja CEEA',
      phone: '695 245 436',
      email: 'nznojkiewicz@ump.edu.pl',
    },
  };

  var config = Object.assign({}, DEFAULT_CONFIG, window.CEEA_CHAT_CONFIG || {});
  config.contact = Object.assign({}, DEFAULT_CONTACT(), (window.CEEA_CHAT_CONFIG || {}).contact || {});
  function DEFAULT_CONTACT() { return DEFAULT_CONFIG.contact; }

  if (!config.apiUrl) {
    console.warn('[CEEA Chat] Brak CEEA_CHAT_CONFIG.apiUrl — widget wyłączony.');
    return;
  }
  config.apiUrl = String(config.apiUrl).replace(/\/$/, '');

  var STORAGE_KEY = 'ceea-chat-history-v1';
  var history = loadHistory();
  var escalated = false;

  function loadHistory() {
    try {
      var raw = sessionStorage.getItem(STORAGE_KEY);
      var arr = raw ? JSON.parse(raw) : [];
      return Array.isArray(arr) ? arr.filter(function (m) {
        return m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string';
      }).slice(-20) : [];
    } catch (e) { return []; }
  }
  function saveHistory() {
    try { sessionStorage.setItem(STORAGE_KEY, JSON.stringify(history.slice(-20))); } catch (e) {}
  }

  // ── Pomocnicze ──
  function escapeHtml(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }
  function linkify(escaped) {
    return escaped.replace(/(https?:\/\/[^\s&lt;&quot;]+)/g, '<a href="$1" target="_blank" rel="noopener noreferrer">$1</a>');
  }
  function renderText(s) {
    return linkify(escapeHtml(s)).replace(/\n/g, '<br>');
  }

  // ── EDZIO:START — samodzielna postać asystenta (SVG + animacje, bez zależności) ──
  // Aby użyć w innym projekcie: skopiuj blok START–END i wstaw element.innerHTML = edzioBot().
  // Kolory są tylko w EDZIO_COLORS; pojedyncze można nadpisać: edzioBot({ shell: '#7c3aed' }).
  // Rozmiar ustawia CSS (.edzio{width:…}); klasa „wave” lub „typing” na rodzicu włącza gest.
  // Blok jest identyczny w ceea-chat.js sklepu i panelu — zmieniaj oba naraz.
  var EDZIO_COLORS = {
    shellLight: '#ff8a70', shell: '#ef3340', shellDark: '#a30f2d',
    face: '#ffffff', faceShade: '#bcd7ff',
    eyeLight: '#5b6cff', eye: '#1e1b6b',
    cheek: '#ff7d9c',
    jointLight: '#5eead4', joint: '#0d9488',
    bodyLight: '#60a5fa', body: '#3730a3',
    lampLight: '#fff3b0', lamp: '#fbab18',
    shadow: '#0f172a'
  };
  var edzioCount = 0;
  function edzioBot(overrides) {
    var c = Object.assign({}, EDZIO_COLORS, overrides);
    var id = 'edzio' + (++edzioCount) + '-';
    function fill(name) { return 'url(#' + id + name + ')'; }
    function linear(name, from, to) {
      return '<linearGradient id="' + id + name + '" x1="0" y1="0" x2=".35" y2="1"><stop stop-color="' + from + '"/><stop offset="1" stop-color="' + to + '"/></linearGradient>';
    }
    function radial(name, from, to, start) {
      return '<radialGradient id="' + id + name + '" cx=".36" cy=".28" r=".85"><stop offset="' + (start || 0) + '" stop-color="' + from + '"/><stop offset="1" stop-color="' + to + '"/></radialGradient>';
    }
    function eye(x) {
      return '<circle cx="' + x + '" cy="30.5" r="4.7" fill="' + fill('eye') + '"/><circle cx="' + (x - 1.5) + '" cy="28.8" r="1.5" fill="#fff"/>';
    }
    return '<svg class="edzio" viewBox="0 0 64 64" aria-hidden="true">' +
      '<style>' +
      '.edzio{overflow:visible}' +
      '.edzio-figure{animation:edzioFloat 3s ease-in-out infinite}' +
      '.edzio-eyes,.edzio-arm{transform-box:fill-box}' +
      '.edzio-eyes{transform-origin:center;animation:edzioBlink 4.5s infinite}' +
      '.edzio-glow{animation:edzioGlow 2.2s ease-in-out infinite}' +
      '.edzio-arm{transform-origin:0 15%}' +
      '.wave>.edzio .edzio-arm{animation:edzioWave .7s ease-in-out 3}' +
      '.typing>.edzio .edzio-eyes{animation:edzioLook .55s ease-in-out infinite}' +
      '@keyframes edzioFloat{50%{transform:translateY(-1.8px)}}' +
      '@keyframes edzioBlink{0%,90%,96%,100%{transform:scaleY(1)}93%{transform:scaleY(.08)}}' +
      '@keyframes edzioGlow{50%{opacity:.1}}' +
      '@keyframes edzioWave{25%{transform:rotate(-55deg)}75%{transform:rotate(12deg)}}' +
      '@keyframes edzioLook{50%{transform:translateY(-2.2px)}}' +
      '@media (prefers-reduced-motion:reduce){.edzio .edzio-figure,.edzio .edzio-eyes,.edzio .edzio-glow,.edzio .edzio-arm{animation:none!important}}' +
      '</style>' +
      '<defs>' +
      linear('shell', c.shellLight, c.shell) + radial('face', c.face, c.faceShade, .45) + radial('eye', c.eyeLight, c.eye) +
      linear('joint', c.jointLight, c.joint) + linear('body', c.bodyLight, c.body) + radial('lamp', c.lampLight, c.lamp) +
      '</defs>' +
      '<ellipse cx="32" cy="61.5" rx="15" ry="2" fill="' + c.shadow + '" opacity=".22"/>' +
      '<g class="edzio-figure">' +
      '<rect x="19" y="47" width="26" height="12.5" rx="6" fill="' + fill('body') + '"/>' +
      '<g class="edzio-arm"><path d="M55 34q6.5 2.5 5.5 10" stroke="' + c.joint + '" stroke-width="3.6" fill="none" stroke-linecap="round"/><circle cx="60.3" cy="45" r="3.2" fill="' + fill('lamp') + '"/></g>' +
      '<rect x="4" y="25" width="8" height="13" rx="4" fill="' + fill('joint') + '"/><rect x="52" y="25" width="8" height="13" rx="4" fill="' + fill('joint') + '"/>' +
      '<path d="M32 8v8" stroke="' + c.joint + '" stroke-width="3" stroke-linecap="round"/>' +
      '<circle class="edzio-glow" cx="32" cy="6.5" r="6.5" fill="' + c.lamp + '" opacity=".4"/><circle cx="32" cy="6.5" r="4.2" fill="' + fill('lamp') + '"/>' +
      '<rect x="8" y="15.5" width="48" height="35.5" rx="14" fill="' + c.shellDark + '"/>' +
      '<rect x="8" y="13.5" width="48" height="35" rx="14" fill="' + fill('shell') + '"/>' +
      '<path d="M14 21q3-4.8 9-4.800h15" stroke="#fff" stroke-width="1.8" fill="none" stroke-linecap="round" opacity=".65"/>' +
      '<rect x="12.5" y="19" width="39" height="25.5" rx="10" fill="' + c.shellDark + '" opacity=".55"/>' +
      '<rect x="12.5" y="20" width="39" height="25" rx="10" fill="' + fill('face') + '"/>' +
      '<ellipse cx="18" cy="37" rx="3" ry="2" fill="' + c.cheek + '" opacity=".6"/><ellipse cx="46" cy="37" rx="3" ry="2" fill="' + c.cheek + '" opacity=".6"/>' +
      '<g class="edzio-eyes">' + eye(24) + eye(40) + '</g>' +
      '<path d="M26.5 38.500q5.5 4.5 11 0" stroke="' + c.eye + '" stroke-width="2.5" fill="none" stroke-linecap="round"/>' +
      '</g></svg>';
  }
  // ── EDZIO:END ──

  // ── EDZIO-INTRO:START — wejście Edzia i dymek z powitaniem (identyczne w sklepie i panelu) ──
  // Użycie: dodaj EDZIO_INTRO_CSS do stylów i wywołaj edzioIntro(przycisk, dymek);
  // zwraca funkcję, która anuluje dymek. Położenie obu elementów ustala CSS widgetu.
  var EDZIO_INTRO = {
    waitMs: 5000, slideMs: 900, bubbleDelayMs: 1000, letterMs: 45, hideAfterMs: 5000,
    greeting: ['Cześć!', ' Jestem Edzio.']
  };
  var EDZIO_INTRO_CSS =
    '.edzio-wait{visibility:hidden}' +
    '.edzio-arrive{animation:edzioArrive ' + EDZIO_INTRO.slideMs + 'ms cubic-bezier(.22,1.15,.36,1) backwards}' +
    '@keyframes edzioArrive{from{transform:translateX(calc((100% + 40px)*var(--edzio-side,1)))}}' +
    '.edzio-bubble{opacity:0;visibility:hidden;scale:.8;translate:0 6px;transition:opacity .3s,scale .35s cubic-bezier(.34,1.5,.64,1),translate .35s,visibility 0s .35s}' +
    '.edzio-bubble.show{opacity:1;visibility:visible;scale:1;translate:0 0;transition-delay:0s}' +
    '.edzio-bubble .rest{visibility:hidden}' +
    '@media (prefers-reduced-motion:reduce){.edzio-arrive{animation:none}.edzio-bubble{transition:none}}';
  function edzioIntro(launcher, bubble) {
    var still = window.matchMedia('(prefers-reduced-motion:reduce)').matches;
    var cancelled = false;
    var timer = null;
    // nienapisana część tekstu jest niewidoczna, ale zajmuje miejsce — dymek nie zmienia rozmiaru
    var parts = EDZIO_INTRO.greeting.map(function (text, i) {
      var box = document.createElement(i ? 'span' : 'b');
      var typed = document.createElement('span');
      var rest = document.createElement('span');
      rest.className = 'rest';
      box.appendChild(typed);
      box.appendChild(rest);
      bubble.appendChild(box);
      return { text: text, typed: typed, rest: rest };
    });
    var total = EDZIO_INTRO.greeting.join('').length;

    function write(count) {
      parts.forEach(function (part) {
        var n = Math.max(0, Math.min(count, part.text.length));
        part.typed.textContent = part.text.slice(0, n);
        part.rest.textContent = part.text.slice(n);
        count -= part.text.length;
      });
    }
    function hide() { bubble.classList.remove('show'); }
    function type(count) {
      write(count);
      if (count < total) timer = setTimeout(type, EDZIO_INTRO.letterMs, count + 1);
      else timer = setTimeout(hide, EDZIO_INTRO.hideAfterMs);
    }
    function showBubble() {
      bubble.classList.add('show');
      type(still ? total : 0);
    }
    function arrived() {
      launcher.classList.remove('edzio-arrive');
      if (!cancelled) timer = setTimeout(showBubble, EDZIO_INTRO.bubbleDelayMs);
    }
    function arrive() {
      launcher.classList.remove('edzio-wait');
      launcher.classList.add('edzio-arrive');
      setTimeout(arrived, still ? 0 : EDZIO_INTRO.slideMs);
    }
    function start() { setTimeout(arrive, EDZIO_INTRO.waitMs); }

    write(0);
    launcher.classList.add('edzio-wait');
    if (document.readyState === 'complete') start();
    else window.addEventListener('load', start);

    return function () {
      cancelled = true;
      clearTimeout(timer);
      hide();
    };
  }
  // ── EDZIO-INTRO:END ──

  // ── Shadow DOM ──
  var host = document.createElement('div');
  document.body.appendChild(host);
  var root = host.attachShadow({ mode: 'open' });

  var primary = config.primaryColor;
  var isLeft = config.position === 'bottom-left';

  var styles = document.createElement('style');
  styles.textContent = `
    :host {
      --ch-primary: ${primary};
      --ch-bg: #ffffff;
      --ch-surface: #f8fafc;
      --ch-text: #0f172a;
      --ch-text-secondary: #64748b;
      --ch-border: #e2e8f0;
      --ch-user-bubble: ${primary};
      --ch-ai-bubble: #f1f5f9;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
    }
    * { box-sizing: border-box; }
    .ch-trigger { --edzio-side: ${isLeft ? -1 : 1}; }
    ${EDZIO_INTRO_CSS}
    button, input { font-family: inherit; }

    .ch-trigger {
      position: fixed; ${isLeft ? 'left: 16px;' : 'right: 16px;'} bottom: 16px; z-index: 99998;
      display: flex; align-items: center; gap: 8px;
      padding: 10px 16px; border: none; border-radius: 50px; cursor: pointer;
      background: linear-gradient(135deg, var(--ch-primary), #991b1b);
      color: #fff; font-size: 13px; font-weight: 700; line-height: 1.2; letter-spacing: -0.01em;
      box-shadow: 0 4px 16px rgba(220,38,38,.35);
      transition: transform .2s cubic-bezier(.34,1.56,.64,1), box-shadow .2s;
    }
    .ch-trigger:hover { transform: translateY(-2px) scale(1.03); box-shadow: 0 6px 24px rgba(220,38,38,.45); }
    .ch-trigger:active { transform: scale(.96); }
    .ch-trigger-icon {
      width: 36px; height: 36px; border-radius: 50%; flex-shrink: 0;
      background: radial-gradient(circle at 35% 25%,#fff 30%,#cfe3ff); display: flex; align-items: center; justify-content: center;
    }
    .ch-trigger-icon .edzio { width: 30px; height: 30px; }
    .ch-trigger-sub { display: block; font-size: 10px; font-weight: 500; opacity: .85; }
    .ch-bubble {
      position: absolute; left: 0; bottom: calc(100% + 9px); transform-origin: 34px 100%;
      padding: 5px 9px; border: 1px solid var(--ch-border); border-radius: 10px;
      background: var(--ch-bg); color: var(--ch-text); font-size: 12px; font-weight: 400; line-height: 1.3;
      letter-spacing: normal; text-align: left; white-space: nowrap; box-shadow: 0 4px 14px rgba(0,0,0,.18);
    }
    .ch-bubble b { display: block; color: var(--ch-primary); }
    .ch-bubble::after {
      content: ''; position: absolute; left: 30px; bottom: -5px; width: 8px; height: 8px;
      background: var(--ch-bg); border: solid var(--ch-border); border-width: 0 1px 1px 0; transform: rotate(45deg);
    }
    @media (min-width: 640px) {
      .ch-trigger { ${isLeft ? 'left: 24px;' : 'right: 24px;'} bottom: 24px; padding: 12px 20px; font-size: 14px; }
    }

    .ch-panel {
      position: fixed; ${isLeft ? 'left: 16px;' : 'right: 16px;'} bottom: 16px; z-index: 99999;
      width: calc(100vw - 32px); max-width: 380px; height: min(560px, calc(100dvh - 100px));
      display: none; flex-direction: column; overflow: hidden;
      background: var(--ch-bg); border: 1px solid var(--ch-border); border-radius: 20px;
      box-shadow: 0 20px 60px -15px rgba(0,0,0,.35);
    }
    .ch-panel.open { display: flex; animation: ch-in .25s cubic-bezier(.34,1.4,.64,1); }
    @keyframes ch-in { from { opacity: 0; transform: translateY(16px) scale(.97); } to { opacity: 1; transform: none; } }
    @media (min-width: 640px) { .ch-panel { ${isLeft ? 'left: 24px;' : 'right: 24px;'} bottom: 96px; } }
    @media (max-width: 480px) {
      .ch-panel { ${isLeft ? 'left: 8px;' : 'right: 8px;'} bottom: 8px; width: calc(100vw - 16px); height: calc(100dvh - 16px); }
    }

    .ch-header {
      display: flex; align-items: center; gap: 10px; padding: 14px 16px;
      background: linear-gradient(135deg, var(--ch-primary), #991b1b); color: #fff;
    }
    .ch-avatar {
      width: 36px; height: 36px; border-radius: 50%; flex-shrink: 0;
      background: radial-gradient(circle at 35% 25%,#fff 30%,#cfe3ff); display: flex; align-items: center; justify-content: center;
    }
    .ch-avatar .edzio { width: 30px; height: 30px; }
    .ch-header-name { font-weight: 700; font-size: 15px; }
    .ch-header-status { font-size: 11px; opacity: .85; display: flex; align-items: center; gap: 5px; }
    .ch-header-status::before { content: ''; width: 7px; height: 7px; border-radius: 50%; background: #4ade80; }
    .ch-close {
      margin-left: auto; background: none; border: none; color: #fff; font-size: 22px;
      cursor: pointer; opacity: .8; line-height: 1; padding: 4px;
    }
    .ch-close:hover { opacity: 1; }

    .ch-messages { flex: 1; overflow-y: auto; padding: 16px; background: var(--ch-surface); }
    .ch-msg { margin-bottom: 12px; display: flex; }
    .ch-msg-bubble {
      max-width: 85%; padding: 10px 14px; border-radius: 16px; font-size: 13.5px;
      line-height: 1.55; word-wrap: break-word; white-space: normal;
    }
    .ch-msg.ai .ch-msg-bubble { background: var(--ch-ai-bubble); color: var(--ch-text); border-bottom-left-radius: 4px; }
    .ch-msg.user { justify-content: flex-end; }
    .ch-msg.user .ch-msg-bubble { background: var(--ch-user-bubble); color: #fff; border-bottom-right-radius: 4px; }
    .ch-msg a { color: inherit; text-decoration: underline; }
    .ch-time { display: block; font-size: 10px; opacity: .6; margin-top: 4px; }

    .ch-typing .ch-msg-bubble { display: inline-flex; gap: 4px; align-items: center; }
    .ch-dot { width: 6px; height: 6px; border-radius: 50%; background: #94a3b8; animation: ch-bounce 1.2s infinite; }
    .ch-dot:nth-child(2) { animation-delay: .15s; }
    .ch-dot:nth-child(3) { animation-delay: .3s; }
    @keyframes ch-bounce { 0%, 60%, 100% { transform: translateY(0); } 30% { transform: translateY(-4px); } }

    /* Karta kontaktowa przy eskalacji */
    .ch-escalate {
      background: #fff7ed; border: 1px solid #fed7aa; border-radius: 14px;
      padding: 12px 14px; font-size: 13px; color: #7c2d12;
    }
    .ch-escalate-title { font-weight: 700; margin-bottom: 6px; }
    .ch-escalate-contact { display: flex; flex-wrap: wrap; gap: 8px; margin: 10px 0; }
    .ch-escalate-contact a {
      display: inline-flex; align-items: center; gap: 6px; padding: 8px 12px;
      border-radius: 10px; font-weight: 600; font-size: 13px; text-decoration: none;
      transition: transform .15s;
    }
    .ch-escalate-contact a:hover { transform: translateY(-1px); }
    .ch-call { background: #dc2626; color: #fff; }
    .ch-mail { background: #fff; color: #c2410c; border: 1px solid #fdba74; }
    .ch-ticket-form { display: flex; gap: 6px; margin-top: 4px; }
    .ch-ticket-form input {
      flex: 1; min-width: 0; padding: 9px 12px; border: 1px solid var(--ch-border);
      border-radius: 10px; font-size: 13px; outline: none; background: #fff; color: var(--ch-text);
    }
    .ch-ticket-form input:focus { border-color: var(--ch-primary); }
    .ch-ticket-form button {
      padding: 9px 14px; border: none; border-radius: 10px; cursor: pointer;
      background: var(--ch-primary); color: #fff; font-weight: 600; font-size: 13px;
    }
    .ch-ticket-form button:disabled { opacity: .6; cursor: default; }
    .ch-ticket-ok { margin-top: 8px; font-weight: 600; color: #166534; }
    .ch-ticket-err { margin-top: 8px; font-weight: 600; color: #b91c1c; }

    .ch-input-area { display: flex; gap: 8px; padding: 12px; border-top: 1px solid var(--ch-border); background: #fff; }
    .ch-input {
      flex: 1; min-width: 0; padding: 11px 14px; border: 1px solid var(--ch-border);
      border-radius: 24px; font-size: 14px; outline: none; background: var(--ch-surface); color: var(--ch-text);
    }
    .ch-input:focus { border-color: var(--ch-primary); background: #fff; }
    .ch-send {
      width: 44px; height: 44px; border: none; border-radius: 50%; cursor: pointer; flex-shrink: 0;
      background: var(--ch-primary); color: #fff; font-size: 18px;
      display: flex; align-items: center; justify-content: center;
      transition: transform .15s, opacity .15s;
    }
    .ch-send:hover { transform: scale(1.06); }
    .ch-send:disabled { opacity: .5; cursor: default; transform: none; }
  `;
  root.appendChild(styles);

  // ── Markup ──
  root.innerHTML += `
    <button class="ch-trigger" type="button" aria-label="Otwórz czat">
      <span class="ch-trigger-icon">${edzioBot()}</span>
      <span><span>Zadaj pytanie</span><span class="ch-trigger-sub">asystent CEEA</span></span>
      <span class="ch-bubble edzio-bubble"></span>
    </button>

    <div class="ch-panel" role="dialog" aria-label="Czat z asystentem CEEA">
      <div class="ch-header">
        <div class="ch-avatar">${edzioBot()}</div>
        <div>
          <div class="ch-header-name">${escapeHtml(config.assistantName)}</div>
          <div class="ch-header-status">asystent CEEA — online</div>
        </div>
        <button class="ch-close" type="button" aria-label="Zamknij czat">×</button>
      </div>
      <div class="ch-messages"></div>
      <div class="ch-input-area">
        <input class="ch-input" type="text" maxlength="1000" placeholder="Napisz pytanie…" autocomplete="off">
        <button class="ch-send" type="button" aria-label="Wyślij">➤</button>
      </div>
    </div>
  `;

  var trigger = root.querySelector('.ch-trigger');
  var panel = root.querySelector('.ch-panel');
  var messagesEl = root.querySelector('.ch-messages');
  var input = root.querySelector('.ch-input');
  var sendBtn = root.querySelector('.ch-send');
  var panelOpen = false;

  var cancelBubble = edzioIntro(trigger, root.querySelector('.ch-bubble'));
  trigger.addEventListener('click', function () { cancelBubble(); setPanel(!panelOpen); });
  root.querySelector('.ch-close').addEventListener('click', function () { setPanel(false); });

  function setPanel(open) {
    panelOpen = open;
    panel.classList.toggle('open', open);
    trigger.style.display = open ? 'none' : 'flex';
    if (open) {
      if (!messagesEl.childElementCount) {
        addMsg('assistant', config.greeting);
        history.forEach(function (m) { addMsg(m.role, m.content); });
      }
      input.focus();
    }
  }

  function timeNow() {
    return new Date().toLocaleTimeString('pl-PL', { hour: '2-digit', minute: '2-digit' });
  }

  function addMsg(role, content, opts) {
    opts = opts || {};
    var wrap = document.createElement('div');
    wrap.className = 'ch-msg ' + (role === 'user' ? 'user' : 'ai');
    var bubble = document.createElement('div');
    bubble.className = 'ch-msg-bubble';
    if (opts.html) bubble.innerHTML = content;
    else bubble.innerHTML = renderText(content) + '<span class="ch-time">' + timeNow() + '</span>';
    wrap.appendChild(bubble);
    messagesEl.appendChild(wrap);
    messagesEl.scrollTop = messagesEl.scrollHeight;
    return bubble;
  }

  function showTyping() {
    var wrap = document.createElement('div');
    wrap.className = 'ch-msg ai ch-typing';
    wrap.innerHTML = '<div class="ch-msg-bubble"><span class="ch-dot"></span><span class="ch-dot"></span><span class="ch-dot"></span></div>';
    messagesEl.appendChild(wrap);
    messagesEl.scrollTop = messagesEl.scrollHeight;
    return wrap;
  }

  // ── Eskalacja: przeprosiny + kontakt do opiekunki + formularz zgłoszenia ──
  function showEscalation(reason) {
    escalated = true;
    input.disabled = true;
    sendBtn.disabled = true;
    input.placeholder = 'Rozmowa przekazana do obsługi';

    var c = config.contact;
    var bubble = addMsg('assistant', '', { html: true });
    bubble.innerHTML = `
      <div class="ch-escalate">
        <div class="ch-escalate-title">Przepraszam, nie potrafię odpowiedzieć na to pytanie.</div>
        <div>Najlepiej skontaktuj się z <strong>${escapeHtml(c.name)}</strong> (${escapeHtml(c.role)}) — pomoże Ci w tej sprawie:</div>
        <div class="ch-escalate-contact">
          <a class="ch-call" href="tel:${escapeHtml(String(c.phone).replace(/\s/g, ''))}">📞 ${escapeHtml(c.phone)}</a>
          <a class="ch-mail" href="mailto:${escapeHtml(c.email)}">✉️ Napisz e-mail</a>
        </div>
        <div style="font-size:12px;opacity:.85">Możesz też zostawić swój e-mail lub telefon — ${escapeHtml(c.name)} odezwie się do Ciebie:</div>
        <form class="ch-ticket-form">
          <input type="text" name="contact" maxlength="200" placeholder="Twój e-mail lub telefon">
          <button type="submit">Wyślij</button>
        </form>
      </div>
    `;

    var form = bubble.querySelector('.ch-ticket-form');
    form.addEventListener('submit', function (ev) {
      ev.preventDefault();
      var contact = form.contact.value.trim();
      var btn = form.querySelector('button');
      btn.disabled = true; btn.textContent = 'Wysyłam…';

      fetch(config.apiUrl + '/escalate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ messages: history, contact: contact, reason: reason || 'brak odpowiedzi AI' }),
      })
        .then(function (r) { return r.json().then(function (d) { return { ok: r.ok, data: d }; }); })
        .then(function (res) {
          if (res.ok && res.data && res.data.ok) {
            form.innerHTML = '<div class="ch-ticket-ok">✅ Dziękujemy! ' + escapeHtml(c.name) +
              ' otrzymała Twoje zgłoszenie i odezwie się, jak tylko będzie to możliwe.</div>';
          } else {
            throw new Error((res.data && res.data.error) || 'HTTP ' + (res.status || ''));
          }
        })
        .catch(function () {
          btn.disabled = false; btn.textContent = 'Wyślij';
          var errEl = bubble.querySelector('.ch-ticket-err');
          if (!errEl) {
            errEl = document.createElement('div');
            errEl.className = 'ch-ticket-err';
            bubble.querySelector('.ch-escalate').appendChild(errEl);
          }
          errEl.textContent = '❌ Nie udało się wysłać. Zadzwoń lub napisz bezpośrednio do ' + c.name + '.';
        });
    });
  }

  // ── Wysyłka wiadomości ──
  function send() {
    if (escalated) return;
    var text = input.value.trim();
    if (!text) return;
    input.value = '';
    addMsg('user', text);
    history.push({ role: 'user', content: text });
    saveHistory();

    var typing = showTyping();
    sendBtn.disabled = true;

    fetch(config.apiUrl + '/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ messages: history }),
    })
      .then(function (r) { return r.json().then(function (d) { return { status: r.status, data: d }; }); })
      .then(function (res) {
        typing.remove();
        sendBtn.disabled = false;
        var d = res.data || {};

        if (res.status === 429) {
          showEscalation('limit zapytań');
          return;
        }
        if (d.ok && d.action === 'reply' && d.reply) {
          addMsg('assistant', d.reply);
          history.push({ role: 'assistant', content: d.reply });
          saveHistory();
        } else if (d.ok && d.action === 'escalate') {
          showEscalation(d.escalateReason);
        } else {
          // błąd serwera / niedostępność AI — ten sam profesjonalny fallback
          showEscalation('błąd techniczny');
        }
      })
      .catch(function () {
        typing.remove();
        sendBtn.disabled = false;
        showEscalation('błąd połączenia');
      });
  }

  sendBtn.addEventListener('click', send);
  input.addEventListener('keydown', function (e) {
    if (e.key === 'Enter') { e.preventDefault(); send(); }
  });
})();
