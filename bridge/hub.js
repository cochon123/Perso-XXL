// WebSocket hub: the browser extension connects here; MCP calls and local-agent
// runs go out through it. See docs/ARCHITECTURE.md ("Bridge <-> extension protocol").

import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { WebSocketServer } from "ws";
import { isNonce, bridgeProof, extensionProof, newNonce, safeEqual } from "../shared/pairing.js";
import {
  BRIDGE_FEATURES,
  AUTH_TIMEOUT_MS,
  CALL_TIMEOUT_MS,
  EXTENSION_WAIT_MS,
  HOST,
  MSG,
  PING_INTERVAL_MS,
  PORTS,
  PROTOCOL_VERSION,
  isAllowedOrigin,
} from "../shared/protocol.js";
import { detectAgents } from "./local-agents.js";
import { findSecret } from "./pairing.js";

export const BRIDGE_VERSION = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8"),
).version;

/** Dev/test override, e.g. PERSO_XXL_PORTS=47900-47909. */
export function portsFromEnv(env = process.env) {
  const m = /^(\d+)-(\d+)$/.exec(env.PERSO_XXL_PORTS ?? "");
  if (!m) return PORTS;
  const [first, last] = [Number(m[1]), Number(m[2])];
  return Array.from({ length: last - first + 1 }, (_, i) => first + i);
}

export function extensionWaitFromEnv(env = process.env) {
  const raw = env.PERSO_XXL_EXTENSION_WAIT_MS;
  const ms = raw ? Number(raw) : NaN;
  return ms >= 0 ? ms : EXTENSION_WAIT_MS;
}

const PAIRING_STEPS =
  'Open the Perso XXL settings in your browser, go to "Use from your AI agent", copy the command there and run it once in a terminal.';

const NO_EXTENSION_HELP =
  "Perso XXL could not reach a paired browser extension. Make sure the browser is open with the Perso XXL extension installed " +
  `(it reconnects every 30 seconds). If you have not paired this computer with the browser yet: ${PAIRING_STEPS} Then try again.`;

const UNPAIRED_HELP =
  `A browser extension found this Perso XXL helper but is not paired with it. ${PAIRING_STEPS} Then try again.`;

const PINNED_GONE_HELP = "The browser that started this chat is no longer connected.";

/**
 * Events: "extension" (ext), "disconnect" (ext), "unpaired" (hello), "agent_run" (msg, ext), "agent_cancel" (msg, ext).
 * An `ext` is { ws, keyId, info, lastActive } for an extension that completed the pairing handshake;
 * nothing is sent to or accepted from a connection before that.
 *
 * Options: `lookupSecret(keyId)` finds a paired browser's secret (default: the pairing file, re-read on every hello);
 * `pinKeyId` restricts the hub to one browser (agent runs started from a panel); `lockTabId` is announced in
 * the hello so the extension confines this hub's calls to that tab.
 */
export class Hub extends EventEmitter {
  constructor({
    role,
    ports = PORTS,
    host = HOST,
    extensionWaitMs = EXTENSION_WAIT_MS,
    callTimeoutMs = CALL_TIMEOUT_MS,
    authTimeoutMs = AUTH_TIMEOUT_MS,
    lookupSecret = findSecret,
    pinKeyId = null,
    lockTabId = null,
    log = () => {},
  }) {
    super();
    Object.assign(this, { role, ports, host, extensionWaitMs, callTimeoutMs, authTimeoutMs, lookupSecret, lockTabId, log });
    this.port = null;
    this.extensions = new Set();
    this.pinKeyId = pinKeyId;
    this.pinIsFixed = pinKeyId !== null;
    this.sawUnpaired = false;
    this.pending = new Map(); // call id -> { resolve, reject, timer, ext }
    this.waiters = new Set(); // { match(ext), wake(ext | null) } for calls waiting for a browser
    this.wss = null;
    this.pingTimer = null;
  }

