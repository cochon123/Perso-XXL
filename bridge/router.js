// The MCP server's side of local IPC: finds the browsers that are running (one native host each), connects
// with the per-user token, and sends tool calls to one of them. A session sticks to one browser.
// See docs/ARCHITECTURE.md ("Choosing a browser").

import { randomUUID } from "node:crypto";
import { CALL_TIMEOUT_MS, EXTENSION_WAIT_MS, FEATURES, MSG, UPDATE_HELPER_HELP } from "../shared/protocol.js";
import { connectToHost, listEndpoints, removeEndpoint, sendJson } from "./ipc.js";
import { defaultContext, tokenFile } from "./paths.js";
import { readOrCreateToken } from "./token.js";

export const NO_BROWSER_HELP =
  "Perso XXL could not reach your browser. Open your browser with the Perso XXL extension installed. " +
  'If it is installed, run "npx -y github:cochon123/Perso-XXL setup" again, then reload the extension or restart the browser. ' +
  'If you have not installed the extension yet, get it from https://github.com/cochon123/Perso-XXL/releases/tag/v1.2.0.';

const PINNED_GONE_HELP = "The browser that started this chat is no longer connected. Start a new agent session to select a browser again.";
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
    token = () => readOrCreateToken(tokenFile(ctx)),
    pinInstallId = null,
    pinInstanceId = null,
    lockTabId = null,
    extensionWaitMs = EXTENSION_WAIT_MS,
    callTimeoutMs = CALL_TIMEOUT_MS + 5_000,
    pollMs = POLL_MS,
    log = () => {},
  } = {}) {
    Object.assign(this, { ctx, tokenSource: token, pinInstallId, pinInstanceId, lockTabId, extensionWaitMs, callTimeoutMs, pollMs, log });
    this.pinHost = null;
    this.hosts = new Map(); // endpoint file -> { endpoint, socket, welcome, lastActive, installId }
    this.connecting = new Map(); // endpoint file -> Promise
    this.pending = new Map(); // call id -> { resolve, reject, timer, host }
    this.closed = false;
  }

  /** Discover hosts. A call may stop waiting as soon as it has an eligible host. */
  async refresh({ deadline = Infinity, find } = {}) {
    if (this.closed) return;
    const endpoints = listEndpoints(this.ctx);
    const live = new Set(endpoints.map((e) => e.file));
    for (const [file, host] of this.hosts) if (!live.has(file)) host.socket.destroy();
    const attempts = new Set();
    for (const endpoint of endpoints) {
      if (this.hosts.has(endpoint.file) || (this.pinInstallId && endpoint.installId !== this.pinInstallId)) continue;
      let attempt = this.connecting.get(endpoint.file);
      if (!attempt) {
        attempt = this.#open(endpoint, Math.min(3000, Math.max(50, deadline - Date.now())))
          .finally(() => this.connecting.delete(endpoint.file));
        this.connecting.set(endpoint.file, attempt);
      }
      const result = attempt.then(() => ({ completed: result }));
      attempts.add(result);
    }
    // Resolving an attempt removes itself via a sentinel so Promise.race can wait on the remaining endpoints.
    const finish = async () => {
      while (attempts.size && !(find?.())) attempts.delete((await Promise.race(attempts)).completed);
    };
    if (deadline === Infinity) return finish();
    let timer;
    try {
      await Promise.race([finish(), new Promise((resolve) => (timer = setTimeout(resolve, Math.max(50, deadline - Date.now()))))]);
    } finally {
      clearTimeout(timer);
    }
  }

  async #open(endpoint, timeoutMs) {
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
        timeoutMs,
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
    if (!call || call.host !== host) return;
    this.#settle(message.id, message.result);
    host.lastActive = Date.now();
  }

  #onClose(file, host) {
    if (this.hosts.get(file) === host) this.hosts.delete(file);
    for (const [id, call] of this.pending) {
      if (call.host === host) this.#settle(id, undefined, new Error("The browser extension disconnected during the call."));
    }
  }

  /**
   * Runs a tool in the browser and resolves with its MCP-shaped result. Throws on transport problems.
   * Aborting `signal` rejects the call and tells the host to cancel it in the browser.
   */
  async call(tool, args = {}, { signal } = {}) {
    if (signal?.aborted) throw new Error("The call was cancelled.");
    const host = await this.#pickHost();
    if (!host) throw new Error(this.pinHost || this.pinInstallId ? PINNED_GONE_HELP : NO_BROWSER_HELP);
    if (signal?.aborted) throw new Error("The call was cancelled.");
    // A helper from before cancellation existed would ignore `cancel_call` and leave the approval open.
    if (tool === "save_javascript" && !host.welcome?.features?.includes(FEATURES.CANCEL)) throw new Error(UPDATE_HELPER_HELP);
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        if (!this.pending.has(id)) return;
        sendJson(host.socket, { type: MSG.CANCEL_CALL, id });
        this.#settle(id, undefined, new Error("The call was cancelled."));
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      const timer = setTimeout(
        () => this.#settle(id, undefined, new Error(`The browser did not answer ${tool} within ${this.callTimeoutMs / 1000}s.`)),
        this.callTimeoutMs,
      );
      this.pending.set(id, { resolve, reject, timer, host, cleanup: () => signal?.removeEventListener("abort", onAbort) });
      if (!sendJson(host.socket, { type: MSG.CALL, id, tool, args })) {
        this.#settle(id, undefined, new Error("The browser extension connection is closed."));
      }
    });
  }

  async #pickHost() {
    if (this.pinHost) return this.pinHost.socket.destroyed ? null : this.pinHost;
    const deadline = Date.now() + this.extensionWaitMs;
    // When an install id is supplied without an instance id, wait for all matching candidates to check for copies.
    const findEarly = this.pinInstallId && !this.pinInstanceId ? undefined : () => this.#mostRecent();
    do {
      await this.refresh({ deadline, find: findEarly });
      // A concurrent first call may already have chosen the session's host.
      if (this.pinHost) return this.pinHost.socket.destroyed ? null : this.pinHost;
      const host = this.#mostRecent();
      if (host) {
        this.pinHost = host;
        this.pinInstallId = host.installId;
        return host;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0 || this.closed) break;
      await new Promise((resolve) => setTimeout(resolve, Math.min(this.pollMs, remaining)));
    } while (!this.closed);
    return null;
  }

  #mostRecent() {
    const eligible = [...this.hosts.values()].filter((host) =>
      !host.socket.destroyed &&
      (!this.pinInstallId || host.installId === this.pinInstallId) &&
      (!this.pinInstanceId || host.welcome.instanceId === this.pinInstanceId),
    );
    if (this.pinInstallId && !this.pinInstanceId && eligible.length > 1) {
      throw new Error("More than one browser profile has this install ID. Close the extra profile or start a chat from the browser you want to use.");
    }
    return eligible.reduce((best, host) => (!best || host.lastActive > best.lastActive ? host : best), null);
  }

  #settle(id, result, error) {
    const call = this.pending.get(id);
    if (!call) return;
    this.pending.delete(id);
    clearTimeout(call.timer);
    call.cleanup?.();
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
