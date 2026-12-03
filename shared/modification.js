// Modification format v3: validation, normalization, scope matching and the
// CSS / URL / style-value sanitizers. See docs/ARCHITECTURE.md ("The modification
// format" and "Safety limits"). Pure module: no DOM, no node APIs.

export const LIMITS = Object.freeze({
  title: 80,
  request: 500,
  css: 50_000,
  rules: 50,
  regex: 200,
  html: 20_000,
  selector: 1000,
  text: 5000,
  attributeValue: 2000,
  styleValue: 1000,
  styleProps: 50,
  paths: 20,
  path: 200,
});

export const ACTIONS = Object.freeze(["hide", "style", "setText", "setAttribute", "insert", "move"]);
export const POSITIONS = Object.freeze(["before", "after", "prepend", "append"]);
export const ATTRIBUTE_ALLOW_LIST = Object.freeze([
  "title", "alt", "placeholder", "aria-label", "href", "src", "target", "rel", "class", "lang", "dir",
]);

// Elements setText / setAttribute must never touch: they run code, load resources, change the
// document's behaviour, or (style) would bypass the CSS sanitizer.
export const ACTIVE_TAGS = Object.freeze([
  "script", "style", "link", "meta", "base", "title", "iframe", "frame", "frameset", "object", "embed", "template", "noscript",
]);
// Inside <svg> / <math>, these can run scripts, embed HTML, or re-target resources.
export const ACTIVE_FOREIGN_TAGS = Object.freeze([
  "script", "style", "foreignobject", "use", "animate", "animatemotion", "animatetransform", "set", "annotation-xml",
]);
// setText replaces all children: not on form controls (it would change their value) or the document skeleton.
export const NO_SET_TEXT_TAGS = Object.freeze(["input", "textarea", "select", "option", "html", "head", "body"]);
export const TEXT_FOREIGN_TAGS = Object.freeze(["text", "tspan"]);
// `src` / `href` change what a page loads or links to; only plain media and link elements may carry them.
export const URL_ATTRIBUTE_TAGS = Object.freeze(["img", "a", "source", "picture"]);

// Fields each action understands, besides the common ones every rule may carry.
const COMMON_RULE_FIELDS = ["action", "selector", "containing", "matching", "closest"];
const ACTION_FIELDS = {
  hide: [],
  style: ["style"],
  setText: ["value"],
  setAttribute: ["name", "value"],
  insert: ["html", "position"],
  move: ["to", "position"],
};
const TOP_LEVEL_FIELDS = ["id", "title", "request", "scope", "css", "rules", "enabled", "createdAt", "updatedAt"];

const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const short = (s, n = 40) => (s.length > n ? `${s.slice(0, n)}…` : s);

// ---------------------------------------------------------------------------
// URLs
// ---------------------------------------------------------------------------

/**
 * Whether a URL may be used in an `href` or `src` attribute (or inserted HTML).
 * href: http(s), relative, or #fragment. src: https or data:image/.
 */
export function isSafeUrl(value, kind) {
  if (typeof value !== "string") return false;
  // Browsers ignore whitespace and control characters inside a URL; so do we, to defeat "java\tscript:".
  const url = value.replace(/[\u0000- \u007f-\u009f]/g, "");
  if (!url) return false;
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(url);
  if (kind === "href") return scheme ? /^https?$/i.test(scheme[1]) : true;
  if (kind === "src") return /^https:/i.test(url) || /^data:image\//i.test(url);
  return false;
}

// ---------------------------------------------------------------------------
// CSS
// ---------------------------------------------------------------------------

