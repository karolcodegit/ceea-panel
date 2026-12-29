function hasControlChars(value) {
  return /[\u0000-\u001f\u007f]/.test(value);
}

function isSafeHttpUrl(raw) {
  const value = String(raw || "").trim();
  if (!value || hasControlChars(value)) return false;
  try {
    const parsed = new URL(value);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function sanitizeHttpUrl(raw) {
  const value = String(raw || "").trim();
  return isSafeHttpUrl(value) ? value : null;
}

function isSafeRelativePath(raw) {
  const value = String(raw || "").trim();
  if (!value || hasControlChars(value)) return false;
  return value.startsWith("/") && !value.startsWith("//") && !value.includes("\\");
}

function sanitizeRelativeOrHttpUrl(raw) {
  const value = String(raw || "").trim();
  if (!value) return null;
  if (isSafeRelativePath(value)) return value;
  return sanitizeHttpUrl(value);
}

module.exports = {
  isSafeHttpUrl,
  sanitizeHttpUrl,
  isSafeRelativePath,
  sanitizeRelativeOrHttpUrl,
};
