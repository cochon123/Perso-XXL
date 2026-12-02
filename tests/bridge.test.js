// @vitest-environment node
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { parseNpmShim } from "../bridge/executables.js";
import { BRIDGE_VERSION, Hub } from "../bridge/hub.js";
import { agentEnv } from "../bridge/local-agents.js";
import { addPairing, findSecret, pairingFilePath, readPairings } from "../bridge/pairing.js";
import { bridgeProof, extensionProof, formatPairCode, keyIdOf, newNonce, newSecret, parsePairCode, safeEqual } from "../shared/pairing.js";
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

/** A paired browser: its secret and key id. */
async function newBrowser() {
  const secret = newSecret();
  return { secret, keyId: await keyIdOf(secret) };
}

function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), "pxxl-test-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function startHub({ browsers = [], ...options } = {}) {
  const secrets = new Map(browsers.map((b) => [b.keyId, b.secret]));
  const hub = new Hub({ role: "serve", ports: [await freePort()], lookupSecret: (keyId) => secrets.get(keyId) ?? null, ...options });
  await hub.start();
  cleanups.push(() => hub.close());
  return hub;
}

/**
 * Connects a fake extension. By default it completes the pairing handshake as `browser`;
 * `stopAfter: "hello"` leaves it unauthenticated. `onCall(msg)` returns the tool result to send back.
 */
