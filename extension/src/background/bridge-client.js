// Connections from the extension to local Perso XXL bridges (see docs/ARCHITECTURE.md).
// A bridge is a small node process on 127.0.0.1; several can run at once, one per port.

import { HOST, MSG, PING_INTERVAL_MS, PORTS, PROTOCOL_VERSION } from "../../../shared/protocol.js";

const HELLO_TIMEOUT_MS = 2000;

export function createBridgeClient({
  dispatcher,
  extensionVersion,
  browserName,
  onChange = () => {},
  WebSocketImpl = globalThis.WebSocket,
  ports = PORTS,
}) {
  /** port → {port, ws, info: null | {role, bridgeVersion, agents}, timers} */
  const connections = new Map();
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

  function handle(conn, message, markReady) {
    switch (message?.type) {
      case MSG.HELLO:
        if (typeof message.protocol !== "number") return conn.ws.close();
        clearTimeout(conn.helloTimer);
        conn.info = {
          role: message.role,
          protocol: message.protocol,
          bridgeVersion: message.bridgeVersion,
          agents: Array.isArray(message.agents) ? message.agents : [],
        };
        markReady();
        onChange();
        break;
      case MSG.CALL:
        if (!conn.info) return;
        dispatcher.run(message.tool, message.args).then((result) => send(conn.ws, { type: MSG.RESULT, id: message.id, result }));
        break;
      case MSG.PING:
        send(conn.ws, { type: MSG.PONG });
        break;
      case MSG.RESCAN:
        scan();
        break;
      case MSG.AGENT_EVENT: {
        const run = runs.get(message.id);
        if (!run) break;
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
    const conn = { port, ws, info: null, helloTimer: null, pingTimer: null };
    connections.set(port, conn);
    return new Promise((resolve) => {
      ws.onopen = () => {
        send(ws, { type: MSG.HELLO, protocol: PROTOCOL_VERSION, extensionVersion, browser: browserName });
        // Pings also keep a Chrome service worker alive while a bridge is connected.
        conn.pingTimer = setInterval(() => send(ws, { type: MSG.PING }), PING_INTERVAL_MS);
        conn.helloTimer = setTimeout(() => ws.close(), HELLO_TIMEOUT_MS);
      };
      ws.onmessage = (event) => {
        let message;
        try {
          message = JSON.parse(event.data);
        } catch {
          return;
        }
        handle(conn, message, resolve);
      };
      ws.onclose = () => {
        clearInterval(conn.pingTimer);
        clearTimeout(conn.helloTimer);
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

  /** The connected bridge that found this local CLI, preferring a `serve` bridge. */
  function findAgent(agent) {
    const candidates = [...connections.values()].filter((c) => c.info?.agents.includes(agent));
    return candidates.find((c) => c.info.role === "serve") ?? candidates[0] ?? null;
  }

  /** Start a local CLI run through a bridge. `onEvent` receives agent_event payloads. */
  function startAgentRun({ agent, prompt, tabId, onEvent }) {
    const conn = findAgent(agent);
    if (!conn) throw new Error(`No connected bridge can run ${agent}.`);
    const id = crypto.randomUUID();
    runs.set(id, { conn, onEvent });
    send(conn.ws, { type: MSG.AGENT_RUN, id, agent, prompt, tabId });
    return {
      cancel() {
        if (runs.delete(id)) send(conn.ws, { type: MSG.AGENT_CANCEL, id });
      },
    };
  }

  return { scan, status, findAgent, startAgentRun };
}
