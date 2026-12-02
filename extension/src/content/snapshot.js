// How an AI "sees" a page: a compact outline, text search and robust selector
// suggestions. Everything here is read-only.

const UI_SELECTOR = "[data-pxxl-ui],[data-pxxl-owner]";
const NON_CONTENT_SELECTOR = `script,style,noscript,template,svg,${UI_SELECTOR}`;
const SKIPPED_TAGS = new Set(["script", "style", "noscript", "template", "svg", "link", "meta", "head", "title", "br", "wbr"]);
// Rendered as one line; their children (options, fallback content) are not interesting.
const LEAF_TAGS = new Set(["img", "input", "textarea", "select", "video", "audio", "canvas", "iframe", "object", "embed", "hr"]);
const INLINE_TEXT_TAGS = new Set(["span", "b", "i", "em", "strong", "small", "u", "s", "mark", "code", "sup", "sub", "abbr", "time", "br"]);
const WRAPPER_TAGS = new Set(["div", "span"]);

const TEXT_LIMIT = 80;
const MIN_RUN_TO_COLLAPSE = 4;
const SHOWN_PER_RUN = 2;
const DEFAULT_MAX_CHARS = 12_000;
const MAX_CHARS_CAP = 40_000;

const collapse = (text) => text.replace(/\s+/g, " ").trim();
const clip = (text, max) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
const tagOf = (el) => (el.localName || el.tagName).toLowerCase();

// ---------------------------------------------------------------------------
// Generated-looking identifiers
// ---------------------------------------------------------------------------

const GENERATED_PREFIX = /^(?:(?:css|jsx|emotion|svelte|astro)-[a-z0-9]*\d[a-z0-9]*|sc-[a-z0-9]{5,})$/i;

/** Segment that looks machine-made: letters+digits mix, long hex, or short random mixed case. */
function randomLooking(segment) {
  if (segment.length >= 5 && /\d/.test(segment) && /[a-z]/i.test(segment)) return true;
  if (/^[0-9a-f]{8,}$/i.test(segment) || /^\d{5,}$/.test(segment)) return true;
  const caseFlips = (segment.match(/[a-z][A-Z]/g) || []).length;
  return segment.length <= 10 && caseFlips >= 2;
}

/** Class names and ids that change between builds or visits make poor selectors. */
export function isGeneratedToken(token, { id = false } = {}) {
  if (GENERATED_PREFIX.test(token)) return true;
  if (token.startsWith("_") && (/\d/.test(token) || /^_[a-z0-9]{4,}$/i.test(token))) return true;
  if (token.split(/[-_]/).some(randomLooking)) return true;
  // Ids: React useId (":r1:"), numbered widgets ("ember1234", "post-12345").
  return id && (token.includes(":") || /\d{3,}/.test(token));
}

function stableClasses(el, max = Infinity) {
  const classes = (el.getAttribute("class") || "").split(/\s+/).filter(Boolean);
  return classes.filter((c) => !isGeneratedToken(c)).slice(0, max);
}

const stableId = (el) => (el.id && !isGeneratedToken(el.id, { id: true }) ? el.id : "");

function cssEscape(ident, view) {
  if (view?.CSS?.escape) return view.CSS.escape(ident);
  return String(ident)
    .replace(/[^a-zA-Z0-9_\u00A0-\uFFFF-]/g, (c) => `\\${c}`)
    .replace(/^(-?)(\d)/, (_, dash, digit) => `${dash}\\3${digit} `);
}

const quoteForSelector = (value) => `"${value.replace(/[\\"]/g, "\\$&").replace(/\n/g, "\\a ")}"`;

// ---------------------------------------------------------------------------
// Visibility
// ---------------------------------------------------------------------------

function hasLayout(document) {
  const rect = document.body?.getBoundingClientRect?.();
  return Boolean(rect && (rect.width > 0 || rect.height > 0));
}

/** Is this element itself hidden? (Ancestors are the caller's business.) */
function isHiddenSelf(el, view, layout) {
  if (el.hasAttribute("hidden") || (tagOf(el) === "input" && el.getAttribute("type") === "hidden")) return true;
  try {
    const style = view?.getComputedStyle(el);
    if (style && (style.display === "none" || style.visibility === "hidden")) return true;
  } catch {
    // Detached or exotic nodes: treat as visible.
  }
  // Zero-size containers can still hold visible absolutely-positioned children; only leaves are dropped.
  if (layout && el.childElementCount === 0) {
    const rect = el.getBoundingClientRect();
    return rect.width === 0 && rect.height === 0;
  }
  return false;
}