async function connectExtension(
  port,
  { origin = EXT_ORIGIN, onCall = () => ({ content: [] }), browser, secret = browser?.secret, stopAfter } = {},
) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}`, { origin });
  cleanups.push(() => ws.terminate());
  const messages = [];
  let closed = false;
  ws.on("close", () => (closed = true));
  ws.on("message", (data) => {
    const msg = JSON.parse(data.toString());
    messages.push(msg);
    if (msg.type === "call") ws.send(JSON.stringify({ type: "result", id: msg.id, result: onCall(msg) }));
  });
  await new Promise((resolve, reject) => {
    ws.once("open", resolve);
    ws.once("error", reject);
  });
  const nonce = newNonce();
  const keyId = browser?.keyId ?? "0123456789ab";
  ws.send(JSON.stringify({ type: "hello", protocol: PROTOCOL_VERSION, extensionVersion: "0.0.0", browser: "test", keyId, nonce }));
  const connection = { ws, messages, nonce, isClosed: () => closed };
  await until(() => messages.some((m) => m.type === "hello" || m.type === "unpaired") || closed);
  const hello = messages.find((m) => m.type === "hello");
  if (hello && stopAfter !== "hello") {
    ws.send(JSON.stringify({ type: "auth", proof: await extensionProof(secret, hello.nonce) }));
  }
  return connection;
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
    const browser = await newBrowser();
    const hub = await startHub({ browsers: [browser] });
    const { messages } = await connectExtension(hub.port, { browser });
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
    const browser = await newBrowser();
    const hub = await startHub({ browsers: [browser] });
    const result = { content: [{ type: "text", text: "pong" }] };
    await connectExtension(hub.port, { browser, onCall: () => result });
    await until(() => hub.extensions.size === 1);
    expect(await hub.call("list_tabs", {})).toEqual(result);
  });

  it("fails with a helpful error when no extension connects in time", async () => {
    const hub = await startHub({ extensionWaitMs: 50 });
    await expect(hub.call("list_tabs", {})).rejects.toThrow(/extension/i);
  });

  it("waits for an extension that connects during the grace period", async () => {
    const browser = await newBrowser();
    const hub = await startHub({ browsers: [browser], extensionWaitMs: 2000 });
    const pending = hub.call("list_tabs", {});
    await connectExtension(hub.port, { browser, onCall: () => ({ content: [{ type: "text", text: "late" }] }) });
    expect((await pending).content[0].text).toBe("late");
  });

  it("rejects a pending call when the extension disconnects", async () => {
    const browser = await newBrowser();
    const hub = await startHub({ browsers: [browser] });
    const { ws } = await connectExtension(hub.port, { browser, onCall: () => new Promise(() => {}) });
    await until(() => hub.extensions.size === 1);
    ws.removeAllListeners("message");
    const pending = hub.call("list_tabs", {});
    await until(() => hub.pending.size === 1);
    ws.close();
    await expect(pending).rejects.toThrow(/disconnected/);
  });
});

describe("pairing handshake", () => {
  it("proves the bridge to the extension and the extension to the bridge", async () => {
    const browser = await newBrowser();
    const hub = await startHub({ browsers: [browser] });
    const { messages, nonce } = await connectExtension(hub.port, { browser });
    const hello = messages.find((m) => m.type === "hello");
    expect(hello.proof).toBe(await bridgeProof(browser.secret, nonce));
    expect(hello.nonce).toMatch(/^[0-9a-f]{32,}$/);
    await until(() => hub.extensions.size === 1);
    expect([...hub.extensions][0].keyId).toBe(browser.keyId);
  });

  it("rejects an extension that proves the wrong secret", async () => {
    const browser = await newBrowser();
    const hub = await startHub({ browsers: [browser] });
    const { messages, nonce, isClosed } = await connectExtension(hub.port, { browser, secret: newSecret() });
    // The bridge's own proof still uses the real secret, so a verifying extension would notice the mismatch.
    expect(messages.find((m) => m.type === "hello").proof).toBe(await bridgeProof(browser.secret, nonce));
    await until(isClosed);
    expect(hub.extensions.size).toBe(0);
  });

  it("gives an extension with a different secret a proof it cannot verify", async () => {
    const browser = await newBrowser();
    const hub = await startHub({ browsers: [browser] });
    const impostorSecret = newSecret();
    const { messages, nonce } = await connectExtension(hub.port, { browser, secret: impostorSecret, stopAfter: "hello" });
    const { proof } = messages.find((m) => m.type === "hello");
    expect(safeEqual(proof, await bridgeProof(impostorSecret, nonce))).toBe(false);
  });

  it("answers an unknown key id with unpaired and closes", async () => {
    const hub = await startHub({ browsers: [await newBrowser()] });
    const stranger = await newBrowser();
    const { messages, isClosed } = await connectExtension(hub.port, { browser: stranger });
    expect(messages).toEqual([{ type: "unpaired" }]);
    await until(isClosed);
    expect(hub.extensions.size).toBe(0);
  });

  it("explains how to pair when a call fails after an unpaired extension tried", async () => {
    const hub = await startHub({ extensionWaitMs: 50 });
    await connectExtension(hub.port, { browser: await newBrowser() });
    await expect(hub.call("list_tabs", {})).rejects.toThrow(/not paired.*Use from your AI agent/s);
  });

  it("never sends a call to a connection that has not authenticated", async () => {
    const browser = await newBrowser();
    const hub = await startHub({ browsers: [browser], extensionWaitMs: 100 });
    const { messages } = await connectExtension(hub.port, { browser, stopAfter: "hello" });
    await expect(hub.call("list_tabs", {})).rejects.toThrow(/paired browser extension/);
    expect(messages.some((m) => m.type === "call")).toBe(false);
  });

  it("ignores agent_run before authentication and honors it after", async () => {
    const browser = await newBrowser();
    const hub = await startHub({ browsers: [browser] });
    const runs = [];
    hub.on("agent_run", (msg, ext) => runs.push([msg.id, ext.keyId]));
    const early = await connectExtension(hub.port, { browser, stopAfter: "hello" });
    early.ws.send(JSON.stringify({ type: "agent_run", id: "early", agent: "claude", prompt: "hi" }));
    await new Promise((r) => setTimeout(r, 100));
    expect(runs).toEqual([]);

    const authed = await connectExtension(hub.port, { browser });
    authed.ws.send(JSON.stringify({ type: "agent_run", id: "later", agent: "claude", prompt: "hi" }));
    await until(() => runs.length === 1);
    expect(runs).toEqual([["later", browser.keyId]]);
  });

  it("closes a connection that does not authenticate in time", async () => {
    const browser = await newBrowser();
    const hub = await startHub({ browsers: [browser], authTimeoutMs: 50 });
    const silent = await connectExtension(hub.port, { browser, stopAfter: "hello" });
    await until(silent.isClosed);
  });

  it("announces the tab lock in its hello", async () => {
    const browser = await newBrowser();
    const hub = await startHub({ browsers: [browser], lockTabId: 42 });
    const { messages } = await connectExtension(hub.port, { browser });
    expect(messages[0].lockTabId).toBe(42);
  });
});

describe("browser pinning", () => {
  const answer = (text) => () => ({ content: [{ type: "text", text }] });
  const textOf = (result) => result.content[0].text;

  it("keeps calls on the first browser that served one, even if the other was active more recently", async () => {
    const [chrome, firefox] = [await newBrowser(), await newBrowser()];
    const hub = await startHub({ browsers: [chrome, firefox] });
    await connectExtension(hub.port, { browser: chrome, onCall: answer("chrome") });
    await until(() => hub.extensions.size === 1);
    expect(textOf(await hub.call("list_tabs"))).toBe("chrome");

    const other = await connectExtension(hub.port, { browser: firefox, onCall: answer("firefox") });
    await until(() => hub.extensions.size === 2);
    other.ws.send(JSON.stringify({ type: "ping" }));
    await until(() => other.messages.some((m) => m.type === "pong"));
    expect(textOf(await hub.call("read_page"))).toBe("chrome");
  });

  it("waits for the pinned browser to reconnect instead of switching", async () => {
    const [chrome, firefox] = [await newBrowser(), await newBrowser()];
    const hub = await startHub({ browsers: [chrome, firefox], extensionWaitMs: 2000 });
    const first = await connectExtension(hub.port, { browser: chrome, onCall: answer("chrome") });
    await until(() => hub.extensions.size === 1);
    await hub.call("list_tabs");
    await connectExtension(hub.port, { browser: firefox, onCall: answer("firefox") });
    await until(() => hub.extensions.size === 2);
    first.ws.close();
    await until(() => hub.extensions.size === 1);

    const pending = hub.call("list_tabs");
    await new Promise((r) => setTimeout(r, 100));
    await connectExtension(hub.port, { browser: chrome, onCall: answer("chrome again") });
    expect(textOf(await pending)).toBe("chrome again");
  });

  it("falls back to another browser once the pinned one stays gone past the wait", async () => {
    const [chrome, firefox] = [await newBrowser(), await newBrowser()];
    const hub = await startHub({ browsers: [chrome, firefox], extensionWaitMs: 100 });
    const first = await connectExtension(hub.port, { browser: chrome, onCall: answer("chrome") });
    await until(() => hub.extensions.size === 1);
    await hub.call("list_tabs");
    await connectExtension(hub.port, { browser: firefox, onCall: answer("firefox") });
    await until(() => hub.extensions.size === 2);
    first.ws.close();
    await until(() => hub.extensions.size === 1);
    expect(textOf(await hub.call("list_tabs"))).toBe("firefox");
    expect(hub.pinKeyId).toBe(firefox.keyId);
  });

  it("uses only the browser a hub was pinned to up front", async () => {
    const [chrome, firefox] = [await newBrowser(), await newBrowser()];
    const hub = await startHub({ browsers: [chrome, firefox], pinKeyId: chrome.keyId, extensionWaitMs: 100 });
    await connectExtension(hub.port, { browser: firefox, onCall: answer("firefox") });
    await until(() => hub.extensions.size === 1);
    await expect(hub.call("list_tabs")).rejects.toThrow(/no longer connected/);
    await connectExtension(hub.port, { browser: chrome, onCall: answer("chrome") });
    await until(() => hub.extensions.size === 2);
    expect(textOf(await hub.call("list_tabs"))).toBe("chrome");
  });
});

describe("pairing store", () => {
  it("round-trips pairing codes with or without the prefix", async () => {
    const secret = newSecret();
    expect(parsePairCode(formatPairCode(secret))).toBe(secret);
    expect(parsePairCode(`  ${secret.toUpperCase()}\n`)).toBe(secret);
    expect(parsePairCode("pxxl_nope")).toBeNull();
    expect(await keyIdOf(secret)).toMatch(/^[0-9a-f]{12}$/);
  });

  it("stores several browsers in a user-only file and finds them by key id", async () => {
    const file = join(tempDir(), "config", "pairing.json");
    const [a, b] = [newSecret(), newSecret()];
    const first = await addPairing(formatPairCode(a), { file, label: "Chrome" });
    await addPairing(b, { file });
    expect(readPairings(file)[first.keyId]).toMatchObject({ secret: a, label: "Chrome" });
    expect(Object.keys(readPairings(file))).toHaveLength(2);
    expect(findSecret(await keyIdOf(b), file)).toBe(b);
    expect(findSecret("000000000000", file)).toBeNull();
    if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);

    const again = await addPairing(a, { file, label: "Work Chrome" });
    expect(again.updated).toBe(true);
    expect(Object.keys(readPairings(file))).toHaveLength(2);
  });

  it("rejects malformed codes", async () => {
    await expect(addPairing("hello", { file: join(tempDir(), "pairing.json") })).rejects.toThrow(/pairing code/);
  });

  it("picks the config directory per platform", () => {
    expect(pairingFilePath({ XDG_CONFIG_HOME: "/x" }, "linux")).toBe("/x/perso-xxl/pairing.json");
    expect(pairingFilePath({ APPDATA: "C:\\Users\\me\\AppData\\Roaming" }, "win32")).toMatch(/perso-xxl[\\/]pairing\.json$/);
    expect(pairingFilePath({ PERSO_XXL_PAIRING_FILE: "/p.json", XDG_CONFIG_HOME: "/x" }, "linux")).toBe("/p.json");
  });
});

describe("local agent launching helpers", () => {
  it("finds the JS entry an npm .cmd shim runs", () => {
    const shim = `@ECHO off
