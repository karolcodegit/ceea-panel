// services/email/sanitizeHtml.js — strict allowlist HTML sanitizer for custom email bodies.
// Reconstructs HTML from tokenized nodes using allowlisted tags, attributes, and URL protocols.

const ALLOWED_TAGS = new Set([
  "p", "br", "hr", "div", "span", "blockquote", "pre", "code",
  "h1", "h2", "h3", "h4", "h5", "h6",
  "strong", "b", "em", "i", "u", "s", "del", "ins", "sub", "sup", "small", "mark",
  "ul", "ol", "li",
  "a",
  "table", "thead", "tbody", "tfoot", "tr", "th", "td", "caption",
  "img",
]);

const VOID_TAGS = new Set(["br", "hr", "img"]);

// Raw-text / non-nesting containers whose entire contents must be dropped.
const RAW_TEXT_DROP_TAGS = new Set(["script", "style", "textarea", "title", "xmp", "iframe"]);

// Containers whose entire subtree (with nesting) must be dropped.
const NESTED_DROP_TAGS = new Set([
  "svg", "math", "object", "applet", "noscript", "template",
  "head", "select", "option", "button", "audio", "video", "canvas", "frameset", "portal",
]);

const ALLOWED_LINK_PROTOCOLS = new Set(["http:", "https:", "mailto:"]);
const ALLOWED_IMG_PROTOCOLS = new Set(["http:", "https:"]);
const ALIGN_VALUES = new Set(["left", "center", "right", "justify"]);
const TABLE_ALIGN_VALUES = new Set(["left", "center", "right"]);
const OL_TYPE_VALUES = new Set(["1", "a", "A", "i", "I"]);

const NAMED_ENTITIES = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: "\u00A0",
  colon: ":",
  tab: "\t",
  newline: "\n",
};

function escText(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/\u00A0/g, "&nbsp;");
}

