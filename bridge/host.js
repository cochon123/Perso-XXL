// The native messaging host: what the browser launches (`cli.js host`). It speaks native messaging framing on
// stdio to the extension and serves local IPC clients (MCP servers) that want to use that browser.
// See docs/ARCHITECTURE.md ("Processes").

import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { FrameDecoder, FrameTooLargeError, encodeFrame } from "./framing.js";
import { listenHost, onJsonLines, sendJson } from "./ipc.js";
import { INSTALL_ID_PATTERN, defaultContext } from "./paths.js";
import { ipcProof, isNonce, nonce, tokensMatch } from "./token.js";
import { BRIDGE_VERSION } from "./version.js";
import {
  AUTH_TIMEOUT_MS,
  BRIDGE_FEATURES,
  CALL_TIMEOUT_MS,
  CHROME_EXTENSION_IDS,
  FEATURES,
  FIREFOX_EXTENSION_ID,
  MAX_FROM_EXTENSION_BYTES,
  MAX_TO_EXTENSION_BYTES,
  MSG,
  PROTOCOL_VERSION,
  UPDATE_AGENT_HELP,
} from "../shared/protocol.js";

const TRUNCATED_NOTE = "\n[…truncated: too long for the browser]";

/**
 * Whether the browser started us for our extension. Chrome passes `chrome-extension://<id>/` (Windows also
 * `--parent-window=<n>`); Firefox passes the host manifest path and then the extension id.
 */
export function isTrustedCaller(args, { chromeIds = CHROME_EXTENSION_IDS, firefoxId = FIREFOX_EXTENSION_ID } = {}) {
  return args.some((arg) => arg === firefoxId || chromeIds.some((id) => arg === `chrome-extension://${id}/`));
}

/**
 * Events: "agent_run" (msg, ext), "agent_cancel" (msg, ext), "disconnect" (ext), "close".
 * `ext` is `{ installId, browser, extensionVersion }` once the extension has said hello.
 */
export class NativeHost extends EventEmitter {
  constructor({
    input,
    output,
    token,
    ctx = defaultContext(),
    detectAgents = () => [],
    callTimeoutMs = CALL_TIMEOUT_MS,
    authTimeoutMs = AUTH_TIMEOUT_MS,
    pid = process.pid,
    log = () => {},
  }) {
    super();
    Object.assign(this, { input, output, token, ctx, detectAgents, callTimeoutMs, authTimeoutMs, pid, log });
    this.ext = null;
    this.listener = null;
    this.clients = new Set();
    this.pending = new Map(); // host call id -> { client, id, timer }
    this.nextCallId = 1;
    this.lastActive = Date.now();
    this.closed = false;
    this.decoder = new FrameDecoder({ maxBytes: MAX_FROM_EXTENSION_BYTES });
  }

  start() {
    this.input.on("data", (chunk) => {
      let messages;
      try {
        messages = this.decoder.push(chunk);
      } catch (err) {
        this.log(`bad native message: ${err.message}`);
        return this.close();
      }
      for (const message of messages) this.#fromExtension(message).catch((err) => this.log(`error: ${err.stack ?? err}`));
    });
    this.input.on("end", () => this.close());
    this.input.on("close", () => this.close());
    this.input.on("error", () => this.close());
    this.output.on?.("error", () => this.close());
    return this;
  }

  // ------------------------------------------------------------------ extension side

