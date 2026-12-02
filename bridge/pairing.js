// The bridge's side of pairing: secrets for the browsers (profiles) this computer trusts,
// kept in a user-only file. See docs/ARCHITECTURE.md ("Pairing").

import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { isSecret, keyIdOf, parsePairCode } from "../shared/pairing.js";

/**
 * `PERSO_XXL_PAIRING_FILE` wins (agent-launched child bridges get it from their parent);
 * otherwise `$XDG_CONFIG_HOME/perso-xxl/pairing.json`, or `%APPDATA%\perso-xxl\pairing.json` on Windows.
 */
export function pairingFilePath(env = process.env, platform = process.platform) {
  if (env.PERSO_XXL_PAIRING_FILE) return env.PERSO_XXL_PAIRING_FILE;
  const base =
    platform === "win32"
      ? env.APPDATA || join(homedir(), "AppData", "Roaming")
      : env.XDG_CONFIG_HOME || join(homedir(), ".config");
  return join(base, "perso-xxl", "pairing.json");
}

/** `{ [keyId]: { secret, label, createdAt } }`. Missing or unreadable file means no pairings. */
export function readPairings(file = pairingFilePath()) {
  let stored;
  try {
    stored = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return {};
  }
  const entries = Object.entries(stored?.pairings ?? {}).filter(([, entry]) => isSecret(entry?.secret));
  return Object.fromEntries(entries);
}

export const findSecret = (keyId, file = pairingFilePath()) => readPairings(file)[keyId]?.secret ?? null;

/**
 * Stores the secret from a pairing code. Pairing the same browser again only updates its label.
 * Throws when the code is malformed.
 */
export async function addPairing(code, { label, file = pairingFilePath() } = {}) {
  const secret = parsePairCode(code);
  if (!secret) throw new Error('That does not look like a pairing code. Copy the whole command from the extension settings, under "Use from your AI agent".');
  const keyId = await keyIdOf(secret);
  const pairings = readPairings(file);
  const known = keyId in pairings;
  pairings[keyId] = {
    secret,
    label: label?.trim() || pairings[keyId]?.label || `Browser ${keyId}`,
    createdAt: pairings[keyId]?.createdAt ?? Date.now(),
  };
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  // Write then rename, so a crash never leaves a half-written secrets file.
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify({ version: 1, pairings }, null, 2), { mode: 0o600 });
  chmodSync(temp, 0o600);
  renameSync(temp, file);
  return { keyId, label: pairings[keyId].label, updated: known, file };
}
