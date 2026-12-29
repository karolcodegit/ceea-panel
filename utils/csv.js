const FORMULA_PREFIX_RE = /^[\t\r]*[=+\-@]|^[\t\r]/;

function escapeCsvCell(value) {
  if (value === null || value === undefined) return "";
  let text = String(value);
  if (typeof value !== "number" && FORMULA_PREFIX_RE.test(text)) {
    text = `'${text}`;
  }
  return /["\n\r;]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function toCsv(rows, explicitHeaders = null) {
  const headers = Array.isArray(explicitHeaders) && explicitHeaders.length
    ? explicitHeaders
    : rows && rows.length
      ? Object.keys(rows[0])
      : [];
  if (!rows || !rows.length) {
    return headers.length ? "\uFEFF" + headers.map(escapeCsvCell).join(";") : "\uFEFF";
  }
  return (
    "\uFEFF" +
    [
      headers.map(escapeCsvCell).join(";"),
      ...rows.map((row) => headers.map((key) => escapeCsvCell(row[key])).join(";")),
    ].join("\n")
  );
}

module.exports = {
  escapeCsvCell,
  toCsv,
};
