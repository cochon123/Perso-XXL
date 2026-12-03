// Minimal MCP server over stdio: newline-delimited JSON-RPC 2.0.
// stdout carries protocol messages only; everything else goes to stderr.

import { createInterface } from "node:readline";
import { AGENT_INSTRUCTIONS } from "../shared/instructions.js";
import { TOOLS_BY_NAME, errorResult, toMcpTools } from "../shared/tools.js";
import { BRIDGE_VERSION } from "./version.js";

const SUPPORTED_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

const PARSE_ERROR = -32700;
const INVALID_REQUEST = -32600;
const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;

const isValidId = (id) => typeof id === "string" || (typeof id === "number" && Number.isFinite(id));

/**
 * Serves MCP on `input`/`output` until `input` ends.
 * `callTool(name, args, { signal })` must resolve to an MCP tool result or throw. `signal` aborts when the client
 * sends `notifications/cancelled` for that request; a cancelled request is never answered (MCP spec).
 */
export function serveMcp({ callTool, input = process.stdin, output = process.stdout }) {
  // The client may exit mid-reply (EPIPE); input closing then ends the session, so just drop the write.
  output.on?.("error", () => {});
  const write = (msg) => {
    if (!output.destroyed) output.write(JSON.stringify(msg) + "\n");
  };
  const reply = (id, result) => write({ jsonrpc: "2.0", id, result });
  const fail = (id, code, message) => write({ jsonrpc: "2.0", id, error: { code, message } });

  /** In-flight tools/call requests, so a cancellation notification can reach the one it names. */
  const inflight = new Map();
  const keyOf = (id) => `${typeof id}:${id}`;

  async function handle(msg) {
    if (!msg || typeof msg !== "object" || Array.isArray(msg)) return fail(null, INVALID_REQUEST, "Invalid JSON-RPC request");
    // A message without an id is a notification (initialized, cancelled, ...): never answered.
    if (msg.id === undefined) {
      if (msg.method === "notifications/cancelled" && isValidId(msg.params?.requestId)) inflight.get(keyOf(msg.params.requestId))?.abort();
      return;
    }
    if (!isValidId(msg.id)) return fail(null, INVALID_REQUEST, "Request id must be a string or a number");
    if (msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
      return fail(msg.id, INVALID_REQUEST, 'Invalid JSON-RPC request: expected jsonrpc "2.0" and a method');
    }
    const params = msg.params ?? {};
    if (typeof params !== "object" || Array.isArray(params)) return fail(msg.id, INVALID_PARAMS, "params must be an object");

    switch (msg.method) {
      case "initialize": {
        const asked = params.protocolVersion;
        return reply(msg.id, {
          protocolVersion: SUPPORTED_VERSIONS.includes(asked) ? asked : SUPPORTED_VERSIONS[0],
          capabilities: { tools: {} },
          serverInfo: { name: "perso-xxl", version: BRIDGE_VERSION },
          instructions: AGENT_INSTRUCTIONS,
        });
      }
      case "ping":
        return reply(msg.id, {});
      case "tools/list":
        return reply(msg.id, { tools: toMcpTools() });
      case "tools/call": {
        if (typeof params.name !== "string") return fail(msg.id, INVALID_PARAMS, "tools/call requires a tool name");
        const abort = new AbortController();
        const key = keyOf(msg.id);
        inflight.set(key, abort);
        try {
          const result = await runTool(params.name, params.arguments, abort.signal);
          if (!abort.signal.aborted) reply(msg.id, result);
        } finally {
          if (inflight.get(key) === abort) inflight.delete(key);
        }
        return;
      }
      default:
        fail(msg.id, METHOD_NOT_FOUND, `Method not found: ${msg.method}`);
    }
  }

  async function runTool(name, args, signal) {
    if (!TOOLS_BY_NAME[name]) return errorResult(`Unknown tool: ${name}`);
    if (args !== undefined && (typeof args !== "object" || args === null || Array.isArray(args))) {
      return errorResult("Tool arguments must be an object.");
    }
    try {
      const result = await callTool(name, args ?? {}, { signal });
      return Array.isArray(result?.content) ? result : errorResult("The extension returned a malformed result.");
    } catch (err) {
      return errorResult(err.message);
    }
  }

  const rl = createInterface({ input, crlfDelay: Infinity });
  rl.on("line", (line) => {
    if (!line.trim()) return;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return fail(null, PARSE_ERROR, "Parse error");
    }
    handle(msg).catch((err) => {
      console.error(`mcp: internal error: ${err.stack ?? err}`);
      if (isValidId(msg?.id)) fail(msg.id, -32603, "Internal error");
    });
  });

  // The client is gone when stdin closes: do not wait for in-flight calls.
  return new Promise((resolve) => rl.on("close", resolve));
}
