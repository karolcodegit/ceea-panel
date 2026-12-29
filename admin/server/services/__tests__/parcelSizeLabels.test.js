const test = require("node:test");
const assert = require("node:assert/strict");
const {
  PARCEL_SIZE_OPTIONS,
  parcelSizeLabel,
} = require("../../../../services/parcelSizeLabels");

test("opcje formularza pokazują litery i wymiary, bez Mała i Duża", () => {
  const labels = PARCEL_SIZE_OPTIONS.map((option) => option.label).join(" | ");
  assert.equal(PARCEL_SIZE_OPTIONS.find((option) => option.value === "small").label, "A — 8 × 38 × 64 cm");
  assert.equal(PARCEL_SIZE_OPTIONS.find((option) => option.value === "medium").label, "B — 19 × 38 × 64 cm");
  assert.equal(PARCEL_SIZE_OPTIONS.find((option) => option.value === "large").label, "C — 41 × 38 × 64 cm");
  assert.equal(PARCEL_SIZE_OPTIONS.find((option) => option.value === "mini").label, "XS — 4 × 23 × 40 cm");
  assert.doesNotMatch(labels, /Mała|Duża|Średnia|Mini/);
  assert.deepEqual(PARCEL_SIZE_OPTIONS.map((option) => option.value), ["mini", "small", "medium", "large"]);
});

test("zapisane wartości API i polskie nazwy mapują się na literę i wymiary", () => {
  assert.equal(parcelSizeLabel("small"), "A — 8 × 38 × 64 cm");
  assert.equal(parcelSizeLabel("Mała"), "A — 8 × 38 × 64 cm");
  assert.equal(parcelSizeLabel("large"), "C — 41 × 38 × 64 cm");
  assert.equal(parcelSizeLabel("Duża"), "C — 41 × 38 × 64 cm");
  assert.equal(parcelSizeLabel("xlarge"), "D — 50 × 50 × 80 cm");
  assert.equal(parcelSizeLabel(""), "—");
});
