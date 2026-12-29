const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { getTemplate } = require("../../../../services/email");
const { getShipmentNoticeEmail } = require("../../../../services/mailer");

test("mail o przesyłce bierze adres z SHIPMENT_NOTICE_EMAIL bez hardcodowanych prywatnych maili", () => {
  const prevNotice = process.env.SHIPMENT_NOTICE_EMAIL;
  const prevOrg = process.env.ORG_EMAIL;
  try {
    process.env.SHIPMENT_NOTICE_EMAIL = "wysylki@ceea.org.pl";
    assert.equal(getShipmentNoticeEmail(), "wysylki@ceea.org.pl");
    delete process.env.SHIPMENT_NOTICE_EMAIL;
    process.env.ORG_EMAIL = "sekretariat@ceea.org.pl";
    assert.equal(getShipmentNoticeEmail(), "sekretariat@ceea.org.pl");
  } finally {
    if (prevNotice === undefined) delete process.env.SHIPMENT_NOTICE_EMAIL;
    else process.env.SHIPMENT_NOTICE_EMAIL = prevNotice;
    if (prevOrg === undefined) delete process.env.ORG_EMAIL;
    else process.env.ORG_EMAIL = prevOrg;
  }

  const mailer = fs.readFileSync(path.join(__dirname, "../../../../services/mailer.js"), "utf8");
  const bookOrderOps = fs.readFileSync(path.join(__dirname, "../../../../services/bookOrderOps.js"), "utf8");
  assert.doesNotMatch(mailer, /natalia\.znojkiewicz@gmail\.com/);
  assert.match(mailer, /process\.env\.SHIPMENT_NOTICE_EMAIL/);
  assert.match(mailer, /"label_ready",\s*getShipmentNoticeEmail\(\)/);
  assert.doesNotMatch(mailer, /Zepto|MailerSend|zeptomail/i);
  assert.match(bookOrderOps, /sendLabelReadyEmail\((?:SHIPMENT_NOTICE_EMAIL|getShipmentNoticeEmail\(\)), order/);
  assert.doesNotMatch(bookOrderOps, /sendLabelReadyEmail\(ORG_EMAIL/);
  assert.doesNotMatch(bookOrderOps, /nznojkiewicz@ump\.edu\.pl/);
});

test("treść maila mówi, że paczkę trzeba wysłać dzisiaj, i zostawia link do zamówienia", () => {
  const tpl = getTemplate("label_ready");
  const defaults = tpl.defaults();
  const rendered = tpl.render({
    subject: defaults.subject,
    preheader: defaults.preheader,
    values: {
      ...defaults.values,
      orderNumber: "CEEA-TEST",
      trackingNumber: "TRACK1",
      inpostStatus: "confirmed",
      panelUrl: "https://panel.ceea.org.pl/ceea-poznan-admin/platnosci/ksiazki/ord-1",
    },
    recipient: { firstName: "Obsługa wysyłek", email: getShipmentNoticeEmail() },
  });
  assert.equal(rendered.subject, "Wyślij paczkę dzisiaj — przesyłka InPost utworzona");
  assert.match(rendered.html, /Paczkę trzeba wysłać dzisiaj/);
  assert.match(rendered.text, /Paczkę trzeba wysłać dzisiaj/);
  assert.match(rendered.html, /platnosci\/ksiazki\/ord-1/);
});
