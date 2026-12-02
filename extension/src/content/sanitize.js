// Allow-list HTML sanitizer for `insert` rules. Parses into an inert document (DOMParser
// never runs scripts or loads resources) and rebuilds a fresh fragment node by node; nothing from the input survives
// unless it is on a list below.

import { isSafeUrl, sanitizeStyleValue } from "../../../shared/modification.js";

const ALLOWED_TAGS = new Set([
  "div", "span", "p", "a", "img", "h1", "h2", "h3", "h4", "h5", "h6", "ul", "ol", "li",
  "strong", "em", "b", "i", "u", "s", "small", "br", "hr", "section", "article", "header",
  "footer", "figure", "figcaption", "blockquote", "code", "pre", "table", "thead", "tbody",
  "tr", "th", "td", "caption", "mark", "sup", "sub", "details", "summary",
]);

// Dropped together with everything inside them. Other unknown tags are unwrapped (their text is kept).
const DROPPED_TAGS = new Set([
  "script", "style", "iframe", "object", "embed", "form", "input", "textarea", "select", "button",
  "svg", "math", "noscript", "template", "link", "meta", "base", "title", "frame", "frameset", "applet",
]);

const PLAIN_ATTRIBUTES = new Set(["class", "id", "title", "alt", "role", "lang", "dir", "width", "height", "rel"]);
const MAX_DEPTH = 100;

/** Split a style attribute into declarations, ignoring `;` inside quotes and parentheses. */
function splitDeclarations(text) {
  const parts = [];
  let current = "";
  let quote = "";
  let depth = 0;
  for (const ch of text) {
    if (quote) {
      if (ch === quote) quote = "";
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "(") {
      depth++;
    } else if (ch === ")") {
      depth = Math.max(0, depth - 1);
    } else if (ch === ";" && depth === 0) {
      parts.push(current);
      current = "";
      continue;
    }
    current += ch;
  }
  parts.push(current);
  return parts;
}

function copyStyle(from, to) {
  for (const declaration of splitDeclarations(from)) {
    const colon = declaration.indexOf(":");
    if (colon < 0) continue;
    const prop = declaration.slice(0, colon).trim().toLowerCase();
    const value = sanitizeStyleValue(prop, declaration.slice(colon + 1));
    // Set through the CSSOM rather than concatenating, so a value can never smuggle in another declaration.
    if (value !== null) to.style.setProperty(prop, value);
  }
}

function copyAttributes(from, to, tag) {
  for (const { name: rawName, value } of Array.from(from.attributes)) {
    const name = rawName.toLowerCase();
    if (PLAIN_ATTRIBUTES.has(name) || /^aria-[a-z-]+$/.test(name)) to.setAttribute(name, value);
    else if (name === "href" && tag === "a" && isSafeUrl(value, "href")) to.setAttribute(name, value);
    else if (name === "src" && tag === "img" && isSafeUrl(value, "src")) to.setAttribute(name, value);
    else if (name === "target" && tag === "a" && /^_(blank|self)$/i.test(value.trim())) to.setAttribute(name, value.trim().toLowerCase());
    else if (name === "style") copyStyle(value, to);
  }
  if (to.getAttribute("target") === "_blank") to.setAttribute("rel", "noopener noreferrer");
}

function rebuild(source, target, document, depth) {
  if (depth > MAX_DEPTH) return;
  for (const node of Array.from(source.childNodes)) {
    if (node.nodeType === 3) {
      target.appendChild(document.createTextNode(node.data));
    } else if (node.nodeType === 1) {
      const tag = (node.localName || node.tagName).toLowerCase();
      if (DROPPED_TAGS.has(tag)) continue;
      if (ALLOWED_TAGS.has(tag)) {
        const clean = document.createElement(tag);
        copyAttributes(node, clean, tag);
        rebuild(node, clean, document, depth + 1);
        target.appendChild(clean);
      } else {
        rebuild(node, target, document, depth + 1);
      }
    }
    // Comments, processing instructions and everything else are dropped.
  }
}

/** Sanitize an HTML string into a DocumentFragment owned by `document`. */
export function sanitizeHtml(html, document) {
  const view = document.defaultView;
  const parsed = new view.DOMParser().parseFromString(`<body>${String(html)}</body>`, "text/html");
  const fragment = document.createDocumentFragment();
  rebuild(parsed.body, fragment, document, 0);
  return fragment;
}