  async #fromExtension(message) {
    if (this.closed || !message || typeof message !== "object") return;
    if (message.type === MSG.HELLO) return this.#hello(message);
    if (!this.ext || !this.listener) return;
    switch (message.type) {
      case MSG.AGENTS:
        return this.#sendExt({ type: MSG.AGENTS, agents: this.detectAgents() });
      case MSG.RESULT: {
        const call = this.pending.get(message.id);
        if (!call) return;
        this.pending.delete(message.id);
        clearTimeout(call.timer);
        this.lastActive = Date.now();
        sendJson(call.client.socket, { type: MSG.RESULT, id: call.id, result: message.result });
        return;
      }
      case MSG.AGENT_RUN:
      case MSG.AGENT_CANCEL:
        this.lastActive = Date.now();
        this.emit(message.type, message, this.ext);
        return;
    }
  }

  async #hello(message) {
    if (this.ext) return;
    if (message.protocol !== PROTOCOL_VERSION) {
      this.#sendExt({
        type: MSG.ERROR,
        message: `The Perso XXL helper speaks protocol ${PROTOCOL_VERSION} but the extension speaks ${message.protocol}. Update both: run "npx -y github:cochon123/Perso-XXL setup" and update the extension.`,
      });
      return;
    }
    if (typeof message.installId !== "string" || !INSTALL_ID_PATTERN.test(message.installId)) {
      this.#sendExt({ type: MSG.ERROR, message: "The extension sent an invalid install id." });
      return;
    }
    this.ext = {
      installId: message.installId,
      instanceId: randomUUID(),
      browser: typeof message.browser === "string" ? message.browser : "unknown",
      extensionVersion: typeof message.extensionVersion === "string" ? message.extensionVersion : "",
    };
    try {
      this.listener = await listenHost(this.ext.installId, this.pid, (socket) => this.#onClient(socket), this.ctx);
    } catch (err) {
      this.log(`could not listen for agents: ${err.message}`);
      this.#sendExt({ type: MSG.ERROR, message: `The helper could not open its local socket: ${err.message}` });
      this.ext = null;
      return;
    }
    if (this.closed) return this.listener.close();
    this.#sendExt({ type: MSG.HELLO, protocol: PROTOCOL_VERSION, hostVersion: BRIDGE_VERSION, features: BRIDGE_FEATURES, agents: this.detectAgents() });
    this.log(`extension connected (${this.ext.browser} ${this.ext.extensionVersion}, install ${this.ext.installId})`);
  }

  /**
   * Sends a native message to the extension. Returns false if it cannot be delivered, including when it would
   * exceed the 1 MB limit browsers put on host -> extension messages (`onTooLarge` may substitute a smaller one).
   */
  #sendExt(message, onTooLarge) {
    if (this.closed || this.output.destroyed) return false;
    let frame;
    try {
      frame = encodeFrame(message, MAX_TO_EXTENSION_BYTES);
    } catch (err) {
      if (!(err instanceof FrameTooLargeError)) throw err;
      const smaller = onTooLarge?.(err);
      if (smaller) return this.#sendExt(smaller);
      this.log(`dropped a ${message.type} message: ${err.message}`);
      return false;
    }
    this.output.write(frame);
    return true;
  }

  /** Lets local agents report events (agent_event) back to the extension; over-long text is truncated. */
  sendTo(_ext, message) {
    return this.#sendExt(message, (err) => {
      const field = message.event?.kind === "error" ? "message" : "text";
      const text = message.event?.[field];
      if (typeof text !== "string") return null;
      // Characters are at most 4 bytes in UTF-8: shrink in proportion to the overshoot, with a margin.
      const keep = Math.max(1000, Math.floor(text.length * (MAX_TO_EXTENSION_BYTES / err.size) * 0.8) - TRUNCATED_NOTE.length);
      return { ...message, event: { ...message.event, [field]: text.slice(0, keep) + TRUNCATED_NOTE } };
    });
  }

  // ------------------------------------------------------------------ IPC clients

  #onClient(socket) {
    if (this.clients.size >= 64) return socket.destroy();
    const client = { socket, authenticated: false, role: "mcp", lockTabId: null, expected: null, features: [] };
    this.clients.add(client);
    const timer = setTimeout(() => socket.destroy(), this.authTimeoutMs);
    timer.unref();
    socket.on("error", () => {});
    socket.on("close", () => {
      clearTimeout(timer);
      this.clients.delete(client);
      for (const [id, call] of this.pending) {
        if (call.client !== client) continue;
        clearTimeout(call.timer);
        this.pending.delete(id);
        if (call.tool === "save_javascript") this.#sendExt({ type: MSG.CANCEL_CALL, id });
      }
    });
    onJsonLines(socket, (message) => {
      if (!client.authenticated) return this.#authenticate(client, message, timer);
      if (message.type === MSG.CALL && client.role === "mcp") this.#clientCall(client, message);
      if (message.type === MSG.CANCEL_CALL && client.role === "mcp") this.#clientCancel(client, message);
      if (message.type === "shutdown" && client.role === "uninstall") {
        this.listener?.close();
        this.listener = null;
        socket.end(JSON.stringify({ type: "stopped" }) + "\n", () => this.close());
        for (const other of this.clients) if (other !== client) other.socket.destroy();
      }
    });
  }

  #authenticate(client, message, timer) {
    if (!client.expected && message.type === "challenge" && isNonce(message.nonce) &&
        (message.role === "mcp" || message.role === "uninstall") &&
        (message.lockTabId === null || Number.isInteger(message.lockTabId))) {
      const hostNonce = nonce();
      client.role = message.role;
      client.lockTabId = message.lockTabId;
      client.features = Array.isArray(message.features) ? message.features : [];
      client.expected = ipcProof(this.token, "client", message.nonce, hostNonce, client.role, client.lockTabId);
      sendJson(client.socket, {
        type: "challenge",
        nonce: hostNonce,
        proof: ipcProof(this.token, "host", message.nonce, hostNonce, client.role, client.lockTabId),
      });
      return;
    }
    if (message.type !== MSG.AUTH || !tokensMatch(message.proof, client.expected)) {
      this.log("rejected a local client with an invalid proof");
      client.socket.end(JSON.stringify({ type: MSG.ERROR, message: "Unauthorized." }) + "\n");
      return;
    }
    clearTimeout(timer);
    client.authenticated = true;
    client.expected = null;
    sendJson(client.socket, {
      type: MSG.WELCOME,
      features: BRIDGE_FEATURES,
      protocol: PROTOCOL_VERSION,
      hostVersion: BRIDGE_VERSION,
      pid: this.pid,
      ...this.ext,
      agents: this.detectAgents(),
      lastActive: this.lastActive,
    });
  }

  /** The client gave up on call `message.id`: stop waiting and, for calls that can hold a prompt, tell the browser. */
  #clientCancel(client, message) {
    for (const [hostId, call] of this.pending) {
      if (call.client !== client || call.id !== message.id) continue;
      clearTimeout(call.timer);
      this.pending.delete(hostId);
      if (call.tool === "save_javascript") this.#sendExt({ type: MSG.CANCEL_CALL, id: hostId });
    }
  }

  #clientCall(client, message) {
    const { id, tool, args } = message;
    const reply = (result) => sendJson(client.socket, { type: MSG.RESULT, id, result });
    const fail = (text) => reply({ isError: true, content: [{ type: "text", text }] });
    if (typeof id !== "string" || typeof tool !== "string") return;
    if (!this.ext) return fail("The browser extension has not connected yet.");
    // An MCP server from before cancellation existed would never tell us the agent gave up on an open approval.
    if (tool === "save_javascript" && !client.features.includes(FEATURES.CANCEL)) return fail(UPDATE_AGENT_HELP);
    const hostId = String(this.nextCallId++);
    const call = { type: MSG.CALL, id: hostId, tool, args: args ?? {}, ...(client.lockTabId !== null && { lockTabId: client.lockTabId }) };
    const timer = setTimeout(() => {
      this.pending.delete(hostId);
      if (tool === "save_javascript") this.#sendExt({ type: MSG.CANCEL_CALL, id: hostId });
      fail(`The browser did not answer ${tool} within ${this.callTimeoutMs / 1000}s.`);
    }, this.callTimeoutMs);
    timer.unref();
    // Registered before sending: the answer may arrive before `#sendExt` returns.
    this.pending.set(hostId, { client, id, timer, tool });
    if (!this.#sendExt(call, () => null)) {
      clearTimeout(timer);
      this.pending.delete(hostId);
      fail(
        this.closed
          ? "The browser extension disconnected."
          : "This request is too large for the browser to receive (limit about 1 MB). Send less content at once.",
      );
    }
  }

  // ------------------------------------------------------------------ shutdown

  close() {
    if (this.closed) return;
    this.closed = true;
    for (const call of this.pending.values()) clearTimeout(call.timer);
    for (const client of this.clients) client.socket.destroy();
    this.pending.clear();
    this.listener?.close();
    if (this.ext) this.emit("disconnect", this.ext);
    this.emit("close");
  }
}
