const participants = {
  "part-anna": {
    id: "part-anna",
    name: "Anna Kowalska",
    email: "anna.kowalska@email.pl",
    phone: "+48 512 908 771",
    city: "Poznań",
    status: "Kurs Jesień 2026 · documents incomplete · underpayment",
    dominantAction: "Request missing ID scan",
    secondaryActions: ["Send message", "Open underpayment"],
    nextStep: "Request missing ID scan",
    profile: {
      summary: "Enrolled in Kurs Jesień 2026. Payment partially received (800/890 PLN). ID document still missing.",
      fields: [
        { label: "Email", value: "anna.kowalska@email.pl" },
        { label: "Phone", value: "+48 512 908 771" },
        { label: "City", value: "Poznań" },
        { label: "Created", value: "Mon 09:12" },
      ],
    },
    enrollments: [{ title: "Kurs Jesień 2026", status: "Pending payment", detail: "Seat held · short 90 PLN", href: "/v2/participants/part-anna" }],
    payments: [{ title: "TPAY-8810", status: "Underpaid · 800,00 / 890,00 PLN", nextAction: "Request remaining 90 PLN", href: "/v2/payments/pay-8810" }],
    certificates: [{ title: "Kurs Jesień 2026 certificate", status: "Not ready", detail: "Requires paid enrollment + docs", href: "/v2/participants/part-anna" }],
    communication: [
      { title: "Welcome email", status: "Delivered · Mon 09:13", nextAction: "View thread", href: "/v2/participants/part-anna" },
      { title: "Document reminder", status: "Draft ready", nextAction: "Send reminder", href: "/v2/participants/part-anna" },
    ],
    notes: [{ time: "Wed 08:05", text: "ID scan still missing · request before Friday." }],
    timeline: [
      { time: "Wed", text: "Next: request ID scan" },
      { time: "Tue", text: "Document checklist incomplete" },
      { time: "Sun", text: "Underpayment detected · TPAY-8810" },
      { time: "Mon", text: "Enrollment created" },
    ],
  },
  "part-jan": {
    id: "part-jan",
    name: "Jan Kowalski",
    email: "jan.kowalski@email.pl",
    phone: "+48 501 222 018",
    city: "Poznań",
    status: "Kurs Jesień 2026 · payment needs match",
    dominantAction: "Match & verify payment",
    secondaryActions: ["Send message", "Open payment"],
    nextStep: "Match & verify payment",
    profile: {
      summary: "Transfer TPAY-9182 arrived with a mismatched bank title and is waiting in the verification queue.",
      fields: [
        { label: "Email", value: "jan.kowalski@email.pl" },
        { label: "Phone", value: "+48 501 222 018" },
        { label: "City", value: "Poznań" },
      ],
    },
    enrollments: [{ title: "Kurs Jesień 2026", status: "Active cohort", detail: "Unpaid until transfer verified", href: "/v2/participants/part-jan" }],
    payments: [{ title: "TPAY-9182", status: "Needs match · 890,00 PLN", nextAction: "Match & verify", href: "/v2/payments/pay-9182" }],
    certificates: [{ title: "Kurs Jesień 2026 certificate", status: "Not ready", detail: "Waiting for verified payment", href: "/v2/participants/part-jan" }],
    communication: [{ title: "Welcome email", status: "Queued", nextAction: "Preview", href: "/v2/participants/part-jan" }],
    notes: [{ time: "10:02", text: "Bank title “CEEA kurs Anna” · likely Jan’s enrollment." }],
    timeline: [
      { time: "10:02", text: "Payment queued for manual verification" },
      { time: "09:14", text: "Transfer detected · 890,00 PLN" },
      { time: "09:10", text: "Enrollment created" },
    ],
  },
  "part-piotr": {
    id: "part-piotr",
    name: "Piotr Nowak",
    email: "piotr.nowak@email.pl",
    phone: "+48 602 110 440",
    city: "Warszawa",
    status: "Kurs Jesień 2026 · awaiting payment proof",
    dominantAction: "Request payment proof",
    secondaryActions: ["Send message", "Open payment"],
    nextStep: "Request payment proof",
    profile: {
      summary: "Claims the transfer was sent Friday. No matching bank feed entry yet.",
      fields: [
        { label: "Email", value: "piotr.nowak@email.pl" },
        { label: "Phone", value: "+48 602 110 440" },
        { label: "City", value: "Warszawa" },
        { label: "Invoice", value: "Company · NIP pending" },
      ],
    },
    enrollments: [{ title: "Kurs Jesień 2026", status: "Enrollment held", detail: "Held until proof appears", href: "/v2/participants/part-piotr" }],
    payments: [
      { title: "TPAY-9044", status: "Awaiting proof · 450,00 PLN", nextAction: "Request proof", href: "/v2/payments/pay-9044" },
      { title: "2025 Spring deposit", status: "Paid · 200,00 PLN", nextAction: "View", href: "/v2/participants/part-piotr" },
    ],
    certificates: [{ title: "Kurs Jesień 2026 certificate", status: "Not ready", detail: "Enrollment not confirmed", href: "/v2/participants/part-piotr" }],
    communication: [{ title: "Participant message", status: "“przelew wysłany” · Sat", nextAction: "Reply", href: "/v2/participants/part-piotr" }],
    notes: [{ time: "Today", text: "No feed match · ask for confirmation screenshot." }],
    timeline: [
      { time: "Today", text: "Flagged · request proof" },
      { time: "Sat", text: "Participant reported payment sent" },
      { time: "Fri", text: "Enrollment created" },
    ],
  },
  "part-ewa": {
    id: "part-ewa",
    name: "Ewa Lis",
    email: "ewa.lis@email.pl",
    phone: "+48 793 330 201",
    city: "Poznań",
    status: "Kurs Jesień 2026 · possible duplicate payment",
    dominantAction: "Review duplicate payment",
    secondaryActions: ["Send message", "Open payment"],
    nextStep: "Review duplicate payment",
    profile: {
      summary: "First payment verified. A second tpay webhook arrived for the same seat.",
      fields: [
        { label: "Email", value: "ewa.lis@email.pl" },
        { label: "Phone", value: "+48 793 330 201" },
        { label: "City", value: "Poznań" },
        { label: "Invoice", value: "Draft ready" },
      ],
    },
    enrollments: [{ title: "Kurs Jesień 2026", status: "Seat reserved", detail: "Paid from first event", href: "/v2/participants/part-ewa" }],
    payments: [
      { title: "TPAY-8991", status: "Possible duplicate · 890,00 PLN", nextAction: "Review duplicate", href: "/v2/payments/pay-8991" },
      { title: "TPAY-8801", status: "Verified · 890,00 PLN", nextAction: "View", href: "/v2/participants/part-ewa" },
    ],
    certificates: [{ title: "Kurs Jesień 2026 certificate", status: "Eligible after session", detail: "Do not issue until duplicate cleared", href: "/v2/participants/part-ewa" }],
    communication: [{ title: "Payment confirmation", status: "Sent · Monday", nextAction: "View thread", href: "/v2/participants/part-ewa" }],
    notes: [{ time: "Today", text: "Second webhook flagged · confirm retry vs duplicate." }],
    timeline: [
      { time: "Today", text: "Duplicate review queued" },
      { time: "Tue", text: "Second tpay webhook" },
      { time: "Mon", text: "First payment verified" },
    ],
  },
};

function listParticipants() {
  return Object.values(participants);
}
function getParticipant(id) {
  if (participants[id]) return participants[id];
  return participants["part-anna"];
}
function buildCommandItems() {
  return listParticipants().map((p) => ({
    id: "participant-" + p.id,
    type: "Participant",
    label: p.name + " · " + p.dominantAction,
    href: "/v2/participants/" + p.id,
  }));
}
module.exports = { listParticipants, getParticipant, buildCommandItems };
