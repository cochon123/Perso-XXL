// Wire protocol between the browser extension and its native messaging host (the helper), and between the
// helper and the MCP servers agents launch. Pure module: no DOM, no node APIs. See docs/ARCHITECTURE.md.

export const PROTOCOL_VERSION = 2;

/** Native messaging host name: the manifest file name and what `runtime.connectNative` is given. */
export const HOST_NAME = "io.github.cochon123.perso_xxl";

/**
 * Extension ids the browser may run the host for. The Chrome id is derived from the public `key` in
 * extension/manifest.json (tests/native-install.test.js checks that they match).
 */
export const CHROME_EXTENSION_IDS = ["ehdapacolgofnacdlpiiempklfpjmoop"];
export const FIREFOX_EXTENSION_ID = "perso-xxl@cochon123.github.io";

/** Browsers refuse a host -> extension native message over 1 MiB. We stay well under it. */
export const MAX_TO_EXTENSION_BYTES = 1_000_000;
/** Largest extension -> host message the helper accepts (browsers allow up to 4 GiB). */
export const MAX_FROM_EXTENSION_BYTES = 64 * 1024 * 1024;

/** How long an MCP server waits for a browser to appear before failing a tool call. */
export const EXTENSION_WAIT_MS = 40_000;
/** How long an MCP server waits for one tool call result. */
export const CALL_TIMEOUT_MS = 60_000;
/** How long the helper keeps an IPC connection that has not presented the token. */
export const AUTH_TIMEOUT_MS = 5_000;

export const MSG = Object.freeze({
  /** ext -> host `{protocol, installId, browser, extensionVersion}`; host -> ext `{protocol, hostVersion, agents, features}`. */
  HELLO: "hello",
  /** ext -> host: please send the agents list again. host -> ext: `{agents}`. */
  AGENTS: "agents",
  CALL: "call",
  /** client -> host: the client gave up on call `id`. host -> ext: stop the call `id` (a pending approval is denied). */
  CANCEL_CALL: "cancel_call",
  RESULT: "result",
  AGENT_RUN: "agent_run",
  AGENT_EVENT: "agent_event",
  AGENT_CANCEL: "agent_cancel",
  /** IPC only. The client authenticates with a proof over the two challenge nonces. */
  AUTH: "auth",
  WELCOME: "welcome",
  ERROR: "error",
});

/**
 * Optional abilities a bridge announces in its hello (`features`). A bridge from before a feature existed does not
 * list it, so the extension never sends it something it would silently drop.
 */
export const FEATURES = Object.freeze({
  IMAGES: "images",
  /** The helper forwards `cancel_call`, so a cancelled MCP request can close a pending script approval. */
  CANCEL: "cancel",
});
export const BRIDGE_FEATURES = Object.freeze([FEATURES.IMAGES, FEATURES.CANCEL]);
export const UPDATE_AGENT_HELP = "This Perso XXL server (started by your AI agent) is out of date and cannot cancel JavaScript requests. Run \"npx -y github:cochon123/Perso-XXL setup\" again, then restart the agent session.";
export const UPDATE_HELPER_HELP = "The Perso XXL helper on this computer is out of date and cannot cancel JavaScript requests. Update it: run \"npx -y github:cochon123/Perso-XXL setup\" again, then restart the browser.";

export const LOCAL_AGENTS = ["claude", "codex"];
