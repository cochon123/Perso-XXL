// Pairing secret helpers shared by the bridge (node) and the extension (browser).
// Both sides prove they hold the same random secret with HMAC-SHA256 over fresh nonces,
// so neither a stray browser extension nor a stray local process can impersonate the other.
// Uses Web Crypto, which exists in browsers and in Node 20+. See docs/ARCHITECTURE.md.

export const PAIR_CODE_PREFIX = "pxxl_";
const SECRET_BYTES = 32;
const NONCE_BYTES = 16;
const KEY_ID_LENGTH = 12;

const encoder = new TextEncoder();
const subtle = () => globalThis.crypto.subtle;

const toHex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
const fromHex = (hex) => Uint8Array.from(hex.match(/../g) ?? [], (pair) => parseInt(pair, 16));

export const randomHex = (bytes) => toHex(globalThis.crypto.getRandomValues(new Uint8Array(bytes)));
export const newSecret = () => randomHex(SECRET_BYTES);
export const newNonce = () => randomHex(NONCE_BYTES);

export const isSecret = (value) => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
export const isNonce = (value) => typeof value === "string" && /^[0-9a-f]{32,128}$/.test(value);

/** First 12 hex chars of SHA-256 over the secret's raw bytes. Safe to show and to send. */
export async function keyIdOf(secret) {
  const digest = await subtle().digest("SHA-256", fromHex(secret));
  return toHex(new Uint8Array(digest)).slice(0, KEY_ID_LENGTH);
}

async function hmacHex(secret, message) {
  const key = await subtle().importKey("raw", fromHex(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return toHex(new Uint8Array(await subtle().sign("HMAC", key, encoder.encode(message))));
}

/** Bridge's answer to the extension's hello nonce. */
export const bridgeProof = (secret, extensionNonce) => hmacHex(secret, `bridge:${extensionNonce}`);
/** Extension's answer to the bridge's hello nonce. */
export const extensionProof = (secret, bridgeNonce) => hmacHex(secret, `ext:${bridgeNonce}`);

/** Compares two strings without stopping at the first difference. */
export function safeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export const formatPairCode = (secret) => PAIR_CODE_PREFIX + secret;

/** The secret inside a pairing code (the `pxxl_` prefix is optional), or null. */
export function parsePairCode(code) {
  const text = String(code ?? "").trim();
  const secret = (text.startsWith(PAIR_CODE_PREFIX) ? text.slice(PAIR_CODE_PREFIX.length) : text).toLowerCase();
  return isSecret(secret) ? secret : null;
}
