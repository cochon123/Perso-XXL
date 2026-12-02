// @vitest-environment node
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { BRIDGE_VERSION, Hub } from "../bridge/hub.js";
import { PROTOCOL_VERSION } from "../shared/protocol.js";
import { TOOL_NAMES } from "../shared/tools.js";

const CLI = fileURLToPath(new URL("../bridge/cli.js", import.meta.url));
const EXT_ORIGIN = "chrome-extension://test";

const cleanups = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()();
});

function freePort() {
  return new Promise((resolve) => {
    const server = createServer().listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

async function startHub(options = {}) {
  const hub = new Hub({ role: "serve", ports: [await freePort()], ...options });
  await hub.start();
  cleanups.push(() => hub.close());
  return hub;
}

/** Connects a fake extension; `onCall(msg)` returns the tool result to send back. */
async function connectExtension(port, { origin = EXT_ORIGIN, onCall = () => ({ content: [] }) } = {}) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}`, { origin });
  cleanups.push(() => ws.terminate());
  const messages = [];
  ws.on("message", (data) => {
    const msg = JSON.parse(data.toString());
    messages.push(msg);
    if (msg.type === "call") ws.send(JSON.stringify({ type: "result", id: msg.id, result: onCall(msg) }));
  });
  await new Promise((resolve, reject) => {
    ws.once("open", resolve);
    ws.once("error", reject);
  });
  ws.send(JSON.stringify({ type: "hello", protocol: PROTOCOL_VERSION, extensionVersion: "0.0.0", browser: "test" }));
  await until(() => messages.some((m) => m.type === "hello"));
  return { ws, messages };
}

async function until(predicate, timeoutMs = 5000) {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error("timed out waiting for condition");
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe("hub", () => {
  it("answers the hello exchange for an extension origin", async () => {
    const hub = await startHub();
    const { messages } = await connectExtension(hub.port);
    expect(messages[0]).toMatchObject({
      type: "hello",
      protocol: PROTOCOL_VERSION,
      role: "serve",
      bridgeVersion: BRIDGE_VERSION,
    });
    expect(Array.isArray(messages[0].agents)).toBe(true);
  });

  it("rejects web page origins and missing origins with 403", async () => {
    const hub = await startHub();
    for (const origin of ["https://evil.example", undefined]) {
      const ws = new WebSocket(`ws://127.0.0.1:${hub.port}`, origin ? { origin } : {});
      const status = await new Promise((resolve, reject) => {
        ws.once("unexpected-response", (_req, res) => resolve(res.statusCode));
        ws.once("open", () => reject(new Error("connection was accepted")));
        ws.once("error", () => {});
      });
      expect(status).toBe(403);
    }
    expect(hub.extensions.size).toBe(0);
  });

  it("falls back to the next port when the first is taken", async () => {
    const [first, second] = [await freePort(), await freePort()];
    const blocker = createServer().listen(first, "127.0.0.1");
    await new Promise((r) => blocker.once("listening", r));
    cleanups.push(() => new Promise((r) => blocker.close(r)));

    const hub = new Hub({ role: "mcp", ports: [first, second] });
    cleanups.push(() => hub.close());
    expect(await hub.start()).toBe(second);
  });

  it("fails clearly when every port is busy", async () => {
    const first = await startHub();
    const hub = new Hub({ role: "mcp", ports: [first.port] });
    await expect(hub.start()).rejects.toThrow(/busy/);
  });

  it("round-trips a call through the extension", async () => {
    const hub = await startHub();
    const result = { content: [{ type: "text", text: "pong" }] };
    await connectExtension(hub.port, { onCall: () => result });
    expect(await hub.call("list_tabs", {})).toEqual(result);
  });

  it("fails with a helpful error when no extension connects in time", async () => {
    const hub = await startHub({ extensionWaitMs: 50 });
    await expect(hub.call("list_tabs", {})).rejects.toThrow(/extension/i);
  });

  it("waits for an extension that connects during the grace period", async () => {
    const hub = await startHub({ extensionWaitMs: 2000 });
    const pending = hub.call("list_tabs", {});
    await connectExtension(hub.port, { onCall: () => ({ content: [{ type: "text", text: "late" }] }) });
    expect((await pending).content[0].text).toBe("late");
  });

  it("rejects a pending call when the extension disconnects", async () => {
    const hub = await startHub();
    const { ws } = await connectExtension(hub.port, { onCall: () => new Promise(() => {}) });
    ws.removeAllListeners("message");
    const pending = hub.call("list_tabs", {});
    await until(() => hub.pending.size === 1);
    ws.close();
    await expect(pending).rejects.toThrow(/disconnected/);
  });
});

