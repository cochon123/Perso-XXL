// WebSocket hub: the browser extension connects here; MCP calls and local-agent
// runs go out through it. See docs/ARCHITECTURE.md ("Bridge <-> extension protocol").

import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { WebSocketServer } from "ws";
import {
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

const NO_EXTENSION_HELP =
  "Perso XXL could not reach the browser extension. Make sure the Perso XXL extension is installed, " +
  "the browser is open, and try again (the extension reconnects to the bridge every 30 seconds).";

/**
 * Events: "extension" (ext), "disconnect" (ext), "agent_run" (msg, ext), "agent_cancel" (msg, ext).
 * An `ext` is { ws, info, lastActive } for an extension that completed the hello exchange.
 */
export class Hub extends EventEmitter {
  constructor({
    role,
    ports = PORTS,
    host = HOST,
    extensionWaitMs = EXTENSION_WAIT_MS,
    callTimeoutMs = CALL_TIMEOUT_MS,
    log = () => {},
  }) {
    super();
    Object.assign(this, { role, ports, host, extensionWaitMs, callTimeoutMs, log });
    this.port = null;
    this.extensions = new Set();
    this.pending = new Map(); // call id -> { resolve, reject, timer, ext }
    this.waiters = new Set(); // resolvers waiting for the first extension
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
    let ext = null;
    ws.on("message", (data) => {
      let msg;
      try {
        msg = JSON.parse(data.toString());
      } catch {
        return;
      }
      if (!msg || typeof msg !== "object") return;
      if (ext) ext.lastActive = Date.now();

      if (msg.type === MSG.HELLO) {
        ext = { ws, info: msg, lastActive: Date.now() };
        this.extensions.add(ext);
        this.#send(ws, {
          type: MSG.HELLO,
          protocol: PROTOCOL_VERSION,
          role: this.role,
          bridgeVersion: BRIDGE_VERSION,
          agents: detectAgents(),
        });
        this.log(`extension connected (${msg.browser ?? "unknown browser"} ${msg.extensionVersion ?? ""})`.trim());
        for (const wake of this.waiters) wake(ext);
        this.waiters.clear();
        this.emit("extension", ext);
      } else if (!ext) {
        // Ignore everything until the hello exchange is done.
      } else if (msg.type === MSG.RESULT) {
        this.#settle(msg.id, msg.result);
      } else if (msg.type === MSG.PING) {
        this.#send(ws, { type: MSG.PONG });
      } else if (msg.type === MSG.AGENT_RUN || msg.type === MSG.AGENT_CANCEL) {
        this.emit(msg.type, msg, ext);
      }
    });
    ws.on("close", () => {
      if (!ext) return;
      this.extensions.delete(ext);
      for (const [id, call] of this.pending) {
        if (call.ext === ext) this.#settle(id, undefined, new Error("The browser extension disconnected during the call."));
      }
      this.log("extension disconnected");
      this.emit("disconnect", ext);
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
   * With several extensions connected (e.g. Chrome and Firefox) we use the one that
   * was most recently active: that is the browser the user is most likely using.
   */
  async call(tool, args = {}) {
    const ext = this.#mostRecent() ?? (await this.#waitForExtension());
    if (!ext) throw new Error(NO_EXTENSION_HELP);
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
    for (const wake of this.waiters) wake(null);
    this.waiters.clear();
    if (!this.wss) return;
    for (const client of this.wss.clients) client.terminate();
    await new Promise((resolve) => this.wss.close(resolve));
    this.wss = null;
  }

  #mostRecent() {
    let best = null;
    for (const ext of this.extensions) if (!best || ext.lastActive > best.lastActive) best = ext;
    return best;
  }

  #waitForExtension() {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.waiters.delete(wake);
        resolve(null);
      }, this.extensionWaitMs);
      const wake = (ext) => {
        clearTimeout(timer);
        resolve(ext);
      };
      this.waiters.add(wake);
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
