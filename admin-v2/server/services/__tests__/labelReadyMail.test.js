const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { getTemplate } = require("../../../../services/email");
const { SHIPMENT_NOTICE_EMAIL } = require("../../../../services/mailer");

test("mail o przesyłce idzie tylko na Gmail Natalii", () => {
  assert.equal(SHIPMENT_NOTICE_EMAIL, "natalia.znojkiewicz@gmail.com");
  const mailer = fs.readFileSync(path.join(__dirname, "../../../../services/mailer.js"), "utf8");
  const platnosci = fs.readFileSync(path.join(__dirname, "../../../../routes/platnosci.js"), "utf8");
  assert.match(mailer, /SHIPMENT_NOTICE_EMAIL = "natalia\.znojkiewicz@gmail\.com"/);
  assert.match(mailer, /"label_ready",\s*SHIPMENT_NOTICE_EMAIL/);
  assert.doesNotMatch(mailer, /Zepto|MailerSend|zeptomail/i);
  assert.match(platnosci, /sendLabelReadyEmail\(SHIPMENT_NOTICE_EMAIL, order/);
  assert.doesNotMatch(platnosci, /sendLabelReadyEmail\(ORG_EMAIL/);
  assert.doesNotMatch(platnosci, /nznojkiewicz@ump\.edu\.pl/);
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
    recipient: { firstName: "Natalia", email: SHIPMENT_NOTICE_EMAIL },
  });
  assert.equal(rendered.subject, "Wyślij paczkę dzisiaj — przesyłka InPost utworzona");
  assert.match(rendered.html, /Paczkę trzeba wysłać dzisiaj/);
  assert.match(rendered.text, /Paczkę trzeba wysłać dzisiaj/);
  assert.match(rendered.html, /platnosci\/ksiazki\/ord-1/);
});
