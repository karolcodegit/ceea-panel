// services/parcelSizeLabels.js — etykiety gabarytów InPost widoczne w panelu.
// Wartości API (mini/small/medium/large) zostają bez zmian.

const SIZES = {
  mini: { letter: "XS", dims: "4 × 23 × 40 cm", weight: "do 3 kg" },
  small: { letter: "A", dims: "8 × 38 × 64 cm", weight: "do 25 kg" },
  medium: { letter: "B", dims: "19 × 38 × 64 cm", weight: "do 25 kg" },
  large: { letter: "C", dims: "41 × 38 × 64 cm", weight: "do 25 kg" },
  xlarge: { letter: "D", dims: "50 × 50 × 80 cm", weight: "do 25 kg" },
};

const ALIASES = {
  mini: "mini",
  xs: "mini",
  small: "small",
  "mała": "small",
  mala: "small",
  a: "small",
  medium: "medium",
  "średnia": "medium",
  srednia: "medium",
  b: "medium",
  large: "large",
  "duża": "large",
  duza: "large",
  c: "large",
  xlarge: "xlarge",
  d: "xlarge",
};

const PARCEL_SIZE_OPTIONS = ["mini", "small", "medium", "large"].map((value) => ({
  value,
  label: formatSize(SIZES[value]),
}));

const PARCEL_SIZE_HELP =
  "Gabaryty InPost (wys. × szer. × dł.): XS — 4 × 23 × 40 cm; A — 8 × 38 × 64 cm; B — 19 × 38 × 64 cm; C — 41 × 38 × 64 cm; D — 50 × 50 × 80 cm. A/B/C/D do 25 kg, XS do 3 kg. D dotyczy przesyłki kurierskiej.";

function formatSize(size) {
  return `${size.letter} — ${size.dims}`;
}

function normalizeSize(value) {
  const key = String(value || "").trim().toLowerCase();
  return ALIASES[key] || null;
}

function parcelSizeLabel(value) {
  if (value == null || String(value).trim() === "") return "—";
  const mapped = normalizeSize(value);
  if (mapped) return formatSize(SIZES[mapped]);
  const raw = String(value).trim();
  if (/ma[łl]a|du[żz]a|średnia|srednia|mini/i.test(raw)) return "—";
  return raw;
}

function parcelSizeLabelMap() {
  const map = {};
  for (const [alias, key] of Object.entries(ALIASES)) {
    map[alias] = formatSize(SIZES[key]);
  }
  return map;
}

module.exports = {
  PARCEL_SIZE_OPTIONS,
  PARCEL_SIZE_HELP,
  parcelSizeLabel,
  parcelSizeLabelMap,
};
