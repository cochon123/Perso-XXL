// Wire protocol between the local bridge (node) and the browser extension.
// Pure module: no DOM, no node APIs. See docs/ARCHITECTURE.md.

export const PROTOCOL_VERSION = 1;

export const PORT_FIRST = 47820;
export const PORT_LAST = 47829;
export const PORTS = Array.from({ length: PORT_LAST - PORT_FIRST + 1 }, (_, i) => PORT_FIRST + i);
export const HOST = "127.0.0.1";

export const PING_INTERVAL_MS = 20_000;
/** How long a bridge waits for an extension to connect before failing a tool call. */
export const EXTENSION_WAIT_MS = 40_000;
/** How long a bridge waits for one tool call result. */
export const CALL_TIMEOUT_MS = 60_000;
/** How long a bridge keeps a connection that has not completed the pairing handshake. */
export const AUTH_TIMEOUT_MS = 5_000;

export const ALLOWED_ORIGIN_PREFIXES = ["chrome-extension://", "moz-extension://"];

export function isAllowedOrigin(origin) {
  return typeof origin === "string" && ALLOWED_ORIGIN_PREFIXES.some((p) => origin.startsWith(p));
}

export const MSG = Object.freeze({
  HELLO: "hello",
  UNPAIRED: "unpaired",
  AUTH: "auth",
  CALL: "call",
  RESULT: "result",
  PING: "ping",
  PONG: "pong",
  RESCAN: "rescan",
  AGENT_RUN: "agent_run",
  AGENT_EVENT: "agent_event",
  AGENT_CANCEL: "agent_cancel",
});

/**
 * Optional abilities a bridge announces in its hello (`features`). A bridge from before a feature existed does not
 * list it, so the extension never sends it something it would silently drop.
 */
export const FEATURES = Object.freeze({ IMAGES: "images" });
export const BRIDGE_FEATURES = Object.freeze([FEATURES.IMAGES]);

export const LOCAL_AGENTS = ["claude", "codex"];
