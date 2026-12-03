// The extension's link to the local helper: a native messaging port (see docs/ARCHITECTURE.md).
// The browser starts the helper (`perso-xxl host`) when we connect and stops it when the port closes.

import { FEATURES, HOST_NAME, MSG, PROTOCOL_VERSION, UPDATE_HELPER_HELP } from "../../../shared/protocol.js";

const INSTALL_ID_KEY = "installId";
const HELLO_TIMEOUT_MS = 3500;
const EMPTY_INFO = { hostVersion: null, agents: [], features: [] };
const BACKOFF_MS = [1000, 2000, 5000, 10_000, 20_000, 30_000];

/** Chrome: "Specified native messaging host not found." Firefox: "No such native application <name>". */
const NOT_INSTALLED = /not found|no such native application|not installed/i;
const FORBIDDEN = /forbidden/i;

const randomInstallId = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => b.toString(16).padStart(2, "0")).join("");

/**
 * `status().state` is one of: "idle" (never tried), "connecting", "connected", "not-installed" (the browser
 * knows no such host: run setup), "forbidden" (host manifest does not list this extension), "error".
 */
export function createNativeClient({
  dispatcher,
  extensionVersion,
  browserName,
  area = globalThis.chrome?.storage?.local,
  runtime = globalThis.chrome?.runtime,
  onChange = () => {},
  setTimer = setTimeout,
  clearTimer = clearTimeout,
}) {
  let port = null;
  let state = "idle";
  let detail = "";
  let info = EMPTY_INFO;
  let helloTimer = null;
  let attempt = 0;
  let retryTimer = null;
  let installIdPromise = null;
  /** agent run id -> onEvent */
  const runs = new Map();
  const waiters = new Set();
  const scriptCalls = new Map();

  const installId = () =>
    (installIdPromise ??= (async () => {
      const stored = (await area.get(INSTALL_ID_KEY))[INSTALL_ID_KEY];
      if (typeof stored === "string" && /^[0-9a-f]{16}$/.test(stored)) return stored;
      const created = randomInstallId();
      await area.set({ [INSTALL_ID_KEY]: created });
      return created;
    })());

  function setState(next, message = "") {
    state = next;
    detail = message;
    if (next === "connected") for (const wake of [...waiters]) wake(true);
    onChange();
  }

  function endRuns(message) {
    for (const [id, onEvent] of runs) {
      runs.delete(id);
      onEvent({ kind: "error", message });
    }
  }

  const post = (message) => {
    if (!port) return false;
    try {
      port.postMessage(message);
      return true;
    } catch {
      return false;
    }
  };

  function onMessage(current, message) {
    if (current !== port || !message || typeof message !== "object") return;
    if (state !== "connected" && message.type !== MSG.HELLO && message.type !== MSG.ERROR) return;
    switch (message.type) {
      case MSG.HELLO:
        if (message.protocol !== PROTOCOL_VERSION) return failPort(current, "The helper and browser extension use different protocol versions.");
        clearTimer(helloTimer);
        helloTimer = null;
        info = {
          hostVersion: message.hostVersion ?? null,
          agents: Array.isArray(message.agents) ? message.agents : [],
          features: Array.isArray(message.features) ? message.features : [],
        };
        attempt = 0;
        setState("connected");
        break;
      case MSG.AGENTS:
        info = { ...info, agents: Array.isArray(message.agents) ? message.agents : [] };
        onChange();
        break;
      case MSG.ERROR:
        return failPort(current, String(message.message ?? "The helper reported an error."));
      case MSG.CALL: {
        // The helper confines calls from a tab-locked agent run to that tab; the dispatcher enforces it.
        const options = Number.isInteger(message.lockTabId) ? [{ lock: { tabId: message.lockTabId } }] : [];
        if (message.tool === "save_javascript") {
          // Over a helper that cannot forward cancellation, an approval could not be closed when the agent gives up.
          if (!info.features.includes(FEATURES.CANCEL)) {
            post({ type: MSG.RESULT, id: message.id, result: { isError: true, content: [{ type: "text", text: UPDATE_HELPER_HELP }] } });
            break;
          }
          const controller = new AbortController();
          scriptCalls.set(message.id, controller);
          options[0] = { ...options[0], signal: controller.signal };
        }
        dispatcher
          .run(message.tool, message.args, ...options)
          .then((result) => {
            if (current !== port) return;
            scriptCalls.delete(message.id);
            post({ type: MSG.RESULT, id: message.id, result });
          });
        break;
      }
      case MSG.CANCEL_CALL:
        scriptCalls.get(message.id)?.abort();
        scriptCalls.delete(message.id);
        break;
      case MSG.AGENT_EVENT: {
        const onEvent = runs.get(message.id);
        if (!onEvent) break;
        if (message.event?.kind === "done" || message.event?.kind === "error") runs.delete(message.id);
        onEvent(message.event);
        break;
      }
    }
  }

  function detach() {
    port = null;
    clearTimer(helloTimer);
    helloTimer = null;
    info = EMPTY_INFO;
    for (const controller of scriptCalls.values()) controller.abort();
    scriptCalls.clear();
    endRuns("The Perso XXL helper on your computer stopped.");
  }

  function failPort(current, message) {
    if (current !== port) return;
    detach();
    setState("error", message);
    current.disconnect();
    scheduleRetry();
  }

  function onDisconnect(current) {
    // Chrome reports the reason in runtime.lastError (which must be read here), Firefox on the port.
    const reason = current.error?.message ?? runtime.lastError?.message ?? "";
    if (current !== port) return;
    detach();
    if (NOT_INSTALLED.test(reason)) setState("not-installed", reason);
    else if (FORBIDDEN.test(reason)) setState("forbidden", reason);
    else setState(state === "connected" ? "connecting" : "error", reason);
    scheduleRetry();
  }

  function scheduleRetry() {
    if (retryTimer !== null) return;
    const delay = BACKOFF_MS[Math.min(attempt++, BACKOFF_MS.length - 1)];
    retryTimer = setTimer(() => {
      retryTimer = null;
      connect();
    }, delay);
  }

  /** Opens the native port if there is none. Resolves when the attempt has been started. */
  async function connect() {
    if (port) return;
    clearTimer(retryTimer);
    retryTimer = null;
    let id;
    try {
      id = await installId();
    } catch (error) {
      installIdPromise = null;
      setState("error", error?.message ?? String(error));
      scheduleRetry();
      return;
    }
    if (port) return;
    if (state === "idle") setState("connecting");
    let opened;
    try {
      opened = runtime.connectNative(HOST_NAME);
    } catch (error) {
      setState("error", error?.message ?? String(error));
      scheduleRetry();
      return;
    }
    port = opened;
    opened.onMessage.addListener((message) => onMessage(opened, message));
    opened.onDisconnect.addListener(() => onDisconnect(opened));
    helloTimer = setTimer(() => failPort(opened, "The helper did not finish connecting."), HELLO_TIMEOUT_MS);
    if (!post({ type: MSG.HELLO, protocol: PROTOCOL_VERSION, installId: id, browser: browserName, extensionVersion })) {
      failPort(opened, "The helper could not be reached.");
    }
  }

  /** Wakes the connection logic: reconnects now unless a port is already open. */
  function ensureConnected() {
    if (!port) {
      attempt = 0;
      return connect();
    }
    return Promise.resolve();
  }

  /** Resolves true once connected, false after `ms`. */
  function connectedWithin(ms, signal) {
    if (signal?.aborted) return Promise.resolve(false);
    if (state === "connected") return Promise.resolve(true);
    return new Promise((resolve) => {
      const done = (value) => {
        clearTimer(timer);
        waiters.delete(wake);
        signal?.removeEventListener("abort", abort);
        resolve(value);
      };
      const wake = () => done(true);
      const abort = () => done(false);
      const timer = setTimer(() => done(false), ms);
      waiters.add(wake);
      signal?.addEventListener("abort", abort, { once: true });
    });
  }

  const status = () => ({ state, detail, ...info });

  /** The helper can run `agent` (a local CLI it found) right now. */
  const canRun = (agent, feature) => state === "connected" && info.agents.includes(agent) && (!feature || info.features.includes(feature));

  /** Starts a local CLI run through the helper. `onEvent` receives agent_event payloads. */
  function startAgentRun({ agent, prompt, tabId, images = [], onEvent }) {
    if (!canRun(agent, images.length ? FEATURES.IMAGES : undefined)) throw new Error(`The Perso XXL helper cannot run ${agent}.`);
    const id = crypto.randomUUID();
    runs.set(id, onEvent);
    if (!post({ type: MSG.AGENT_RUN, id, agent, prompt, tabId, ...(images.length && { images }) })) {
      runs.delete(id);
      throw new Error("The Perso XXL helper is not reachable.");
    }
    return {
      cancel() {
        if (runs.delete(id)) post({ type: MSG.AGENT_CANCEL, id });
      },
    };
  }

  return { connect, ensureConnected, connectedWithin, status, canRun, startAgentRun, refreshAgents: () => post({ type: MSG.AGENTS }) };
}