const DANGEROUS_CSS = [
  [/@import/i, "@import"],
  [/expression\s*\(/i, "expression()"],
  [/javascript\s*:/i, "javascript:"],
  [/vbscript\s*:/i, "vbscript:"],
  [/-moz-binding/i, "-moz-binding"],
  [/behavior\s*:/i, "behavior:"],
  [/<\/style/i, "</style"],
];

const decodeCssEscapes = (css) =>
  css.replace(/\\([0-9a-f]{1,6})\s?|\\([^\n])/gi, (_, hex, ch) => {
    if (!hex) return ch;
    const code = parseInt(hex, 16);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
  });

const isAllowedCssUrl = (url) => /^https:\/\//i.test(url.trim()) || /^data:image\//i.test(url.trim());

const withoutComments = (css) => decodeCssEscapes(css).replace(/\/\*[\s\S]*?\*\//g, "");

/** Whether a selector (or stylesheet) matches on attribute values or :has(), which can reveal page data. */
export function usesValueSelectors(css) {
  const text = withoutComments(css).replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/g, '""');
  return /\[[^\]]*=/.test(text) || /:has\(/i.test(text);
}

export const hasRemoteUrl = (css) => cssUrls(withoutComments(css)).some((url) => /^https:\/\//i.test(url.trim()));

export const EXFILTRATION_HINT =
  "a remote url(https://…) combined with attribute-value selectors ([x=…], [x^=…], …) or :has() can leak page data to that server; " +
  "put image backgrounds in a separate modification without attribute-value selectors or :has()";

/** Every url() / image-set() target in a piece of CSS text. */
function cssUrls(text) {
  const urls = [];
  for (const m of text.matchAll(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*))\s*\)/gi)) urls.push(m[1] ?? m[2] ?? m[3] ?? "");
  for (const set of text.matchAll(/image-set\(([^)]*)\)/gi)) {
    for (const m of set[1].matchAll(/(["'])(.*?)\1/g)) urls.push(m[2]);
  }
  return urls;
}

/** Problems found in a piece of CSS text (a whole stylesheet or one property value). */
function cssProblems(css) {
  const problems = [];
  const decoded = decodeCssEscapes(css);
  // Check with and without comments: a comment may hide or split a token.
  const views = [css, decoded, decoded.replace(/\/\*[\s\S]*?\*\//g, "")];
  for (const [pattern, label] of DANGEROUS_CSS) {
    if (views.some((v) => pattern.test(v))) problems.push(`${label} is not allowed`);
  }
  const text = views[2];
  for (const url of cssUrls(text)) {
    if (!isAllowedCssUrl(url)) problems.push(`url(${short(url.trim())}) is not allowed; url() may only use https: or data:image/ resources`);
  }
  return problems;
}

/** Validate a stylesheet. `css` is the trimmed input when ok, "" otherwise. */
export function sanitizeCss(css) {
  if (typeof css !== "string") return { ok: false, css: "", errors: ["css must be a string"] };
  const trimmed = css.trim();
  const errors = [];
  if (trimmed.length > LIMITS.css) errors.push(`css is ${trimmed.length} chars; the limit is ${LIMITS.css}`);
  errors.push(...cssProblems(trimmed));
  if (hasRemoteUrl(trimmed) && usesValueSelectors(trimmed)) errors.push(`this stylesheet has ${EXFILTRATION_HINT}`);
  return errors.length ? { ok: false, css: "", errors } : { ok: true, css: trimmed, errors };
}

/**
 * Clean one declaration value (for the `style` rule action or an inline style attribute).
 * Returns the value without any trailing `!important`, or null when it must be rejected.
 */
export function sanitizeStyleValue(prop, value) {
  if (typeof prop !== "string" || !/^(--[A-Za-z0-9_-]+|-?[a-z][a-z0-9-]*)$/i.test(prop.trim())) return null;
  if (/^(behavior|-moz-binding)$/i.test(prop.trim())) return null;
  if (typeof value === "number" && Number.isFinite(value)) value = String(value);
  if (typeof value !== "string") return null;
  const clean = value.trim().replace(/\s*!important$/i, "").trim();
  if (!clean || clean.length > LIMITS.styleValue) return null;
  // A value must not be able to end its declaration or open a block; ignore quoted strings and url() bodies.
  const skeleton = clean.replace(/url\([^)]*\)|"[^"]*"|'[^']*'/gi, '""');
  if (/[;{}<>]/.test(skeleton)) return null;
  return cssProblems(clean).length ? null : clean;
}

// ---------------------------------------------------------------------------
// Scope
// ---------------------------------------------------------------------------

const normalizeHost = (host) => host.trim().toLowerCase().replace(/\.$/, "");

/** `*.example.com` matches example.com and any subdomain; anything else must match exactly. */
export function hostMatches(scopeHost, hostname) {
  if (typeof scopeHost !== "string" || typeof hostname !== "string" || !hostname) return false;
  const scope = normalizeHost(scopeHost);
  const host = normalizeHost(hostname);
  if (scope.startsWith("*.")) {
    const base = scope.slice(2);
    return host === base || host.endsWith(`.${base}`);
  }
  return scope === host;
}

const globToRegExp = (glob) =>
  new RegExp(`^${glob.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`);

function locationOf(url) {
  if (typeof url === "string") {
    try {
      const { hostname, pathname, origin } = new URL(url);
      return { hostname, pathname, origin };
    } catch {
      return null;
    }
  }
  return url && typeof url.hostname === "string" ? url : null;
}

/** Does a modification scope `{host, paths?}` apply to this URL (string or {hostname, pathname})? */
export function scopeMatches(scope, url) {
  const loc = locationOf(url);
  if (!loc || !isPlainObject(scope) || !hostMatches(scope.host, loc.hostname)) return false;
  if (scope.origin && scope.origin !== loc.origin) return false;
  if (!Array.isArray(scope.paths) || scope.paths.length === 0) return true;
  const pathname = loc.pathname || "/";
  return scope.paths.some((glob) => typeof glob === "string" && globToRegExp(glob).test(pathname));
}

/** True for a string that can be a modification id as it is stored (no trimming, no coercion). */
export const isModificationId = (id) => typeof id === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(id);

export function newModificationId() {
  const chars = new Uint8Array(12);
  if (globalThis.crypto?.getRandomValues) globalThis.crypto.getRandomValues(chars);
  else for (let i = 0; i < chars.length; i++) chars[i] = Math.floor(Math.random() * 256);
  return `mod_${Array.from(chars, (n) => (n % 36).toString(36)).join("")}`;
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

/**
 * Read an optional/required string field. Returns the trimmed string, or undefined when
 * absent or invalid (pushing an error when invalid or when `missing` says it is required).
 */
function readString(obj, key, path, errors, { max, missing, allowEmpty = false } = {}) {
  const raw = obj[key];
  if (raw === undefined || raw === null) {
    if (missing) errors.push(missing);
    return undefined;
  }
  if (typeof raw !== "string") {
    errors.push(`${path} must be a string`);
    return undefined;
  }
  const value = raw.trim();
  if (!value && !allowEmpty) {
    if (missing) errors.push(missing);
    return undefined;
  }
  if (max && value.length > max) {
    errors.push(`${path} is ${value.length} chars; the limit is ${max}`);
    return undefined;
  }
  return value;
}

const HOST_PATTERN = /^(\*\.)?[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/;
const NON_STANDARD_SELECTOR = /:(contains|has-text|text|text-is)\(/i;

function readScope(input, errors) {
  if (!isPlainObject(input)) {
    errors.push("scope is required: an object like {\"host\":\"www.example.com\"} (optionally with \"paths\":[\"/feed/*\"])");
    return undefined;
  }
  const host = readString(input, "host", "scope.host", errors, {
    missing: "scope.host is required (a hostname such as \"www.example.com\" or \"*.example.com\")",
  });
  const scope = {};
  if (host !== undefined) {
    const normalized = normalizeHost(host);
    if (!HOST_PATTERN.test(normalized)) {
      errors.push(`scope.host "${short(host)}" must be a bare hostname like "www.example.com" or "*.example.com" (no scheme, port or path)`);
    } else {
      scope.host = normalized;
    }
  }
  if (input.paths !== undefined && input.paths !== null) {
    if (!Array.isArray(input.paths)) {
      errors.push("scope.paths must be an array of path globs like [\"/feed/*\"]");
    } else if (input.paths.length > LIMITS.paths) {
      errors.push(`scope.paths has ${input.paths.length} entries; the limit is ${LIMITS.paths}`);
    } else {
      const paths = [];
      input.paths.forEach((p, i) => {
        const path = typeof p === "string" ? p.trim() : "";
        if (!path.startsWith("/")) errors.push(`scope.paths[${i}] must be a path glob starting with "/" (got ${JSON.stringify(p)})`);
        else if (path.length > LIMITS.path) errors.push(`scope.paths[${i}] is ${path.length} chars; the limit is ${LIMITS.path}`);
        else paths.push(path);
      });
      if (paths.length) scope.paths = [...new Set(paths)];
    }
  }
  return scope;
}

const toKebabCase = (name) => (name.startsWith("--") ? name : name.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`));

function readStyleObject(rule, at, errors) {
  if (!isPlainObject(rule.style) || Object.keys(rule.style).length === 0) {
    errors.push(`${at}: action 'style' needs \`style\`, a non-empty object like {"color":"red"}`);
    return undefined;
  }
  const entries = Object.entries(rule.style);
  if (entries.length > LIMITS.styleProps) {
    errors.push(`${at}.style has ${entries.length} properties; the limit is ${LIMITS.styleProps}`);
    return undefined;
  }
  const style = {};
  for (const [name, raw] of entries) {
    const prop = toKebabCase(name.trim());
    const value = sanitizeStyleValue(prop, raw);
    if (value === null) errors.push(`${at}.style["${name}"]: invalid property name or unsafe/empty value ${JSON.stringify(raw)}`);
    else style[prop] = value;
  }
  return style;
}

function readSelector(rule, key, at, errors, missing) {
  const selector = readString(rule, key, `${at}.${key}`, errors, { max: LIMITS.selector, missing });
  if (selector && NON_STANDARD_SELECTOR.test(selector)) {
    errors.push(`${at}.${key} uses a non-standard selector (:contains/:has-text); use \`containing\` to filter by text and a plain CSS selector here`);
  }
  return selector;
}

/** Tag names a selector's subject compounds name explicitly (`div > script, p.x` gives script and p). */
function subjectTags(selector) {
  let flat = selector.replace(/\\./g, "").replace(/"[^"]*"|'[^']*'/g, '""').replace(/\[[^\]]*\]/g, "");
  for (let previous; previous !== flat; ) {
    previous = flat;
    flat = flat.replace(/\([^()]*\)/g, "");
  }
  return flat
    .split(",")
    .map((part) => /^[a-z][a-z0-9-]*/i.exec(part.trim().split(/[\s>+~]+/).pop())?.[0].toLowerCase())
    .filter(Boolean);
}

/** Reject selectors that obviously aim setText / setAttribute at elements they must never change. */
function checkRuleTarget(rule, name, at, errors) {
  const tags = subjectTags(rule.selector ?? "");
  const blocked = tags.find((t) => ACTIVE_TAGS.includes(t) || ACTIVE_FOREIGN_TAGS.includes(t) || (rule.action === "setText" && NO_SET_TEXT_TAGS.includes(t)));
  if (blocked) {
    errors.push(`${at}.selector targets <${blocked}>, which '${rule.action}' never changes (scripts, styles, frames, form controls and similar are off limits)`);
  } else if (rule.action === "setAttribute" && (name === "src" || name === "href")) {
    const other = tags.find((t) => !URL_ATTRIBUTE_TAGS.includes(t));
    if (other) errors.push(`${at}: \`${name}\` can only be set on ${URL_ATTRIBUTE_TAGS.join(", ")} elements, not <${other}>`);
  }
}

function validateRule(rule, index, errors, warnings) {
  const at = `rules[${index}]`;
  if (!isPlainObject(rule)) {
    errors.push(`${at} must be an object`);
    return undefined;
  }
  if (!ACTIONS.includes(rule.action)) {
    errors.push(`${at}: action must be one of ${ACTIONS.join(", ")} (got ${JSON.stringify(rule.action)})`);
    return undefined;
  }
  const action = rule.action;
  const out = { action };
  const before = errors.length;

  out.selector = readSelector(rule, "selector", at, errors, `${at}: action '${action}' needs \`selector\``);
  const containing = readString(rule, "containing", `${at}.containing`, errors, { max: LIMITS.selector });
  if (containing) out.containing = containing;
  const matching = readString(rule, "matching", `${at}.matching`, errors, { max: LIMITS.regex });
  if (matching) {
    try {
      new RegExp(matching, "i");
      out.matching = matching;
    } catch (e) {
      errors.push(`${at}.matching is not a valid regular expression: ${e.message}`);
    }
  }
  const closest = readSelector(rule, "closest", at, errors);
  if (closest) out.closest = closest;

  switch (action) {
    case "style":
      out.style = readStyleObject(rule, at, errors);
      if (out.style && Object.values(out.style).some(hasRemoteUrl) && usesValueSelectors(`${out.selector ?? ""} ${out.closest ?? ""}`)) {
        errors.push(`${at}: the selector uses attribute-value selectors or :has() and a style value has a remote url(); ${EXFILTRATION_HINT}`);
      }
      break;
    case "setText":
      if (typeof rule.value !== "string") errors.push(`${at}: action 'setText' needs \`value\` (the new text, a string)`);
      else if (rule.value.length > LIMITS.text) errors.push(`${at}.value is ${rule.value.length} chars; the limit is ${LIMITS.text}`);
      else out.value = rule.value;
      checkRuleTarget(rule, undefined, at, errors);
      break;
    case "setAttribute": {
      const name = readString(rule, "name", `${at}.name`, errors, { missing: `${at}: action 'setAttribute' needs \`name\`` })?.toLowerCase();
      if (name && !ATTRIBUTE_ALLOW_LIST.includes(name)) {
        errors.push(`${at}.name "${short(name)}" is not allowed; allowed attributes: ${ATTRIBUTE_ALLOW_LIST.join(", ")}`);
      } else if (name) {
        out.name = name;
      }
      checkRuleTarget(rule, name, at, errors);
      if (typeof rule.value !== "string") {
        errors.push(`${at}: action 'setAttribute' needs \`value\` (a string)`);
      } else if (rule.value.length > LIMITS.attributeValue) {
        errors.push(`${at}.value is ${rule.value.length} chars; the limit is ${LIMITS.attributeValue}`);
      } else if ((name === "href" || name === "src") && !isSafeUrl(rule.value, name)) {
        errors.push(name === "href"
          ? `${at}.value is not a safe href: use http(s), a relative path, or #fragment`
          : `${at}.value is not a safe src: use https: or data:image/…`);
      } else {
        out.value = rule.value;
      }
      break;
    }
    case "insert": {
      const html = readString(rule, "html", `${at}.html`, errors, { max: LIMITS.html, missing: `${at}: action 'insert' needs \`html\`` });
      if (html !== undefined) {
        out.html = html;
        if (/<\s*(script|iframe|object|embed|form)\b/i.test(html)) warnings.push(`${at}.html contains tags that are removed when inserted (script, iframe, object, embed, form)`);
      }
      break;
    }
    case "move":
      out.to = readSelector(rule, "to", at, errors, `${at}: action 'move' needs \`to\` (selector of the destination element)`);
      break;
  }
  if (action === "insert" || action === "move") {
    if (!POSITIONS.includes(rule.position)) {
      errors.push(`${at}: action '${action}' needs \`position\`, one of ${POSITIONS.join(", ")} (got ${JSON.stringify(rule.position)})`);
    } else {
      out.position = rule.position;
    }
  }

  const known = new Set([...COMMON_RULE_FIELDS, ...ACTION_FIELDS[action]]);
  const ignored = Object.keys(rule).filter((k) => !known.has(k));
  if (ignored.length) warnings.push(`${at}: ignored field(s) not used by action '${action}': ${ignored.join(", ")}`);
  return errors.length === before ? out : undefined;
}

/**
 * Validate and normalize a modification.
 * @returns {{ok:true, value:object, warnings:string[]} | {ok:false, errors:string[]}}
 */
export function validateModification(input) {
  if (!isPlainObject(input)) return { ok: false, errors: ["modification must be an object"] };
  const errors = [];
  const warnings = [];
  const value = {};

  if (input.id !== undefined) {
    if (typeof input.id === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(input.id.trim())) value.id = input.id.trim();
    else warnings.push("id ignored: must be a string of letters, digits, _ or - (max 64)");
  }
  const title = readString(input, "title", "title", errors, { max: LIMITS.title, missing: "title is required (a short outcome-style title such as \"Hide Shorts\")" });
  if (title !== undefined) value.title = title;
  const request = readString(input, "request", "request", errors, { max: LIMITS.request });
  if (request) value.request = request;
  const scope = readScope(input.scope, errors);
  if (scope) value.scope = scope;

  let css = "";
  if (input.css !== undefined && input.css !== null) {
    const result = sanitizeCss(input.css);
    if (!result.ok) errors.push(...result.errors.map((e) => `css: ${e}`));
    else css = result.css;
  }
  if (css) {
    value.css = css;
    if (NON_STANDARD_SELECTOR.test(css)) warnings.push("css uses :contains()/:has-text(), which browsers ignore; use a rule with `containing` instead");
  }

  let rules = [];
  if (input.rules !== undefined && input.rules !== null) {
    if (!Array.isArray(input.rules)) errors.push("rules must be an array");
    else if (input.rules.length > LIMITS.rules) errors.push(`rules has ${input.rules.length} entries; the limit is ${LIMITS.rules}`);
    else rules = input.rules.map((r, i) => validateRule(r, i, errors, warnings));
  }
  if (rules.length) value.rules = rules;
  if (!css && rules.length === 0 && errors.length === 0) {
    errors.push("nothing to apply: provide non-empty `css` and/or at least one entry in `rules`");
  }

  if (typeof input.enabled === "boolean") value.enabled = input.enabled;
  for (const key of ["createdAt", "updatedAt"]) {
    if (Number.isFinite(input[key])) value[key] = input[key];
  }
  const unknown = Object.keys(input).filter((k) => !TOP_LEVEL_FIELDS.includes(k));
  if (unknown.length) warnings.push(`ignored unknown field(s): ${unknown.join(", ")}`);

  return errors.length ? { ok: false, errors } : { ok: true, value, warnings };
}
