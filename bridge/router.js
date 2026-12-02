// The MCP server's side of local IPC: finds the browsers that are running (one native host each), connects
// with the per-user token, and sends tool calls to one of them. A session sticks to one browser.
// See docs/ARCHITECTURE.md ("Choosing a browser").

import { randomUUID } from "node:crypto";
import { CALL_TIMEOUT_MS, EXTENSION_WAIT_MS, MSG } from "../shared/protocol.js";
import { connectToHost, listEndpoints, removeEndpoint, sendJson } from "./ipc.js";
import { defaultContext } from "./paths.js";
import { readOrCreateToken } from "./token.js";

export const NO_BROWSER_HELP =
  "Perso XXL could not reach your browser. Open your browser with the Perso XXL extension installed. " +
  'If it is installed, run "npx -y github:cochon123/Perso-XXL setup" again, then reload the extension or restart the browser. ' +
  'If you have not installed the extension yet, get it from https://github.com/cochon123/Perso-XXL/releases/latest.';

const PINNED_GONE_HELP = "The browser that started this chat is no longer connected.";
const POLL_MS = 400;

export function extensionWaitFromEnv(env = process.env) {
  const raw = env.PERSO_XXL_EXTENSION_WAIT_MS;
  const ms = raw ? Number(raw) : NaN;
  return ms >= 0 ? ms : EXTENSION_WAIT_MS;
}

/**
 * Options: `pinInstallId` restricts the router to one browser (an agent run started from a panel); otherwise it
 * pins to the first browser that serves a call. `lockTabId` is announced to the host, which has the extension
 * confine every call to that tab. `token` (default: the per-user token file) is what hosts check.
 */
export class BrowserRouter {
  constructor({
    ctx = defaultContext(),
    token = () => readOrCreateToken(),
    pinInstallId = null,
    lockTabId = null,
    extensionWaitMs = EXTENSION_WAIT_MS,
    callTimeoutMs = CALL_TIMEOUT_MS + 5_000,
    pollMs = POLL_MS,
    log = () => {},
  } = {}) {
    Object.assign(this, { ctx, tokenSource: token, pinInstallId, lockTabId, extensionWaitMs, callTimeoutMs, pollMs, log });
    this.pinIsFixed = pinInstallId !== null;
    this.hosts = new Map(); // endpoint file -> { endpoint, socket, welcome, lastActive, installId }
    this.connecting = new Map(); // endpoint file -> Promise
    this.pending = new Map(); // call id -> { resolve, reject, timer, host }
    this.closed = false;
  }

  /** Looks for hosts in the run dir and connects to new ones. Leftovers of dead hosts are removed. */
  async refresh() {
    if (this.closed) return;
    const endpoints = listEndpoints(this.ctx);
    const live = new Set(endpoints.map((e) => e.file));
    for (const [file, host] of this.hosts) if (!live.has(file)) host.socket.destroy();
    await Promise.all(endpoints.filter((e) => !this.hosts.has(e.file)).map((e) => this.#connect(e)));
  }

  #connect(endpoint) {
    let attempt = this.connecting.get(endpoint.file);
    if (!attempt) {
      attempt = this.#open(endpoint).finally(() => this.connecting.delete(endpoint.file));
      this.connecting.set(endpoint.file, attempt);
    }
    return attempt;
  }

  async #open(endpoint) {
    let token;
    try {
      token = this.tokenSource();
    } catch (err) {
      this.log(`cannot read the token: ${err.message}`);
      return;
    }
    try {
      const host = { endpoint, installId: endpoint.installId, socket: null, welcome: null, lastActive: 0 };
      const { socket, welcome } = await connectToHost(endpoint, {
        token,
        role: "mcp",
        lockTabId: this.lockTabId,
        onMessage: (message) => this.#onMessage(host, message),
        onClose: () => this.#onClose(endpoint.file, host),
      });
      Object.assign(host, { socket, welcome, installId: welcome.installId ?? endpoint.installId, lastActive: welcome.lastActive ?? 0 });
      if (this.closed) return socket.destroy();
      this.hosts.set(endpoint.file, host);
      this.log(`connected to ${welcome.browser ?? "a browser"} (install ${host.installId})`);
    } catch (err) {
      if (err.stale) removeEndpoint(endpoint);
      else this.log(`could not use ${endpoint.path}: ${err.message}`);
    }
  }

  #onMessage(host, message) {
    if (message.type !== MSG.RESULT) return;
    const call = this.pending.get(message.id);
    if (!call) return;
    this.#settle(message.id, message.result);
    host.lastActive = Date.now();
  }

  #onClose(file, host) {
    if (this.hosts.get(file) === host) this.hosts.delete(file);
    for (const [id, call] of this.pending) {
      if (call.host === host) this.#settle(id, undefined, new Error("The browser extension disconnected during the call."));
    }
  }

  /** Runs a tool in the browser and resolves with its MCP-shaped result. Throws on transport problems. */
  async call(tool, args = {}) {
    const host = await this.#pickHost();
    if (!host) throw new Error(this.pinIsFixed ? PINNED_GONE_HELP : NO_BROWSER_HELP);
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => this.#settle(id, undefined, new Error(`The browser did not answer ${tool} within ${this.callTimeoutMs / 1000}s.`)),
        this.callTimeoutMs,
      );
      this.pending.set(id, { resolve, reject, timer, host });
      if (!sendJson(host.socket, { type: MSG.CALL, id, tool, args })) {
        this.#settle(id, undefined, new Error("The browser extension connection is closed."));
      }
    });
  }

  /** The pinned browser, waiting for it to come back; another one only if it stays gone for the whole wait. */
  async #pickHost() {
    if (this.pinInstallId === null) {
      const host = await this.#waitFor(() => this.#mostRecent());
      if (host) this.pinInstallId = host.installId;
      return host;
    }
    const pinned = this.pinInstallId;
    const host = await this.#waitFor(() => this.#mostRecent(pinned));
    if (host || this.pinIsFixed) return host;
    const fallback = this.#mostRecent();
    if (fallback) this.pinInstallId = fallback.installId;
    return fallback;
  }

  #mostRecent(installId) {
    let best = null;
    for (const host of this.hosts.values()) {
      if (installId !== undefined && host.installId !== installId) continue;
      if (!best || host.lastActive > best.lastActive) best = host;
    }
    return best;
  }

  /** Polls the run dir until `find()` returns a host or the wait is over. */
  async #waitFor(find) {
    const deadline = Date.now() + this.extensionWaitMs;
    for (;;) {
      const found = find();
      if (found || this.closed) return found;
      await this.refresh();
      const again = find();
      if (again) return again;
      if (Date.now() >= deadline) return null;
      await new Promise((resolve) => setTimeout(resolve, Math.min(this.pollMs, Math.max(0, deadline - Date.now()))));
    }
  }

  #settle(id, result, error) {
    const call = this.pending.get(id);
    if (!call) return;
    this.pending.delete(id);
    clearTimeout(call.timer);
    if (error) call.reject(error);
    else call.resolve(result);
  }

  close() {
    this.closed = true;
    for (const id of [...this.pending.keys()]) this.#settle(id, undefined, new Error("The Perso XXL server is shutting down."));
    for (const host of this.hosts.values()) host.socket.destroy();
    this.hosts.clear();
  }
}