function isRendered(el, document) {
  const view = document.defaultView;
  const layout = hasLayout(document);
  for (let node = el; node && node !== document.documentElement; node = node.parentElement) {
    if (isHiddenSelf(node, view, layout && node === el)) return false;
  }
  return true;
}

// ---------------------------------------------------------------------------
// Text and attributes
// ---------------------------------------------------------------------------

const ownText = (el) =>
  collapse(Array.from(el.childNodes).filter((n) => n.nodeType === 3).map((n) => n.data).join(" "));

function fullText(el, layout) {
  return collapse(layout && typeof el.innerText === "string" ? el.innerText : el.textContent || "");
}

function shortHref(el, document) {
  const href = el.getAttribute("href");
  if (!href) return "";
  const host = document.location?.host;
  const path = host && href.startsWith(`${document.location.protocol}//${host}`) ? href.slice(document.location.protocol.length + 2 + host.length) : href;
  return clip(path.replace(/^https?:\/\//, ""), 40);
}

/** `tag#id.class1.class2`, leaving out generated ids and classes. */
export function elementLabel(el) {
  const classes = stableClasses(el, 4);
  return `${tagOf(el)}${stableId(el) ? `#${stableId(el)}` : ""}${classes.map((c) => `.${c}`).join("")}`;
}

function attributeParts(el, document) {
  const parts = [];
  const add = (name, value) => value && parts.push(`[${name}=${clip(value, 60)}]`);
  add("role", el.getAttribute("role"));
  add("aria-label", el.getAttribute("aria-label"));
  add("href", shortHref(el, document));
  add("alt", el.getAttribute("alt"));
  add("placeholder", el.getAttribute("placeholder"));
  if (tagOf(el) === "input") add("type", el.getAttribute("type") || "text");
  if (/^(img|video|audio|iframe)$/.test(tagOf(el))) add("src", clip((el.getAttribute("src") || "").replace(/^https?:\/\//, ""), 40));
  return parts;
}

// ---------------------------------------------------------------------------
// Outline
// ---------------------------------------------------------------------------

const hasIdentity = (el) => Boolean(stableId(el) || el.getAttribute("role") || el.getAttribute("aria-label") || el.getAttribute("href"));
const isFeatureless = (el) => WRAPPER_TAGS.has(tagOf(el)) && !hasIdentity(el) && stableClasses(el).length === 0;

/** Only inline text tags below (and no identity worth showing): the whole text fits on this element's line. */
function isInlineOnly(el, depth = 0) {
  for (const child of el.children) {
    if (!INLINE_TEXT_TAGS.has(tagOf(child)) || hasIdentity(child)) return false;
    if (depth >= 3 ? child.childElementCount > 0 : !isInlineOnly(child, depth + 1)) return false;
  }
  return true;
}

const isCollapsibleWrapper = (el) =>
  WRAPPER_TAGS.has(tagOf(el)) && !hasIdentity(el) && el.children.length === 1 && !ownText(el);

const isQuickSkipped = (el) => SKIPPED_TAGS.has(tagOf(el)) || el.hasAttribute("data-pxxl-ui") || el.hasAttribute("data-pxxl-owner");

const siblingSignature = (el) => `${tagOf(el)}|${el.getAttribute("role") || ""}|${stableClasses(el, 2).join(".")}`;

const runLabel = (el) => tagOf(el) + stableClasses(el, 2).map((c) => `.${c}`).join("");

function renderChildren(el, ctx) {
  const items = Array.from(el.children).filter((c) => !isQuickSkipped(c));
  const lines = [];
  for (let start = 0; start < items.length && !ctx.truncated; ) {
    let end = start + 1;
    const signature = siblingSignature(items[start]);
    while (end < items.length && siblingSignature(items[end]) === signature) end++;

    const run = items.slice(start, end);
    const collapsible = run.length >= MIN_RUN_TO_COLLAPSE;
    let shown = 0;
    let consumed = 0;
    for (const child of run) {
      if (collapsible && shown >= SHOWN_PER_RUN) break;
      consumed++;
      const childLines = render(child, ctx);
      if (childLines.length) shown++;
      lines.push(...childLines.map((l) => `  ${l}`));
    }
    const remaining = run.length - consumed;
    if (remaining > 0) {
      lines.push(`  … ${remaining} more ${runLabel(run[0])} like the above`);
    }
    start = end;
  }
  return lines;
}

/** Lines for one element, indented relative to it. Empty when it is hidden or has nothing to show. */
function render(el, ctx) {
  if (ctx.truncated) return [];
  const wrappers = [];
  let node = el;
  for (;;) {
    if (isQuickSkipped(node) || isHiddenSelf(node, ctx.view, ctx.layout)) return [];
    if (!isCollapsibleWrapper(node)) break;
    wrappers.push(node);
    node = node.children[0];
  }

  const tag = tagOf(node);
  const isLeaf = LEAF_TAGS.has(tag);
  const inline = isLeaf || isInlineOnly(node);
  const text = isLeaf ? "" : clip(inline ? fullText(node, ctx.layout) : ownText(node), TEXT_LIMIT);
  const childLines = inline ? [] : renderChildren(node, ctx);

  const isMeaningfulLeaf = isLeaf || tag === "a" || tag === "button" || hasIdentity(node);
  if (!text && !childLines.length && !isMeaningfulLeaf) return [];
  if (isFeatureless(node) && !text && wrappers.every(isFeatureless)) return childLines.map((l) => l.slice(2));

  const chain = wrappers.map((w) => elementLabel(w));
  if (chain.length > 3) chain.splice(1, chain.length - 2, "…");
  const head = [...chain, [elementLabel(node), ...attributeParts(node, ctx.document)].join(" ")].join(" > ");
  const line = text ? `${head} "${text}"` : head;
  ctx.used += line.length;
  if (ctx.used > ctx.budget) ctx.truncated = true;
  return [line, ...childLines];
}

/**
 * Compact outline of the page, one element per line, indented by depth.
 * `selector` zooms into the first match; output is capped at `maxChars` (max 40000).
 */
export function readPage(document, { selector, maxChars = DEFAULT_MAX_CHARS } = {}) {
  const limit = Math.min(Math.max(Number(maxChars) || DEFAULT_MAX_CHARS, 500), MAX_CHARS_CAP);
  let root = document.body || document.documentElement;
  if (selector) {
    try {
      root = document.querySelector(selector);
    } catch (e) {
      return `Invalid selector "${selector}": ${e.message}`;
    }
    if (!root) return `No element matches selector "${selector}".`;
  }

  const ctx = {
    document,
    view: document.defaultView,
    layout: hasLayout(document),
    used: 0,
    budget: limit + 2000, // render a little past the limit so the cut falls on whole lines
    truncated: false,
  };
  const header = `# ${document.title || "(untitled)"} — ${document.location?.href ?? ""}`;
  const lines = render(root, ctx);
  const note = (reason) => `… ${reason}; zoom in with the \`selector\` option (e.g. a container id or custom element) to see more.`;

  const out = [header];
  let size = header.length;
  for (const line of lines) {
    if (size + line.length + 1 > limit) {
      out.push(note(`output truncated at ${limit} chars`));
      return out.join("\n");
    }
    out.push(line);
    size += line.length + 1;
  }
  if (ctx.truncated) out.push(note("output truncated"));
  return out.join("\n");
}

// ---------------------------------------------------------------------------
// Selector suggestions
// ---------------------------------------------------------------------------

const PREFERRED_DATA_ATTRIBUTES = ["data-testid", "data-test-id", "data-test", "data-qa", "data-cy"];
const MAX_SUGGESTIONS = 4;

function countMatches(document, selector) {
  try {
    return document.querySelectorAll(selector).length;
  } catch {
    return 0;
  }
}

function dataAttributeSelectors(el) {
  const found = Array.from(el.attributes).filter(
    ({ name, value }) =>
      name.startsWith("data-") &&
      !/^data-(v-|react|emotion|radix|reactid)/.test(name) &&
      !isGeneratedToken(name.slice(5)) &&
      value && value.length <= 40 && !isGeneratedToken(value, { id: true }),
  );
  const rank = (name) => {
    const i = PREFERRED_DATA_ATTRIBUTES.indexOf(name);
    return i < 0 ? PREFERRED_DATA_ATTRIBUTES.length : i;
  };
  return found.sort((a, b) => rank(a.name) - rank(b.name)).map(({ name, value }) => `[${name}=${quoteForSelector(value)}]`);
}

/** A short selector for the element on its own: stable id, custom element, tag + stable classes, or bare tag. */
function simpleSelector(el, view) {
  if (stableId(el)) return `#${cssEscape(stableId(el), view)}`;
  const tag = tagOf(el);
  const classes = stableClasses(el, 2).map((c) => `.${cssEscape(c, view)}`).join("");
  return tag + classes;
}

const hasAnchorQuality = (el) => Boolean(stableId(el) || tagOf(el).includes("-") || stableClasses(el).length);

function anchoredPath(el, view) {
  let distance = 1;
  for (let a = el.parentElement; a && tagOf(a) !== "body" && distance <= 5; a = a.parentElement, distance++) {
    if (hasAnchorQuality(a)) return `${simpleSelector(a, view)}${distance === 1 ? " > " : " "}${simpleSelector(el, view)}`;
  }
  return null;
}

/** Last resort: positional path up to the nearest element with a stable id (or 4 levels). */
function positionalPath(el, view) {
  const parts = [];
  let node = el;
  for (let depth = 0; node && tagOf(node) !== "body" && tagOf(node) !== "html" && depth < 4; depth++) {
    if (stableId(node)) {
      parts.unshift(`#${cssEscape(stableId(node), view)}`);
      break;
    }
    const index = node.parentElement ? Array.from(node.parentElement.children).indexOf(node) + 1 : 1;
    parts.unshift(`${tagOf(node)}:nth-child(${index})`);
    node = node.parentElement;
  }
  return parts.join(" > ");
}

/** Up to 4 selectors for `el`, most robust first, each with the number of elements it matches. */
export function suggestSelectors(el, document) {
  const view = document.defaultView;
  const tag = tagOf(el);
  const classes = stableClasses(el, 2).map((c) => `.${cssEscape(c, view)}`).join("");
  const label = el.getAttribute("aria-label");

  const candidates = [
    stableId(el) && `#${cssEscape(stableId(el), view)}`,
    ...dataAttributeSelectors(el),
    label && label.length <= 60 && `${tag}[aria-label=${quoteForSelector(label)}]`,
    tag.includes("-") && tag,
    classes && `${tag}${classes}`,
    anchoredPath(el, view),
  ];

  const suggestions = [];
  const seen = new Set();
  const consider = (selector) => {
    if (!selector || seen.has(selector) || suggestions.length >= MAX_SUGGESTIONS) return;
    seen.add(selector);
    const count = countMatches(document, selector);
    if (count > 0) suggestions.push({ selector, count });
  };
  candidates.forEach(consider);
  if (suggestions.length === 0) consider(positionalPath(el, view));
  return suggestions;
}

// ---------------------------------------------------------------------------
// Element description and search
// ---------------------------------------------------------------------------

export function describeElement(el, document) {
  const rect = el.getBoundingClientRect();
  const ancestors = [];
  for (let a = el.parentElement; a && ancestors.length < 6 && !/^(body|html)$/.test(tagOf(a)); a = a.parentElement) {
    ancestors.push(elementLabel(a));
  }
  return {
    tag: tagOf(el),
    id: el.id || "",
    classes: stableClasses(el, 6),
    role: el.getAttribute("role") || "",
    ariaLabel: el.getAttribute("aria-label") || "",
    text: clip(collapse(el.textContent || ""), 200),
    rect: { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) },
    ancestors,
    selectors: suggestSelectors(el, document),
  };
}

/**
 * Find elements by visible text and/or selector. Text matches the smallest elements whose
 * own text (direct text nodes) contains the query, so ancestors do not all match.
 */
export function findElements(document, { text, selector, limit = 10 } = {}) {
  const max = Math.min(Math.max(Number(limit) || 10, 1), 200);
  const query = text ? collapse(text).toLowerCase() : "";
  let candidates;
  try {
    candidates = selector
      ? document.querySelectorAll(selector)
      : (document.body || document.documentElement).querySelectorAll("*");
  } catch (e) {
    throw new Error(`Invalid selector "${selector}": ${e.message}`);
  }

  const results = [];
  for (const el of candidates) {
    if (results.length >= max) break;
    if (el.closest(UI_SELECTOR)) continue;
    if (query) {
      if (el.closest(NON_CONTENT_SELECTOR) || !ownText(el).toLowerCase().includes(query) || !isRendered(el, document)) continue;
    }
    results.push(describeElement(el, document));
  }
  return results;
}
