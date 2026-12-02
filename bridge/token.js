// The per-user token every IPC client presents to a host. It lives in a 0600 file in the user's config dir,
// created on first use by whichever process needs it first (host or MCP server). See docs/ARCHITECTURE.md.

import { randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, linkSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { tokenFile } from "./paths.js";

const TOKEN_PATTERN = /^[0-9a-f]{64}$/;

function readToken(file) {
  try {
    const text = readFileSync(file, "utf8").trim();
    return TOKEN_PATTERN.test(text) ? text : null;
  } catch {
    return null;
  }
}

/**
 * The token in `file`, created if missing. Creation is atomic (write a private temp file, then hard-link it into
 * place, which fails if another process got there first), so a reader never sees a half-written token.
 */
export function readOrCreateToken(file = tokenFile()) {
  const existing = readToken(file);
  if (existing) return existing;
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  const token = randomBytes(32).toString("hex");
  writeFileSync(temp, `${token}\n`, { mode: 0o600 });
  try {
    chmodSync(temp, 0o600);
    linkSync(temp, file);
    return token;
  } catch (err) {
    if (err.code !== "EEXIST") throw err;
    // Somebody else won. A pre-existing but malformed file is replaced.
    const winner = readToken(file);
    if (winner) return winner;
    unlinkSync(file);
    linkSync(temp, file);
    return token;
  } finally {
    try {
      unlinkSync(temp);
    } catch {}
  }
}

/** Constant-time comparison of a presented token with the real one. */
export function tokensMatch(presented, expected) {
  if (typeof presented !== "string" || typeof expected !== "string") return false;
  const a = Buffer.from(presented);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}