  /** Binds the first free port in `ports`. Rejects when all are busy. */
  async start() {
    for (const port of this.ports) {
      try {
        this.wss = await listen(port, this.host, (info, done) => {
          const ok = isAllowedOrigin(info.origin);
          if (!ok) this.log(`rejected connection with origin ${info.origin || "(none)"}`);
          done(ok, 403, "Forbidden origin");
        });
        this.port = port;
        break;
      } catch (err) {
        if (err.code !== "EADDRINUSE") throw err;
      }
    }
    if (!this.wss) throw new Error(`all ports ${this.ports[0]}-${this.ports.at(-1)} are busy`);

    this.wss.on("connection", (ws) => this.#onConnection(ws));
    this.pingTimer = setInterval(() => this.#broadcast({ type: MSG.PING }), PING_INTERVAL_MS);
    this.pingTimer.unref();
    return this.port;
  }

  #onConnection(ws) {
    let session = null; // set by the hello; `ext` is the same object once authenticated
    let authenticated = false;
    const authTimer = setTimeout(() => {
      if (!authenticated) ws.terminate();
    }, this.authTimeoutMs);
    authTimer.unref();

    const onHello = async (msg) => {
      if (session) return;
      if (typeof msg.protocol !== "number" || typeof msg.keyId !== "string" || !isNonce(msg.nonce)) return ws.close();
      const secret = this.lookupSecret(msg.keyId);
      if (!secret) {
        this.sawUnpaired = true;
        this.log(`rejected an extension that is not paired (key ${msg.keyId.slice(0, 12)})`);
        this.#send(ws, { type: MSG.UNPAIRED });
        this.emit("unpaired", msg);
        return ws.close();
      }
      session = { ws, keyId: msg.keyId, secret, bridgeNonce: newNonce(), info: msg, lastActive: Date.now() };
      this.#send(ws, {
        type: MSG.HELLO,
        protocol: PROTOCOL_VERSION,
        role: this.role,
        bridgeVersion: BRIDGE_VERSION,
        agents: detectAgents(),
        features: BRIDGE_FEATURES,
        ...(this.lockTabId !== null && { lockTabId: this.lockTabId }),
        proof: await bridgeProof(secret, msg.nonce),
        nonce: session.bridgeNonce,
      });
    };

    const onAuth = async (msg) => {
      if (!session || authenticated) return;
      if (!safeEqual(msg.proof, await extensionProof(session.secret, session.bridgeNonce))) {
        this.log("rejected an extension that failed the pairing handshake");
        return ws.terminate();
      }
      authenticated = true;
      clearTimeout(authTimer);
      this.extensions.add(session);
      this.log(`extension connected (${session.info.browser ?? "unknown browser"} ${session.info.extensionVersion ?? ""})`.trim());
      for (const waiter of [...this.waiters]) {
        if (!waiter.match(session)) continue;
        this.waiters.delete(waiter);
        waiter.wake(session);
      }
      this.emit("extension", session);
    };

    const onMessage = async (msg) => {
      if (msg.type === MSG.HELLO) return onHello(msg);
      if (msg.type === MSG.AUTH) return onAuth(msg);
      if (!authenticated) return; // nothing else is honored before the handshake is complete
      session.lastActive = Date.now();
      if (msg.type === MSG.RESULT) this.#settle(msg.id, msg.result);
      else if (msg.type === MSG.PING) this.#send(ws, { type: MSG.PONG });
      else if (msg.type === MSG.AGENT_RUN || msg.type === MSG.AGENT_CANCEL) this.emit(msg.type, msg, session);
    };

