const continueItems = [
  {
    id: "c1",
    title: "Anna Kowalska",
    subtitle: "Kurs Jesień 2026 · documents incomplete",
    nextAction: "Request missing ID scan",
    href: "/v2/participants/part-anna",
  },
  {
    id: "c2",
    title: "Transfer TPAY-9182",
    subtitle: "890,00 PLN · unmatched reference",
    nextAction: "Match to enrollment",
    href: "/v2/payments/pay-9182",
  },
  {
    id: "c3",
    title: "Piotr Nowak",
    subtitle: "Awaiting payment proof",
    nextAction: "Request proof",
    href: "/v2/participants/part-piotr",
  },
];

const needsAttention = [
  {
    id: "n1",
    label: "4 payments waiting verification",
    href: "/v2/payments",
    dominantAction: "Open payments queue",
  },
  {
    id: "n2",
    label: "Anna Kowalska · missing ID scan",
    href: "/v2/participants/part-anna",
    dominantAction: "Request missing ID scan",
  },
  {
    id: "n3",
    label: "1 underpayment needs remaining balance",
    href: "/v2/payments/pay-8810",
    dominantAction: "Request remaining 90 PLN",
  },
];

const activityItems = [
  { id: "a1", time: "14:02", text: "Payment verified · Marta Kamińska · Kurs Jesień 2026", tone: "ok" },
  { id: "a2", time: "13:40", text: "Reminder drafted · 12 participants still missing documents", tone: "neutral" },
  { id: "a3", time: "12:11", text: "Certificate PDF failed · Piotr Nowak · retry available", tone: "warn", nextAction: "Retry generation" },
  { id: "a4", time: "11:05", text: "New enrollment · Ewa Lis · paid by transfer", tone: "neutral" },
  { id: "a5", time: "09:48", text: "Transfer TPAY-9182 queued · unmatched reference", tone: "warn", nextAction: "Match & verify" },
];

const dockPins = [
  { id: "home", label: "Home", href: "/v2", icon: "home" },
  { id: "inbox", label: "Inbox", href: "/v2/inbox", icon: "inbox" },
  { id: "payments", label: "Payments", href: "/v2/payments", icon: "payments" },
  { id: "participants", label: "Participant", href: "/v2/participants/part-anna", icon: "participants" },
];

module.exports = { continueItems, needsAttention, activityItems, dockPins };