GOTO start
:find_dp0
SET dp0=%~dp0
EXIT /b
:start
SETLOCAL
CALL :find_dp0

IF EXIST "%dp0%\\node.exe" (
  SET "_prog=%dp0%\\node.exe"
) ELSE (
  SET "_prog=node"
  SET PATHEXT=%PATHEXT:;.JS;=;%
)

endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*
`;
    expect(parseNpmShim(shim, "C:\\Users\\me\\AppData\\Roaming\\npm\\codex.cmd")).toBe(
      "C:\\Users\\me\\AppData\\Roaming\\npm\\node_modules\\@openai\\codex\\bin\\codex.js",
    );
    expect(parseNpmShim("@echo off\r\nsome-other-wrapper.exe %*", "C:\\x\\tool.cmd")).toBeNull();
  });

  it("gives a CLI run only the environment it needs", () => {
    const env = agentEnv("codex", { PATH: "/bin", HOME: "/h", CODEX_HOME: "/c", HTTPS_PROXY: "p", AWS_SECRET_ACCESS_KEY: "s", GITHUB_TOKEN: "t", ANTHROPIC_API_KEY: "k" });
    expect(env).toEqual({ PATH: "/bin", HOME: "/h", CODEX_HOME: "/c", HTTPS_PROXY: "p" });
    expect(agentEnv("claude", { ANTHROPIC_API_KEY: "k", CLAUDE_CONFIG_DIR: "/d", GITHUB_TOKEN: "t", CLAUDECODE: "1" })).toEqual({ ANTHROPIC_API_KEY: "k", CLAUDE_CONFIG_DIR: "/d" });
  });
});

describe("mcp over stdio", () => {
  async function startMcp(env = {}) {
    const port = await freePort();
    const browser = await newBrowser();
    const file = join(tempDir(), "pairing.json");
    await addPairing(browser.secret, { file });
    const child = spawn(process.execPath, [CLI, "mcp"], {
      env: { ...process.env, PERSO_XXL_PORTS: `${port}-${port}`, PERSO_XXL_PAIRING_FILE: file, ...env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    cleanups.push(() => child.kill());

    const waiting = new Map();
    const unsolicited = [];
    createInterface({ input: child.stdout }).on("line", (line) => {
      const msg = JSON.parse(line); // anything but JSON on stdout is a bug
      if (waiting.has(msg.id)) waiting.get(msg.id)(msg);
      else unsolicited.push(msg);
    });
    let nextId = 1;
    const request = (method, params) =>
      new Promise((resolve) => {
        const id = nextId++;
        waiting.set(id, resolve);
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      });
    const send = (msg) => child.stdin.write(JSON.stringify(msg) + "\n");
    return { port, browser, child, request, send, unsolicited };
  }

  it("negotiates the protocol and lists every tool", async () => {
    const { request } = await startMcp();
    const init = await request("initialize", { protocolVersion: "2025-03-26", capabilities: {} });
    expect(init.result.protocolVersion).toBe("2025-03-26");
    expect(init.result.capabilities).toEqual({ tools: {} });
    expect(init.result.serverInfo.name).toBe("perso-xxl");
    expect(init.result.instructions).toContain("Perso XXL");

    const unknownVersion = await request("initialize", { protocolVersion: "1999-01-01" });
    expect(unknownVersion.result.protocolVersion).toBe("2025-11-25");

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
    const { port, browser, request } = await startMcp();
    const calls = [];
    const result = { content: [{ type: "text", text: "tab list" }] };
    await connectWhenListening(port, { browser, onCall: (msg) => (calls.push(msg), result) });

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

  it("tells the user to pair when no paired extension connects", async () => {
    const { request } = await startMcp({ PERSO_XXL_EXTENSION_WAIT_MS: "100" });
    const res = await request("tools/call", { name: "list_tabs", arguments: {} });
    expect(res.result.content[0].text).toMatch(/Use from your AI agent/);
  });

  describe("JSON-RPC envelope", () => {
    it("requires jsonrpc 2.0 on requests", async () => {
      const { send, unsolicited } = await startMcp();
      send({ id: 1, method: "ping" });
      send({ jsonrpc: "1.0", id: 2, method: "ping" });
      await until(() => unsolicited.length === 2);
      expect(unsolicited.map((m) => [m.id, m.error?.code])).toEqual([[1, -32600], [2, -32600]]);
    });

    it("rejects request ids that are not a string or a number", async () => {
      const { send, unsolicited } = await startMcp();
      send({ jsonrpc: "2.0", id: { a: 1 }, method: "ping" });
      send({ jsonrpc: "2.0", id: null, method: "ping" });
      send({ jsonrpc: "2.0", id: true, method: "ping" });
      await until(() => unsolicited.length === 3);
      expect(unsolicited.every((m) => m.id === null && m.error.code === -32600)).toBe(true);
    });

    it("accepts string ids and answers with the same id", async () => {
      const { send, unsolicited } = await startMcp();
      send({ jsonrpc: "2.0", id: "abc", method: "ping" });
      await until(() => unsolicited.length === 1);
      expect(unsolicited[0]).toMatchObject({ id: "abc", result: {} });
    });

    it("never answers or runs a notification, even tools/call", async () => {
      const { port, browser, send, request, unsolicited } = await startMcp();
      const calls = [];
      await connectWhenListening(port, { browser, onCall: (msg) => (calls.push(msg), { content: [] }) });
      send({ jsonrpc: "2.0", method: "tools/call", params: { name: "list_tabs", arguments: {} } });
      send({ jsonrpc: "2.0", method: "does/not/exist" });
      send({ method: "tools/call", params: { name: "list_tabs" } });
      await request("ping"); // answered after the notifications were handled
      expect(calls).toEqual([]);
      expect(unsolicited).toEqual([]);
    });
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