function escAttr(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function decodeHtmlEntities(input, { allowSemicolonlessNamed = false } = {}) {
  const pattern = allowSemicolonlessNamed
    ? /&(?:#x([0-9a-fA-F]+);?|#([0-9]+);?|([a-zA-Z][a-zA-Z0-9]{1,15});?)/g
    : /&(?:#x([0-9a-fA-F]+);?|#([0-9]+);?|([a-zA-Z][a-zA-Z0-9]{1,15});)/g;

  return String(input ?? "").replace(pattern, (match, hex, dec, named) => {
    if (hex) {
      const trimmed = hex.replace(/^0+/, "") || "0";
      if (trimmed.length > 6) return "";
      const cp = parseInt(trimmed, 16);
      if (!Number.isFinite(cp) || cp <= 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) {
        return "";
      }
      return String.fromCodePoint(cp);
    }
    if (dec) {
      const trimmed = dec.replace(/^0+/, "") || "0";
      if (trimmed.length > 7) return "";
      const cp = parseInt(trimmed, 10);
      if (!Number.isFinite(cp) || cp <= 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) {
        return "";
      }
      return String.fromCodePoint(cp);
    }
    const key = named.toLowerCase();
    return Object.prototype.hasOwnProperty.call(NAMED_ENTITIES, key) ? NAMED_ENTITIES[key] : match;
  });
}

function sanitizeUrl(rawValue, allowedProtocols) {
  if (typeof rawValue !== "string") return null;
  const decoded = decodeHtmlEntities(rawValue, { allowSemicolonlessNamed: true });
  // Browsers strip ASCII control characters (tabs/newlines/NUL) inside URL schemes.
  const cleaned = decoded.replace(/[\u0000-\u001F\u007F]+/g, "").trim();
  if (!cleaned || cleaned.startsWith("//")) return null;

  let parsed;
  try {
    parsed = new URL(cleaned);
  } catch {
    return null;
  }

  const protocol = parsed.protocol.toLowerCase();
  if (!allowedProtocols.has(protocol)) return null;

  if (protocol === "mailto:") {
    const recipient = parsed.pathname.trim();
    if (!recipient || /\s/.test(recipient)) return null;
    return parsed.href;
  }

  if (!parsed.hostname) return null;
  return parsed.toString();
}

function parsePositiveInt(rawValue, min, max) {
  const match = String(rawValue ?? "").match(/^\s*(\d{1,4})(?:px)?\s*$/i);
  if (!match) return null;
  const num = parseInt(match[1], 10);
  if (!Number.isFinite(num) || num < min || num > max) return null;
  return String(num);
}

function parseTableWidth(rawValue) {
  const s = String(rawValue ?? "").trim();
  const pct = s.match(/^(\d{1,3})%$/);
  if (pct) {
    const num = parseInt(pct[1], 10);
    return num >= 1 && num <= 100 ? `${num}%` : null;
  }
  return parsePositiveInt(s, 1, 2000);
}

function isAsciiLetter(ch) {
  if (!ch) return false;
  const code = ch.charCodeAt(0);
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isTagNameChar(ch) {
  if (!ch) return false;
  const code = ch.charCodeAt(0);
  return (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    (code >= 48 && code <= 57)
  );
}

function isWhitespace(ch) {
  return ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f";
}

function parseAttributes(raw) {
  const attrs = Object.create(null);
  let i = 0;
  const len = raw.length;

  while (i < len) {
    while (i < len && (isWhitespace(raw[i]) || raw[i] === "/")) i++;
    if (i >= len) break;

    const nameStart = i;
    while (i < len && !isWhitespace(raw[i]) && raw[i] !== "=" && raw[i] !== "/" && raw[i] !== ">") {
      i++;
    }
    const name = raw.slice(nameStart, i).toLowerCase();
    if (!name) {
      i++;
      continue;
    }

    while (i < len && isWhitespace(raw[i])) i++;

    let value = "";
    if (i < len && raw[i] === "=") {
      i++;
      while (i < len && isWhitespace(raw[i])) i++;
      if (i < len && (raw[i] === '"' || raw[i] === "'")) {
        const quote = raw[i++];
        const valStart = i;
        while (i < len && raw[i] !== quote) i++;
        value = raw.slice(valStart, i);
        if (i < len && raw[i] === quote) i++;
      } else {
        const valStart = i;
        while (i < len && !isWhitespace(raw[i]) && raw[i] !== ">") i++;
        value = raw.slice(valStart, i);
      }
    }

    if (!Object.prototype.hasOwnProperty.call(attrs, name)) {
      attrs[name] = value;
    }
  }

  return attrs;
}

function readTag(html, start) {
  const len = html.length;
  if (start + 1 >= len) return null;

  // HTML comments (including HTML5 abrupt-closing <!--> and <!--->)
  if (html.startsWith("<!--", start)) {
    if (html.startsWith("<!-->", start)) return { type: "comment", end: start + 5 };
    if (html.startsWith("<!--->", start)) return { type: "comment", end: start + 6 };
    const closeIdx = html.indexOf("-->", start + 4);
    return { type: "comment", end: closeIdx === -1 ? len : closeIdx + 3 };
  }

  const next = html[start + 1];

  // Declarations / CDATA / processing instructions
  if (next === "!" || next === "?") {
    const closeIdx = html.indexOf(">", start + 2);
    return { type: "comment", end: closeIdx === -1 ? len : closeIdx + 1 };
  }

  // Closing tag
  if (next === "/") {
    let i = start + 2;
    if (!isAsciiLetter(html[i])) {
      const closeIdx = html.indexOf(">", i);
      return { type: "comment", end: closeIdx === -1 ? len : closeIdx + 1 };
    }
    const nameStart = i;
    while (i < len && isTagNameChar(html[i])) i++;
    const name = html.slice(nameStart, i).toLowerCase();
    const closeIdx = html.indexOf(">", i);
    return { type: "close", name, end: closeIdx === -1 ? len : closeIdx + 1 };
  }

  // Opening tag
  if (!isAsciiLetter(next)) return null;

  let i = start + 1;
  while (i < len && isTagNameChar(html[i])) i++;
  const name = html.slice(start + 1, i).toLowerCase();
  const attrStart = i;

  // Scan to closing '>' while respecting quoted attribute values after '='.
  let quote = null;
  let expectAttrValue = false;
  let prevWasQuoteClose = false;
  let foundClose = false;

  while (i < len) {
    const ch = html[i];
    if (quote) {
      if (ch === quote) {
        quote = null;
        prevWasQuoteClose = true;
      }
      i++;
      continue;
    }

    if (ch === ">") {
      foundClose = true;
      break;
    }

    if (expectAttrValue) {
      if (isWhitespace(ch)) {
        i++;
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        expectAttrValue = false;
        prevWasQuoteClose = false;
        i++;
        continue;
      }
      expectAttrValue = false;
    }

    if (ch === "=") {
      expectAttrValue = true;
      prevWasQuoteClose = false;
    } else if (!isWhitespace(ch) && ch !== "/") {
      prevWasQuoteClose = false;
    }
    i++;
  }

  if (!foundClose) return null;

  const end = i + 1;
  let attrEnd = i;
  let selfClosing = false;

  if (attrEnd > attrStart && html[attrEnd - 1] === "/") {
    const beforeSlash = attrEnd - 2;
    if (
      beforeSlash < attrStart ||
      isWhitespace(html[beforeSlash]) ||
      html[beforeSlash] === '"' ||
      html[beforeSlash] === "'" ||
      prevWasQuoteClose
    ) {
      selfClosing = true;
      attrEnd--;
    }
  }

  const attrs = parseAttributes(html.slice(attrStart, attrEnd));
  return { type: "open", name, attrs, selfClosing, end };
}

function skipRawTextElement(html, tagName, fromIndex) {
  const closeRe = new RegExp(`</${tagName}(?=[\\s/>])`, "gi");
  closeRe.lastIndex = fromIndex;
  const match = closeRe.exec(html);
  if (!match) return html.length;
  const gt = html.indexOf(">", match.index + match[0].length);
  return gt === -1 ? html.length : gt + 1;
}

function skipNestedElement(html, tagName, fromIndex) {
  let depth = 1;
  let pos = fromIndex;
  const len = html.length;

  while (pos < len && depth > 0) {
    const lt = html.indexOf("<", pos);
    if (lt === -1) return len;

    const tag = readTag(html, lt);
    if (!tag) {
      pos = lt + 1;
      continue;
    }

    if (tag.type === "open" && tag.name === tagName && !tag.selfClosing) {
      depth++;
    } else if (tag.type === "close" && tag.name === tagName) {
      depth--;
    }
    pos = tag.end;
  }

  return pos;
}

function serializeAllowedOpenTag(name, attrs) {
  const parts = [];

  if (name === "a") {
    const safeHref = attrs.href ? sanitizeUrl(attrs.href, ALLOWED_LINK_PROTOCOLS) : null;
    if (safeHref) {
      parts.push(`href="${escAttr(safeHref)}"`);
      if (attrs.target && attrs.target.trim().toLowerCase() === "_blank") {
        parts.push('target="_blank"');
      }
      parts.push('rel="noopener noreferrer"');
    }
    if (attrs.title) {
      const cleanTitle = decodeHtmlEntities(attrs.title).trim();
      if (cleanTitle) parts.push(`title="${escAttr(cleanTitle)}"`);
    }
  } else if (name === "img") {
    const safeSrc = attrs.src ? sanitizeUrl(attrs.src, ALLOWED_IMG_PROTOCOLS) : null;
    if (!safeSrc) return null;
    parts.push(`src="${escAttr(safeSrc)}"`);
    if (Object.prototype.hasOwnProperty.call(attrs, "alt")) {
      parts.push(`alt="${escAttr(decodeHtmlEntities(attrs.alt))}"`);
    }
    if (attrs.title) {
      const cleanTitle = decodeHtmlEntities(attrs.title).trim();
      if (cleanTitle) parts.push(`title="${escAttr(cleanTitle)}"`);
    }
    const width = parsePositiveInt(attrs.width, 1, 2000);
    if (width) parts.push(`width="${width}"`);
    const height = parsePositiveInt(attrs.height, 1, 2000);
    if (height) parts.push(`height="${height}"`);
  } else if (name === "th" || name === "td") {
    const colspan = parsePositiveInt(attrs.colspan, 1, 20);
    if (colspan) parts.push(`colspan="${colspan}"`);
    const rowspan = parsePositiveInt(attrs.rowspan, 1, 20);
    if (rowspan) parts.push(`rowspan="${rowspan}"`);
    const align = (attrs.align || "").trim().toLowerCase();
    if (TABLE_ALIGN_VALUES.has(align)) parts.push(`align="${align}"`);
  } else if (name === "table") {
    const align = (attrs.align || "").trim().toLowerCase();
    if (TABLE_ALIGN_VALUES.has(align)) parts.push(`align="${align}"`);
    const width = parseTableWidth(attrs.width);
    if (width) parts.push(`width="${width}"`);
  } else if (name === "ol") {
    const start = parsePositiveInt(attrs.start, 1, 9999);
    if (start) parts.push(`start="${start}"`);
    const type = (attrs.type || "").trim();
    if (OL_TYPE_VALUES.has(type)) parts.push(`type="${type}"`);
  } else if (
    name === "p" ||
    name === "div" ||
    name === "tr" ||
    name === "h1" ||
    name === "h2" ||
    name === "h3" ||
    name === "h4" ||
    name === "h5" ||
    name === "h6"
  ) {
    const align = (attrs.align || "").trim().toLowerCase();
    if (ALIGN_VALUES.has(align)) parts.push(`align="${align}"`);
  }

  const attrText = parts.length ? ` ${parts.join(" ")}` : "";
  if (VOID_TAGS.has(name)) return `<${name}${attrText} />`;
  return `<${name}${attrText}>`;
}

function sanitizeEmailHtml(input) {
  const html = String(input ?? "");
  if (!html) return "";

  const out = [];
  const openStack = [];
  let pos = 0;
  const len = html.length;

  while (pos < len) {
    const lt = html.indexOf("<", pos);
    if (lt === -1) {
      out.push(escText(decodeHtmlEntities(html.slice(pos))));
      break;
    }

    if (lt > pos) {
      out.push(escText(decodeHtmlEntities(html.slice(pos, lt))));
    }

    const tag = readTag(html, lt);
    if (!tag) {
      out.push("&lt;");
      pos = lt + 1;
      continue;
    }

    pos = tag.end;

    if (tag.type === "comment") {
      continue;
    }

    if (tag.type === "open") {
      if (RAW_TEXT_DROP_TAGS.has(tag.name)) {
        pos = skipRawTextElement(html, tag.name, pos);
        continue;
      }

      if (NESTED_DROP_TAGS.has(tag.name)) {
        if (!tag.selfClosing) {
          pos = skipNestedElement(html, tag.name, pos);
        }
        continue;
      }

      if (!ALLOWED_TAGS.has(tag.name)) {
        continue;
      }

      const serialized = serializeAllowedOpenTag(tag.name, tag.attrs);
      if (!serialized) continue;

      out.push(serialized);
      if (!VOID_TAGS.has(tag.name)) {
        if (tag.selfClosing) {
          out.push(`</${tag.name}>`);
        } else {
          openStack.push(tag.name);
        }
      }
      continue;
    }

    if (tag.type === "close") {
      if (!ALLOWED_TAGS.has(tag.name) || VOID_TAGS.has(tag.name)) continue;
      const stackIdx = openStack.lastIndexOf(tag.name);
      if (stackIdx === -1) continue;
      while (openStack.length > stackIdx) {
        out.push(`</${openStack.pop()}>`);
      }
    }
  }

  while (openStack.length > 0) {
    out.push(`</${openStack.pop()}>`);
  }

  return out.join("");
}

module.exports = {
  sanitizeEmailHtml,
  sanitizeUrl,
  ALLOWED_LINK_PROTOCOLS,
  ALLOWED_IMG_PROTOCOLS,
};
