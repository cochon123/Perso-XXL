// Removes anything key-shaped from text that gets saved to disk or printed.
const PATTERNS = [
  /\bsk-[A-Za-z0-9_-]{3,}/g, // sk-..., sk-or-v1-..., sk-ant-... (the key characters include dashes)
  /\b(?:api[_-]?key|token|secret|authorization|password)\b["']?\s*[:=]\s*["']?(?:Bearer\s+)?[^\s"',}]{6,}/gi,
  /\bnvapi-[A-Za-z0-9_-]{8,}/g,
  /\bAIza[0-9A-Za-z_-]{20,}/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/gi,
  /[A-Fa-f0-9]{32,}/g, // long hex (tokens, hashes)
  /[A-Za-z0-9+/_-]{60,}={0,2}/g, // long base64 / base64url runs
];

export function redact(text) {
  let out = String(text);
  for (const re of PATTERNS) out = out.replace(re, "[redacted]");
  return out;
}

/** Deep-redacts every string in a JSON-like value. */
export function redactDeep(value) {
  if (typeof value === "string") return redact(value);
  if (Array.isArray(value)) return value.map(redactDeep);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redactDeep(v)]));
  return value;
}
