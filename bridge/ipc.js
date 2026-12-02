// Local IPC between the native host (one per browser) and the processes that use it (MCP servers).
// Unix: a socket in a 0700 directory. Windows: a named pipe, announced by a small JSON file in the run dir.
// Messages are newline-delimited JSON. Clients must authenticate with the per-user token (see token.js).

import { chmodSync, lstatSync, mkdirSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { connect, createServer } from "node:net";
import { posix, win32 } from "node:path";
import { createInterface } from "node:readline";
import { defaultContext, endpointFor, runDir } from "./paths.js";

/** Creates the run dir (0700) and checks nobody else owns or can write to it. Throws when it is not private. */
export function ensureRunDir(ctx = defaultContext()) {
  const dir = runDir(ctx);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (ctx.platform === "win32") return dir; // %LOCALAPPDATA% is already private to the user
  const info = lstatSync(dir);
  if (!info.isDirectory()) throw new Error(`${dir} is not a directory`);
  if (ctx.uid !== null && info.uid !== ctx.uid) throw new Error(`${dir} belongs to another user`);
  if (info.mode & 0o077) chmodSync(dir, 0o700);
  return dir;
}

/** Calls `onMessage(object)` for each JSON line on `stream`. Lines that are not JSON objects are ignored. */
export function onJsonLines(stream, onMessage) {
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  lines.on("error", () => {}); // readline re-emits errors of its input (EPIPE, ECONNRESET); the socket's own handler deals with them
  lines.on("line", (line) => {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (message && typeof message === "object" && !Array.isArray(message)) onMessage(message);
  });
  return lines;
}

export function sendJson(socket, message) {
  if (socket.destroyed || !socket.writable) return false;
  socket.write(`${JSON.stringify(message)}\n`);
  return true;
}

/**
 * Starts listening for host `installId` run by `pid`. Resolves with `{ server, endpoint, close() }`;
 * `close` stops listening and removes what announced the endpoint (only if it is still ours).
 */
export async function listenHost(installId, pid, onConnection, ctx = defaultContext()) {
  ensureRunDir(ctx);
  const endpoint = endpointFor(installId, pid, ctx);
  const server = createServer(onConnection);
  server.on("error", () => {});
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(endpoint.path, () => {
      server.removeListener("error", reject);
      resolve();
    });
  });
  let identity = null;
  if (ctx.platform === "win32") {
    writeFileSync(endpoint.file, JSON.stringify({ installId, pid, pipe: endpoint.path }), { mode: 0o600 });
  } else {
    chmodSync(endpoint.file, 0o600);
    identity = statSync(endpoint.file).ino;
  }
  return {
    server,
    endpoint,
    close() {
      server.close();
      try {
        // Another host (same installId and pid) cannot exist, but never remove a file that is not ours.
        if (ctx.platform === "win32" || statSync(endpoint.file).ino === identity) unlinkSync(endpoint.file);
      } catch {}
    },
  };
}

/** Hosts announced in the run dir: `[{ installId, pid, path, file }]`. Missing dir means none. */
export function listEndpoints(ctx = defaultContext()) {
  const dir = runDir(ctx);
  let names;
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const found = [];
  for (const name of names) {
    const m = /^([0-9a-f]{16})-(\d+)\.(sock|json)$/.exec(name);
    if (!m) continue;
    const [, installId, pid, kind] = m;
    const file = (ctx.platform === "win32" ? win32 : posix).join(dir, name);
    if (ctx.platform === "win32") {
      if (kind !== "json") continue;
      try {
        const info = JSON.parse(readFileSync(file, "utf8"));
        if (typeof info.pipe === "string" && info.pipe.startsWith("\\\\.\\pipe\\")) found.push({ installId, pid: Number(pid), path: info.pipe, file });
      } catch {}
    } else if (kind === "sock") {
      found.push({ installId, pid: Number(pid), path: file, file });
    }
  }
  return found;
}

/** Whether a connection error means nobody is listening there any more. */
export const isStaleError = (err) => err?.code === "ECONNREFUSED" || err?.code === "ENOENT" || err?.code === "ENOTSOCK";

/**
 * Connects to a host and authenticates. Resolves with `{ socket, welcome }`. Rejects with an error that has
 * `.stale = true` when nothing listens at the endpoint (the caller may remove the leftover file).
 */
export function connectToHost(endpoint, { token, role = "mcp", lockTabId = null, timeoutMs = 3000, onMessage = () => {}, onClose = () => {} }) {
  return new Promise((resolve, reject) => {
    const socket = connect(endpoint.path);
    let welcomed = false;
    let failed = false;
    const fail = (err) => {
      if (welcomed || failed) return;
      failed = true;
      clearTimeout(timer);
      socket.destroy();
      err.stale = isStaleError(err);
      reject(err);
    };
    const timer = setTimeout(() => fail(new Error("timed out talking to the browser helper")), timeoutMs);
    socket.on("error", fail);
    socket.on("close", () => {
      fail(new Error("the browser helper closed the connection"));
      if (welcomed) onClose();
    });
    socket.once("connect", () => {
      onJsonLines(socket, (message) => {
        if (welcomed) return onMessage(message);
        if (message.type !== "welcome") return fail(new Error(message.message ?? "the browser helper refused the connection"));
        welcomed = true;
        clearTimeout(timer);
        resolve({ socket, welcome: message });
      });
      sendJson(socket, { type: "auth", token, role, ...(lockTabId !== null && { lockTabId }) });
    });
  });
}

/** Removes a leftover announcement of a host that is gone. */
export function removeEndpoint(endpoint) {
  try {
    unlinkSync(endpoint.file);
  } catch {}
}