describe("mcp over stdio", () => {
  async function startMcp(env = {}) {
    const port = await freePort();
    const child = spawn(process.execPath, [CLI, "mcp"], {
      env: { ...process.env, PERSO_XXL_PORTS: `${port}-${port}`, ...env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    cleanups.push(() => child.kill());

    const waiting = new Map();
    createInterface({ input: child.stdout }).on("line", (line) => {
      const msg = JSON.parse(line); // anything but JSON on stdout is a bug
      waiting.get(msg.id)?.(msg);
    });
    let nextId = 1;
    const request = (method, params) =>
      new Promise((resolve) => {
        const id = nextId++;
        waiting.set(id, resolve);
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      });
    return { port, child, request };
  }

  it("negotiates the protocol and lists every tool", async () => {
    const { request } = await startMcp();
    const init = await request("initialize", { protocolVersion: "2025-03-26", capabilities: {} });
    expect(init.result.protocolVersion).toBe("2025-03-26");
    expect(init.result.capabilities).toEqual({ tools: {} });
    expect(init.result.serverInfo.name).toBe("perso-xxl");
    expect(init.result.instructions).toContain("Perso XXL");

    const unknownVersion = await request("initialize", { protocolVersion: "1999-01-01" });
    expect(unknownVersion.result.protocolVersion).toBe("2025-06-18");

    expect((await request("ping")).result).toEqual({});
    const list = await request("tools/list");
    expect(list.result.tools.map((t) => t.name)).toEqual(TOOL_NAMES);
    expect(list.result.tools).toHaveLength(11);
  });

  it("returns JSON-RPC errors for unknown methods", async () => {
    const { request } = await startMcp();
    const res = await request("does/not/exist");
    expect(res.error.code).toBe(-32601);
  });

  it("round-trips tools/call through a fake extension", async () => {
    const { port, request } = await startMcp();
    const calls = [];
    const result = { content: [{ type: "text", text: "tab list" }] };
    await connectWhenListening(port, { onCall: (msg) => (calls.push(msg), result) });

    const res = await request("tools/call", { name: "list_tabs", arguments: {} });
    expect(res.result).toEqual(result);
    expect(calls[0]).toMatchObject({ tool: "list_tabs", args: {} });
  });

  it("reports an unknown tool as an isError result", async () => {
    const { request } = await startMcp();
    const res = await request("tools/call", { name: "format_disk", arguments: {} });
    expect(res.result.isError).toBe(true);
    expect(res.result.content[0].text).toMatch(/unknown tool/i);
  });

  it("reports a missing extension as an isError result, not a protocol error", async () => {
    const { request } = await startMcp({ PERSO_XXL_EXTENSION_WAIT_MS: "100" });
    const res = await request("tools/call", { name: "list_tabs", arguments: {} });
    expect(res.error).toBeUndefined();
    expect(res.result.isError).toBe(true);
    expect(res.result.content[0].text).toMatch(/extension/i);
  });

  it("exits when stdin closes", async () => {
    const { child } = await startMcp();
    const exited = new Promise((resolve) => child.once("exit", resolve));
    child.stdin.end();
    expect(await exited).toBe(0);
  });
});

/** The mcp child binds its port asynchronously: retry until it is up. */
async function connectWhenListening(port, options) {
  const deadline = Date.now() + 5000;
  for (;;) {
    try {
      return await connectExtension(port, options);
    } catch (err) {
      if (Date.now() > deadline) throw err;
      await new Promise((r) => setTimeout(r, 50));
    }
  }
}