    // Messages are handled one at a time: the handshake steps await Web Crypto.
    let queue = Promise.resolve();
    ws.on("message", (data) => {
      let msg;
      try {
        msg = JSON.parse(data.toString());
      } catch {
        return;
      }
      if (!msg || typeof msg !== "object") return;
      queue = queue.then(() => onMessage(msg)).catch((err) => this.log(`message error: ${err.message}`));
    });
    ws.on("close", () => {
      clearTimeout(authTimer);
      if (!authenticated) return;
      this.extensions.delete(session);
      for (const [id, call] of this.pending) {
        if (call.ext === session) this.#settle(id, undefined, new Error("The browser extension disconnected during the call."));
      }
      this.log("extension disconnected");
      this.emit("disconnect", session);
    });
    ws.on("error", () => {});
  }

  /** Sends a message to one extension (agent events). Returns false if its socket is closed. */
  sendTo(ext, msg) {
    return this.#send(ext.ws, msg);
  }

  /** Tells every connected extension that a new bridge port may have appeared. */
  broadcastRescan() {
    this.#broadcast({ type: MSG.RESCAN });
  }

  /**
   * Runs a tool in the browser and resolves with its MCP-shaped result.
   * Throws on transport problems (no extension, timeout, disconnect).
   * The hub sticks to one browser (by pairing key): the one pinned up front, otherwise the first that
   * served a call, so Chrome and Firefox never answer alternate calls of one session.
   */
  async call(tool, args = {}) {
    const ext = await this.#pickExtension();
    if (!ext) throw new Error(this.pinIsFixed ? PINNED_GONE_HELP : this.sawUnpaired ? UNPAIRED_HELP : NO_EXTENSION_HELP);
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => this.#settle(id, undefined, new Error(`The browser did not answer ${tool} within ${this.callTimeoutMs / 1000}s.`)),
        this.callTimeoutMs,
      );
      this.pending.set(id, { resolve, reject, timer, ext });
      if (!this.#send(ext.ws, { type: MSG.CALL, id, tool, args })) {
        this.#settle(id, undefined, new Error("The browser extension connection is closed."));
      }
    });
  }

  async close() {
    clearInterval(this.pingTimer);
    for (const id of [...this.pending.keys()]) this.#settle(id, undefined, new Error("Bridge is shutting down."));
    for (const waiter of this.waiters) waiter.wake(null);
    this.waiters.clear();
    if (!this.wss) return;
    for (const client of this.wss.clients) client.terminate();
    await new Promise((resolve) => this.wss.close(resolve));
    this.wss = null;
  }

  /** The pinned browser, waiting for it to come back; another one only if it stays gone for the whole wait. */
  async #pickExtension() {
    if (this.pinKeyId === null) {
      const ext = this.#mostRecent() ?? (await this.#waitFor(() => true));
      if (ext) this.pinKeyId = ext.keyId;
      return ext;
    }
    const pinned = this.pinKeyId;
    const ext = this.#mostRecent(pinned) ?? (await this.#waitFor((candidate) => candidate.keyId === pinned));
    if (ext || this.pinIsFixed) return ext;
    const fallback = this.#mostRecent();
    if (fallback) this.pinKeyId = fallback.keyId;
    return fallback;
  }

  #mostRecent(keyId) {
    let best = null;
    for (const ext of this.extensions) {
      if (keyId !== undefined && ext.keyId !== keyId) continue;
      if (!best || ext.lastActive > best.lastActive) best = ext;
    }
    return best;
  }

  #waitFor(match) {
    return new Promise((resolve) => {
      const waiter = {
        match,
        wake: (ext) => {
          clearTimeout(timer);
          resolve(ext);
        },
      };
      const timer = setTimeout(() => {
        this.waiters.delete(waiter);
        resolve(null);
      }, this.extensionWaitMs);
      this.waiters.add(waiter);
    });
  }

  #settle(id, result, error) {
    const call = this.pending.get(id);
    if (!call) return;
    this.pending.delete(id);
    clearTimeout(call.timer);
    if (error) call.reject(error);
    else call.resolve(result);
  }

  #send(ws, msg) {
    if (ws.readyState !== ws.OPEN) return false;
    ws.send(JSON.stringify(msg));
    return true;
  }

  #broadcast(msg) {
    for (const ext of this.extensions) this.#send(ext.ws, msg);
  }
}

function listen(port, host, verifyClient) {
  return new Promise((resolve, reject) => {
    const wss = new WebSocketServer({ port, host, verifyClient });
    wss.once("listening", () => {
      wss.removeListener("error", reject);
      wss.on("error", () => {});
      resolve(wss);
    });
    wss.once("error", reject);
  });
}
