// The per-user key for local IPC challenge-response authentication.

import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { closeSync, constants, fstatSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, normalize, parse, sep } from "node:path";
import { tokenFile } from "./paths.js";

export const nonce = () => randomBytes(32).toString("hex");
export const isNonce = (text) => typeof text === "string" && /^[0-9a-f]{64}$/.test(text);

/** Check components from the root down. A root-owned sticky directory such as /tmp is safe for user-owned entries. */
export function checkPrivateDir(dir, uid, { privateLeaf = false } = {}) {
  if (uid == null) return;
  if (!isAbsolute(dir)) throw new Error(`Expected an absolute directory path: ${dir}`);
  if (dir.split(sep).includes("..")) throw new Error(`Unexpected parent directory component: ${dir}`);
  if (process.platform === "darwin" && /^\/(tmp|var)(\/|$)/.test(dir)) dir = "/private" + dir;
  const root = parse(dir).root;
  const parts = normalize(dir).slice(root.length).split(sep).filter(Boolean);
  let path = root;
  for (const [index, part] of parts.entries()) {
    path = path === root ? root + part : path + sep + part;
    const info = lstatSync(path);
    const leaf = index === parts.length - 1;
    const sharedSticky = !leaf && info.uid === 0 && info.mode & 0o1000;
    if (!info.isDirectory() || (info.uid !== 0 && info.uid !== uid) || ((info.mode & 0o022) && !sharedSticky) ||
        (leaf && privateLeaf && (info.uid !== uid || info.mode & 0o077))) {
      throw new Error(`Unsafe Perso XXL directory: ${path}`);
    }
  }
}

function readToken(file, uid) {
  const descriptor = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const info = fstatSync(descriptor);
    if (!info.isFile() || info.size > 128 || (uid != null && (info.uid !== uid || info.mode & 0o077))) {
      throw new Error(`Unsafe Perso XXL token file: ${file}`);
    }
    const text = readFileSync(descriptor, "utf8").trim();
    if (!isNonce(text)) throw new Error(`Invalid Perso XXL token file: ${file}`);
    return text;
  } finally {
    closeSync(descriptor);
  }
}

export function readOrCreateToken(file = tokenFile(), { create = true } = {}) {
  const uid = process.getuid?.();
  if (create) mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  checkPrivateDir(dirname(file), uid);
  try {
    return readToken(file, uid);
  } catch (error) {
    if (!create || error.code !== "ENOENT") throw error;
  }
  const temp = `${file}.${nonce()}.tmp`;
  const token = nonce();
  writeFileSync(temp, `${token}\n`, { mode: 0o600, flag: "wx" });
  try {
    linkSync(temp, file);
    return token;
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    return readToken(file, uid);
  } finally {
    unlinkSync(temp);
  }
}

export function ipcProof(token, side, clientNonce, hostNonce, role, lockTabId) {
  if (!isNonce(token)) return null;
  const data = JSON.stringify(["perso-xxl", side, clientNonce, hostNonce, role, lockTabId]);
  return createHmac("sha256", token).update(data).digest("hex");
}

export function tokensMatch(presented, expected) {
  return isNonce(presented) && isNonce(expected) && timingSafeEqual(Buffer.from(presented, "hex"), Buffer.from(expected, "hex"));
}
