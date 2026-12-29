// services/agent/statusFlow.js — rozmowa o statusie: e-mail → kod → odpowiedź z bazy → przelew
// Działa bez modelu AI; model tylko rozpoznaje, że ktoś pyta o status (narzędzie sprawdz_status).

const crypto = require("crypto");
const { lookupStatus } = require("./statusLookup");
const confirmations = require("./transferConfirmations");

const EMAIL_IN_TEXT_RE = /[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+/gi;
const CODE_RE = /^\D*(\d{3})[\s-]?(\d{3})\D*$/;
const RESEND_RE = /ponownie|jeszcze raz|nowy kod|nie (przysz|dosta|dotar|mam kod|widz)/i;

const CONFIRM_CHOICE = "Wyślę potwierdzenie przelewu";
const URGE_CHOICE = "Proszę o przyspieszenie wysyłki";
const CONFIRM_RE = /(wy[sś][lł]|prze[sś][lł]|wklej|doda|za[lł][aą]cz).{0,25}potwierdzen|^potwierdzenie( przelewu)?[.!]?$/i;
const SENT_BY_MAIL_RE =
  /(wys[lł]a[lł][ea]m|wy[sś]l[eę]|wys[lł]ane|przes[lł]a[lł][ea]m|prze[sś]l[eę]).{0,60}(mail|sekretariat)|(mail|sekretariat).{0,60}(wys[lł]a[lł][ea]m|wy[sś]l[eę]|wys[lł]ane|przes[lł]a[lł][ea]m|prze[sś]l[eę])/i;
const URGE_RE = /przy[sś]piesz|pospiesz|ponagl|(szybciej|pilnie).{0,20}(wys[lł]|paczk)|(wys[lł]|paczk).{0,30}(szybciej|pilnie)/i;
const PAID_STATEMENT_RE =
  /(zrobi|wykona|wys[lł]a|pos[lł]a|zleci|nada)[lł]\S*.{0,20}(przel|wp[lł]at)|(zap[lł]aci|op[lł]aci|wp[lł]aci|przela)[lł]|przelew.{0,10}(zrobiony|wys[lł]any|wykonany|zlecony|poszed)/i;
const NOT_PAID_YET_RE = /nie (zrobi|wykona|wys[lł]a|zleci|zap[lł]aci|op[lł]aci|wp[lł]aci|przela)/i;
const ASKS_RE = /\?|(^|\s)(czy|gdzie|kiedy|jaki)(\s|$)|sprawd|status/i;
const NEEDS_HUMAN_RE =
  /zwrot|zwr[óo]c|reklamac|cz[łl]owiek|konsultant|pracownik|rezygn|anulow|dwa razy|podw[óo]jn|wsp[óo][łl]prac|zmian|zmieni|adres|paczkomat|faktur|uszkodz|brakuj|zgin/i;
const STATUS_TOPIC_RE = /paczk|przesy[łl]k|wysy[łl]k|zam[óo]wieni|przelew|p[łl]atno|op[łl]acon|zapisan|(m[óo]j|moje|moja).{0,20}(kurs|zapis|miejsc)/i;
const NOT_ARRIVED_RE = /nie (dotar|przysz|dosz|dosta)/i;

const TOPICS = new Set(["paczka", "kurs", "oba"]);
const HIDDEN_TEXT = "[potwierdzenie przelewu]";
const HIDDEN_PREFIX_CHARS = 1000; // historia czatu ucina wiadomości do tylu znaków (routes/agent.js)

function findEmails(text) {
  return [...new Set((String(text).match(EMAIL_IN_TEXT_RE) || []).map((e) => e.toLowerCase().replace(/^['`]+/, "")))];
}

/** Adresy, kody i numery rachunków nie są potrzebne ani modelowi AI, ani w logach czatu. */
function redactMessage({ role, content }) {
  const text = confirmations.maskAccounts(content).replace(EMAIL_IN_TEXT_RE, "[adres e-mail]");
  return { role, content: role === "user" && CODE_RE.test(text) ? text.replace(/\d{3}[\s-]?\d{3}/, "[kod]") : text };
}

const fingerprint = (text) => crypto.createHash("sha256").update(String(text).trim().slice(0, HIDDEN_PREFIX_CHARS).trim()).digest("base64");

function hideText(session, text) {
  session.hidden.add(fingerprint(text));
}

/** Wklejone potwierdzenie zostaje tylko w tabeli potwierdzeń. */
function hideConfirmation(session, { role, content }) {
  const hidden = role === "user" && session.hidden.has(fingerprint(content));
  return { role, content: hidden ? HIDDEN_TEXT : confirmations.maskAccounts(content) };
}

const capitalize = (text) => text[0].toUpperCase() + text.slice(1);

function createStatusFlow({ supabase, verification, supportEmail, extractSingleEmail, notify = async () => {} }) {
  const reply = (text, extra = {}) => ({ action: "reply", replyText: text, ...extra });

  const howToConfirm = () =>
    "Potwierdzenie przelewu możesz dodać tutaj, w czacie (wklejona treść albo plik PDF, JPG lub PNG), " +
    `lub wysłać mailem na ${supportEmail()}. Wysłanie potwierdzenia przyspiesza całą procedurę.`;

  function askForEmail(session, lead = "Chętnie to sprawdzę.") {
    session.awaitingEmail = true;
    const where = session.topic === "kurs" ? "przy zapisie na kurs" : session.topic === "paczka" ? "przy zamówieniu" : "przy zamówieniu lub zapisie na kurs";
    return reply(
      `${lead} Podaj proszę adres e-mail użyty ${where}. ` +
        "Wyślę na niego jednorazowy kod, żeby mieć pewność, że dane trafią do właściwej osoby."
    );
  }

  async function sendCodeTo(session, email, ip) {
    const result = await verification.requestCode(session, email, ip);
    if (result === "sent") {
      return reply(
        `Wysłałem 6-cyfrowy kod na adres ${email}. Wpisz go tutaj, a od razu sprawdzę status. ` +
          "Kod jest ważny 10 minut. Jeśli go nie widzisz, zajrzyj do folderu Spam."
      );
    }
    const panel = "Status sprawdzisz też po zalogowaniu na ceea.org.pl → Panel.";
    if (result === "limited") {
      return reply(`Wysłano już zbyt wiele kodów. Spróbuj ponownie za godzinę. ${panel}`);
    }
    session.awaitingEmail = true;
    return reply(`Przepraszam, nie udało się wysłać kodu. Podaj adres jeszcze raz za chwilę. ${panel}`);
  }

  const lookup = (session) =>
    lookupStatus({ supabase, email: verification.verifiedEmail(session), topic: session.topic || "oba" });

  async function answer(session) {
    const result = await lookup(session);
    session.awaitingEmail = !result.found;
    const relevant = result.items.filter((item) => ["awaiting_transfer", "paid"].includes(item.status));
    const rows = await confirmations.listForOrders(supabase, relevant);
    const parts = [result.reply, ...relevant.map((item) => confirmations.describeProgress(item, rows)).filter(Boolean)];

    const targets = result.items.filter((item) => item.status === "awaiting_transfer");
    session.transfer = targets.length ? { targets, target: null, step: "choice", intent: null, text: null } : null;
    if (!targets.length) return reply(parts.join("\n\n"));
    const beingChecked = (item) =>
      (rows || []).some((row) => row.kind === "confirmation" && row.status === "pending" && row.order_kind === item.orderKind && row.order_id === String(item.id));
    if (targets.every(beingChecked)) {
      session.transfer.step = "done";
      return reply(parts.join("\n\n"));
    }

    const canShip = targets.some((item) => item.orderKind === "book");
    parts.push(
      canShip
        ? `Co chcesz zrobić?\n1. ${CONFIRM_CHOICE}.\n2. ${URGE_CHOICE}.\n\n${howToConfirm()}`
        : howToConfirm()
    );
    return reply(parts.join("\n\n"), { choices: canShip ? [CONFIRM_CHOICE, URGE_CHOICE] : [CONFIRM_CHOICE] });
  }

  // ── Przelew: wybór, potwierdzenie, prośba o wysyłkę ──

  function askForConfirmation(session, lead = "") {
    session.transfer.step = "confirmation";
    return reply(
      `${lead}Wklej tutaj treść potwierdzenia przelewu z banku (kwota, data i tytuł) albo dodaj plik PDF, JPG lub PNG. ` +
        `Możesz też wysłać je mailem na ${supportEmail()}. Wysłanie potwierdzenia przyspiesza całą procedurę.`,
      { upload: true }
    );
  }

  function askWhichOrder(session, targets, intent, text = null) {
    Object.assign(session.transfer, { step: "pick", intent, text });
    return reply("Którego zamówienia to dotyczy?", { choices: targets.map((item) => capitalize(item.label)) });
  }

  function pickTarget(targets, text) {
    const lower = text.toLowerCase();
    const named = targets.filter((item) => (item.orderNumber && lower.includes(item.orderNumber.toLowerCase())) || lower.includes(item.label.toLowerCase()));
    if (named.length === 1) return named[0];
    const byAmount = targets.filter((item) => confirmations.analyzeConfirmation(text, item).checks.amountMatches);
    return byAmount.length === 1 ? byAmount[0] : null;
  }

  async function submitConfirmation(session, target, { text = null, file = null }) {
    const fresh = await lookup(session);
    const order = fresh.items.find((item) => item.orderKind === target.orderKind && String(item.id) === String(target.id));
    if (order?.status !== "awaiting_transfer") return answer(session);

    const existing = await confirmations.listForOrders(supabase, [order]);
    const pending = (existing || []).filter((row) => row.kind === "confirmation" && row.status === "pending");
    session.transfer.step = "done";
    if (pending.length >= confirmations.MAX_PENDING_PER_ORDER) {
      return reply(`Mamy już Twoje potwierdzenia przelewu (${order.label}) i właśnie je sprawdzamy. Nie musisz wysyłać kolejnych.`);
    }

    const analysis = text ? confirmations.analyzeConfirmation(text, order).checks : { file: true };
    if (existing === null || !(await confirmations.save(supabase, { kind: "confirmation", order, text, file, analysis }))) {
      return reply(
        `Przepraszam, nie mogę teraz zapisać potwierdzenia. Wyślij je proszę na ${supportEmail()}, a w tytule podaj numer zamówienia.`
      );
    }
    await announce(order, `Potwierdzenie przelewu z czatu: ${order.label}`, "Sprawdź je i zaksięguj wpłatę albo odrzuć potwierdzenie.");
    return reply(
      `Dziękuję, otrzymaliśmy potwierdzenie przelewu (${order.label}) i teraz je sprawdzamy. ` +
        "Gdy wpłata zostanie zaksięgowana, status się zmieni. Możesz tu wrócić i zapytać o niego ponownie."
    );
  }

  async function noteShippingReminder(session, order) {
    const existing = await confirmations.listForOrders(supabase, [order]);
    const alreadyNoted = (existing || []).some((row) => row.kind === "shipping_reminder");
    const saved = alreadyNoted || (existing !== null && (await confirmations.save(supabase, { kind: "shipping_reminder", order })));
    session.transfer.step = "choice";
    const next =
      "Paczka może wyjść dopiero po zaksięgowaniu wpłaty. Najszybciej pomoże potwierdzenie przelewu: " +
      `wyślij je tutaj albo mailem na ${supportEmail()}, a przyspieszy to całą procedurę.`;
    if (!saved) return reply(`Przepraszam, nie mogę teraz zapisać tej prośby. ${next}`, { choices: [CONFIRM_CHOICE] });
    if (!alreadyNoted) await announce(order, `Prośba o wysyłkę z czatu: ${order.label}`, "Klient prosi o przyspieszenie. Wpłata nie jest jeszcze zaksięgowana.");
    return reply(`${alreadyNoted ? "Prośba o wysyłkę jest już zanotowana" : "Zanotowałem prośbę o wysyłkę"} (${order.label}). ${next}`, {
      choices: [CONFIRM_CHOICE],
    });
  }

  async function announce(order, title, body) {
    try {
      await notify({ type: "payment", title, body, link: `/platnosci/${order.orderKind === "book" ? "ksiazki" : "kursy"}/${order.id}` });
    } catch (error) {
      console.error("[agent/statusFlow] powiadomienie w panelu:", error.message);
    }
  }

  function startConfirmation(session, lead) {
    const t = session.transfer;
    if (t.targets.length > 1 && !t.target) return askWhichOrder(session, t.targets, "confirm");
    return askForConfirmation(session, lead);
  }

  async function startReminder(session) {
    const books = session.transfer.targets.filter((item) => item.orderKind === "book");
    if (!books.length) return askForConfirmation(session, "Ten zapis dotyczy kursu, więc nie ma tu wysyłki. ");
    if (books.length > 1) return askWhichOrder(session, books, "urge");
    return noteShippingReminder(session, books[0]);
  }

  /** null = wiadomość nie dotyczy przelewu, obsłuży ją reszta rozmowy lub model. */
  async function handleTransfer(session, text) {
    const t = session.transfer;
    if (!t) return null;

    if (t.step === "pick") {
      const target = pickTarget(t.targets, text);
      if (target) {
        const { intent, text: pasted } = t;
        t.text = null;
        if (intent === "urge" && target.orderKind === "book") return noteShippingReminder(session, target);
        t.target = target;
        return pasted ? submitConfirmation(session, target, { text: pasted }) : askForConfirmation(session);
      }
    }

    const target = t.target || (t.targets.length === 1 ? t.targets[0] : pickTarget(t.targets, text));
    const result = confirmations.analyzeConfirmation(text, target || t.targets[0]);
    if (result.ok && !(text.includes("?") && !result.checks.account)) {
      hideText(session, text);
      return target ? submitConfirmation(session, target, { text }) : askWhichOrder(session, t.targets, "confirm", text);
    }

    const aboutConfirmation = t.step === "confirmation" || /potwierdz/i.test(text);
    if (aboutConfirmation && SENT_BY_MAIL_RE.test(text) && ![ASKS_RE, NOT_PAID_YET_RE, NEEDS_HUMAN_RE].some((re) => re.test(text))) {
      return reply(`Dobrze. Potwierdzenie wysłane na ${supportEmail()} sprawdzi sekretariat. Status zmieni się, gdy wpłata zostanie zaksięgowana.`);
    }
    if (CONFIRM_RE.test(text) || (t.step === "choice" && /^1[.)]?$/.test(text))) return startConfirmation(session);
    if (NEEDS_HUMAN_RE.test(text)) return null;
    if (URGE_RE.test(text) || (t.step === "choice" && /^2[.)]?$/.test(text))) return startReminder(session);
    if (ASKS_RE.test(text) || NOT_PAID_YET_RE.test(text)) return null;
    if (PAID_STATEMENT_RE.test(text)) {
      return startConfirmation(session, "Dziękuję za informację. Status zmieni się, gdy przelew zostanie zaksięgowany. ");
    }
    if (t.step === "confirmation" && result.reason === "no_details") {
      return askForConfirmation(session, "W tej wiadomości nie widzę danych przelewu. ");
    }
    return null;
  }

  /** Czy ta rozmowa może teraz przyjąć plik z potwierdzeniem. */
  const canAttach = (session) => !!session.transfer && !!verification.verifiedEmail(session);

  async function handleFile(session, file) {
    if (!canAttach(session)) return askForEmail(session, "Najpierw potwierdź proszę swój adres.");
    const t = session.transfer;
    if (!confirmations.isAcceptedFile(file)) {
      return reply("Tego pliku nie mogę przyjąć. Dodaj proszę plik PDF, JPG lub PNG do 3 MB albo wklej treść potwierdzenia.", { upload: true });
    }
    const target = t.target || (t.targets.length === 1 ? t.targets[0] : null);
    if (!target) return askWhichOrder(session, t.targets, "confirm");
    return submitConfirmation(session, target, { file });
  }

  /** Krok, który nie wymaga modelu AI; null = zwykła wiadomość dla modelu. */
  async function handlePending(session, text, ip) {
    if (verification.verifiedEmail(session)) {
      const result = await handleTransfer(session, text);
      if (result) return result;
    } else {
      session.transfer = null;
      const answersEmailPrompt = session.awaitingEmail && findEmails(text).length === 1;
      if (!answersEmailPrompt && !text.includes("?") && confirmations.analyzeConfirmation(text).ok) {
        hideText(session, text);
        return askForEmail(session, "Dziękuję. Zanim przyjmę potwierdzenie przelewu, muszę znaleźć zamówienie, więc tej treści jeszcze nie zapisałem.");
      }
    }

    if (!session.awaitingEmail && !session.pending) {
      // kod wpisany po restarcie panelu albo po wygaśnięciu sesji
      if (!/^\d{3}[\s-]?\d{3}$/.test(text)) return null;
      session.awaitingEmail = true;
      return reply("Ten kod już wygasł. Podaj adres e-mail jeszcze raz, a wyślę nowy kod.");
    }

    const emails = findEmails(text);
    if (emails.length > 1) return reply("Podaj proszę jeden adres e-mail, ten użyty przy zamówieniu lub zapisie.");
    if (emails.length === 1) {
      const email = extractSingleEmail(emails[0]);
      if (!email) return reply("Ten adres e-mail wygląda na niepoprawny. Sprawdź go proszę i wpisz jeszcze raz.");
      return sendCodeTo(session, email, ip);
    }
    if (!session.pending) return null;

    const code = text.match(CODE_RE);
    if (code) {
      const result = verification.submitCode(session, code[1] + code[2]);
      if (result === "ok") return answer(session);
      if (result === "wrong") return reply("Ten kod jest niepoprawny. Sprawdź proszę wiadomość i wpisz go jeszcze raz.");
      session.pending = null;
      session.awaitingEmail = true;
      return reply(
        result === "locked"
          ? "Zbyt wiele błędnych prób. Podaj adres e-mail jeszcze raz, a wyślę nowy kod."
          : "Ten kod już wygasł. Podaj adres e-mail jeszcze raz, a wyślę nowy kod."
      );
    }
    if (/^[\d\s-]+$/.test(text)) return reply("Kod ma 6 cyfr. Sprawdź proszę wiadomość i wpisz go jeszcze raz.");
    if (RESEND_RE.test(text)) return sendCodeTo(session, session.pending.email, ip);
    return null;
  }

  /** Model rozpoznał pytanie o status. Tożsamość sprawdzamy tutaj, nie w modelu. */
  async function handleStatusRequest(session, topic, text, ip) {
    session.topic = TOPICS.has(topic) ? topic : "oba";
    const verified = verification.verifiedEmail(session);
    const emails = findEmails(text);
    const email = emails.length === 1 ? extractSingleEmail(emails[0]) : null;

    if (email && email !== verified) return sendCodeTo(session, email, ip);
    if (verified) return answer(session);
    if (session.pending) {
      return reply("Żeby to sprawdzić, potrzebuję kodu z wiadomości e-mail. Wpisz go tutaj albo podaj inny adres.");
    }
    return askForEmail(session);
  }

  /** Paczka, zapis i płatność to samoobsługa, nawet gdy model chce przekazać sprawę człowiekowi. */
  async function selfServiceInsteadOfEscalation(session, text, ip) {
    if (!STATUS_TOPIC_RE.test(text) || NEEDS_HUMAN_RE.test(text)) return null;
    // status już podany, a paczki nadal nie ma: tu człowiek jest potrzebny
    if (verification.verifiedEmail(session) && NOT_ARRIVED_RE.test(text)) return null;
    return handleStatusRequest(session, "oba", text, ip);
  }

  return { handlePending, handleStatusRequest, selfServiceInsteadOfEscalation, handleFile, canAttach };
}

module.exports = { createStatusFlow, redactMessage, hideConfirmation };
