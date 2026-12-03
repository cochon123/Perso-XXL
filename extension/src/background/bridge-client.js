// Connections from the extension to local Perso XXL bridges (see docs/ARCHITECTURE.md).
// A bridge is a small node process on 127.0.0.1; several can run at once, one per port.

import { bridgeProof, extensionProof, isNonce, newNonce, safeEqual } from "../../../shared/pairing.js";
import { FEATURES, HOST, MSG, PING_INTERVAL_MS, PORTS, PROTOCOL_VERSION } from "../../../shared/protocol.js";

/** A bridge has this long to complete the pairing handshake. */
const HANDSHAKE_TIMEOUT_MS = 2000;
/** How long "a helper answered but is not paired" stays worth showing. */
const UNPAIRED_MEMORY_MS = 60_000;

/**
 * Only a bridge that proved it holds our pairing secret (`conn.info` is set) is ever answered or
 * believed; `pairing.get()` supplies `{secret, keyId}`.
 */
export function createBridgeClient({
  dispatcher,
  pairing,
  extensionVersion,
  browserName,
  onChange = () => {},
  WebSocketImpl = globalThis.WebSocket,
  ports = PORTS,
}) {
  /** port → {port, ws, secret, nonce, info: null | {role, bridgeVersion, agents}, lock: null | {tabId}, timers} */
  const connections = new Map();
  /** port → when a bridge there last answered with "unpaired" */
  const unpairedPorts = new Map();
  /** agent run id → {conn, onEvent} */
  const runs = new Map();

  const send = (ws, message) => {
    if (ws.readyState === 1) ws.send(JSON.stringify(message));
  };

  function endRunsOf(conn, message) {
    for (const [id, run] of runs) {
      if (run.conn !== conn) continue;
      runs.delete(id);
      run.onEvent({ kind: "error", message });
    }
  }

  /** Checks the bridge's proof; on success answers with ours. Anything else closes the connection. */
  async function acceptHello(conn, message, markReady) {
    const wellFormed = typeof message.protocol === "number" && isNonce(message.nonce) && typeof message.proof === "string";
    if (!wellFormed || conn.info || conn.helloSeen) return conn.ws.close();
    conn.helloSeen = true;
    if (!safeEqual(message.proof, await bridgeProof(conn.secret, conn.nonce))) return conn.ws.close();
    clearTimeout(conn.handshakeTimer);
    send(conn.ws, { type: MSG.AUTH, proof: await extensionProof(conn.secret, message.nonce) });
    conn.lock = Number.isInteger(message.lockTabId) ? { tabId: message.lockTabId } : null;
    conn.info = {
      role: message.role,
      protocol: message.protocol,
      bridgeVersion: message.bridgeVersion,
      agents: Array.isArray(message.agents) ? message.agents : [],
      features: Array.isArray(message.features) ? message.features : [],
    };
    unpairedPorts.delete(conn.port);
    markReady();
    onChange();
  }

  function handle(conn, message, markReady) {
    if (message?.type === MSG.HELLO) return acceptHello(conn, message, markReady);
    if (message?.type === MSG.UNPAIRED) {
      if (!conn.info) unpairedPorts.set(conn.port, Date.now());
      onChange();
      return conn.ws.close();
    }
    if (!conn.info) return; // nothing else from a bridge that has not proven itself
    switch (message?.type) {
      case MSG.CALL: {
        const options = conn.lock ? [{ lock: conn.lock }] : [];
        dispatcher.run(message.tool, message.args, ...options).then((result) => send(conn.ws, { type: MSG.RESULT, id: message.id, result }));
        break;
      }
      case MSG.PING:
        send(conn.ws, { type: MSG.PONG });
        break;
      case MSG.RESCAN:
        scan();
        break;
      case MSG.AGENT_EVENT: {
        const run = runs.get(message.id);
        if (run?.conn !== conn) break;
        if (message.event?.kind === "done" || message.event?.kind === "error") runs.delete(message.id);
        run.onEvent(message.event);
        break;
      }
    }
  }

  /** Open one connection. Resolves when the bridge said hello or the attempt failed. */
  function connect(port) {
    if (connections.has(port)) return Promise.resolve();
    let ws;
    try {
      ws = new WebSocketImpl(`ws://${HOST}:${port}`);
    } catch {
      return Promise.resolve();
    }
    const conn = { port, ws, secret: null, nonce: null, info: null, lock: null, helloSeen: false, handshakeTimer: null, pingTimer: null };
    connections.set(port, conn);
    return new Promise((resolve) => {
      ws.onopen = async () => {
        // Pings also keep a Chrome service worker alive while a bridge is connected.
        conn.pingTimer = setInterval(() => send(ws, { type: MSG.PING }), PING_INTERVAL_MS);
        conn.handshakeTimer = setTimeout(() => ws.close(), HANDSHAKE_TIMEOUT_MS);
        try {
          const { secret, keyId } = await pairing.get();
          Object.assign(conn, { secret, nonce: newNonce() });
          send(ws, { type: MSG.HELLO, protocol: PROTOCOL_VERSION, extensionVersion, browser: browserName, keyId, nonce: conn.nonce });
        } catch {
          ws.close();
        }
      };
      ws.onmessage = (event) => {
        let message;
        try {
          message = JSON.parse(event.data);
        } catch {
          return;
        }
        handle(conn, message, resolve)?.catch(() => ws.close());
      };
      ws.onclose = () => {
        clearInterval(conn.pingTimer);
        clearTimeout(conn.handshakeTimer);
        // A newer connection may already own this port.
        if (connections.get(port) === conn) connections.delete(port);
        endRunsOf(conn, "The Perso XXL helper on your computer disconnected.");
        if (conn.info) onChange();
        resolve();
      };
      ws.onerror = () => {};
    });
  }

  const scan = () => Promise.all(ports.map(connect));

  const status = () =>
    [...connections.values()].filter((c) => c.info).map((c) => ({ port: c.port, ...c.info }));

  /** True when a helper answered recently but refused us for lack of pairing, and none is connected. */
  const isUnpaired = () =>
    status().length === 0 && [...unpairedPorts.values()].some((at) => Date.now() - at < UNPAIRED_MEMORY_MS);

  /** Drops every connection (after the pairing secret changed) and looks for bridges again. */
  function reconnectAll() {
    unpairedPorts.clear();
    for (const conn of [...connections.values()]) conn.ws.close();
    return scan();
  }

  /** The connected bridge that found this local CLI, preferring a `serve` bridge. A tab-locked one belongs to another chat. */
  function findAgent(agent, { feature } = {}) {
    const candidates = [...connections.values()].filter(
      (c) => c.info && !c.lock && c.info.agents.includes(agent) && (!feature || c.info.features.includes(feature)),
    );
    return candidates.find((c) => c.info.role === "serve") ?? candidates[0] ?? null;
  }

  /** Start a local CLI run through a bridge. `onEvent` receives agent_event payloads. */
  function startAgentRun({ agent, prompt, tabId, images = [], onEvent }) {
    // A helper that predates image support would run the prompt and silently drop the images.
    const conn = findAgent(agent, images.length ? { feature: FEATURES.IMAGES } : {});
    if (!conn) throw new Error(`No connected bridge can run ${agent}${images.length ? " with images" : ""}.`);
    const id = crypto.randomUUID();
    runs.set(id, { conn, onEvent });
    send(conn.ws, { type: MSG.AGENT_RUN, id, agent, prompt, tabId, ...(images.length && { images }) });
    return {
      cancel() {
        if (runs.delete(id)) send(conn.ws, { type: MSG.AGENT_CANCEL, id });
      },
    };
  }

  return { scan, status, isUnpaired, reconnectAll, findAgent, startAgentRun };
}
