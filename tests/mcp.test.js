// @vitest-environment node
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { parseNpmShim, resolveAgent } from "../bridge/executables.js";
import { FrameDecoder, encodeFrame } from "../bridge/framing.js";
import { NativeHost } from "../bridge/host.js";
import { agentEnv } from "../bridge/local-agents.js";
import { defaultContext } from "../bridge/paths.js";
import { readOrCreateToken } from "../bridge/token.js";
import { MSG, PROTOCOL_VERSION } from "../shared/protocol.js";
import { TOOL_NAMES } from "../shared/tools.js";

const CLI = fileURLToPath(new URL("../bridge/cli.js", import.meta.url));

const cleanups = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()();
});

async function until(predicate, timeoutMs = 5000) {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error("timed out waiting for condition");
    await new Promise((r) => setTimeout(r, 10));
  }
}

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

describe("agent CLI lookup", () => {
  const tempDir = () => {
    const dir = mkdtempSync(join(tmpdir(), "pxxl-agent-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    return dir;
  };

  it("falls back to the paths setup recorded when PATH does not have the CLI", () => {
    const dir = tempDir();
    const recorded = { command: process.execPath, args: ["--flag"] };
    expect(resolveAgent("claude", { claude: recorded }, { PATH: dir }, "linux")).toEqual(recorded);
    expect(resolveAgent("claude", { claude: { command: join(dir, "gone") } }, { PATH: dir }, "linux")).toBeNull();
    expect(resolveAgent("claude", {}, { PATH: dir }, "linux")).toBeNull();
  });

  it("prefers what is on PATH over the recorded path", () => {
    const dir = tempDir();
    const bin = join(dir, "codex");
    writeFileSync(bin, "#!/bin/sh\n", { mode: 0o755 });
    expect(resolveAgent("codex", { codex: { command: process.execPath } }, { PATH: dir }, "linux")).toEqual({ command: bin, args: [] });
  });
});

describe("mcp over stdio", () => {
  /** Starts `cli.js mcp` against a private run dir; `startBrowser(onCall)` adds a fake browser's native host to it. */
  async function startMcp(env = {}) {
    const root = mkdtempSync(join(tmpdir(), "pxxl-mcp-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const dirs = { PERSO_XXL_RUN_DIR: join(root, "run"), PERSO_XXL_CONFIG_DIR: join(root, "config") };
    const ctx = { ...defaultContext(), env: { ...process.env, ...dirs }, home: root };
    const child = spawn(process.execPath, [CLI, "mcp"], { env: { ...process.env, ...dirs, ...env }, stdio: ["pipe", "pipe", "pipe"] });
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

    /** `onCall` may return nothing to leave a call unanswered; every other message is recorded in `seen`. */
    const startBrowser = async (onCall, seen = []) => {
      const input = new PassThrough();
      const output = new PassThrough();
      const host = new NativeHost({ input, output, token: readOrCreateToken(join(root, "config", "token")), ctx }).start();
      cleanups.push(() => host.close());
      const decoder = new FrameDecoder();
      output.on("data", (chunk) => {
        for (const message of decoder.push(chunk)) {
          seen.push(message);
          if (message.type !== MSG.CALL) continue;
          const result = onCall(message);
          if (result !== undefined) input.write(encodeFrame({ type: MSG.RESULT, id: message.id, result }));
        }
      });
      const hello = new Promise((resolve) => output.once("data", resolve));
      input.write(encodeFrame({ type: MSG.HELLO, protocol: PROTOCOL_VERSION, installId: "aaaaaaaaaaaaaaaa", browser: "chrome", extensionVersion: "1" }));
      await hello;
      return host;
    };
    return { child, request, send, unsolicited, startBrowser };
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
    expect(list.result.tools).toHaveLength(12);
  });

  it("returns JSON-RPC errors for unknown methods", async () => {
    const { request } = await startMcp();
    const res = await request("does/not/exist");
    expect(res.error.code).toBe(-32601);
  });

  it("round-trips tools/call through a fake extension", async () => {
    const { startBrowser, request } = await startMcp();
    const calls = [];
    const result = { content: [{ type: "text", text: "tab list" }] };
    await startBrowser((msg) => (calls.push(msg), result));

    const res = await request("tools/call", { name: "list_tabs", arguments: {} });
    expect(res.result).toEqual(result);
    expect(calls[0]).toMatchObject({ tool: "list_tabs", args: {} });
  });

  it("forwards notifications/cancelled to the browser as a cancelled call, and never answers it", async () => {
    const { startBrowser, request, send, unsolicited } = await startMcp();
    const seen = [];
    await startBrowser(() => undefined, seen);
    const pending = request("tools/call", { name: "save_javascript", arguments: { title: "t", description: "d", javascript: "1;" } });
    let answered = false;
    pending.then(() => (answered = true));
    await until(() => seen.some((m) => m.type === MSG.CALL));
    const call = seen.find((m) => m.type === MSG.CALL);
    send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 1, reason: "user" } });
    await until(() => seen.some((m) => m.type === MSG.CANCEL_CALL));
    expect(seen.find((m) => m.type === MSG.CANCEL_CALL)).toEqual({ type: MSG.CANCEL_CALL, id: call.id });
    // Cancelled requests get no response, and the server keeps working.
    const ping = await request("ping");
    expect(ping.result).toEqual({});
    expect(answered).toBe(false);
    expect(unsolicited).toEqual([]);
  });

  it("ignores a cancellation for an unknown request", async () => {
    const { startBrowser, request, send } = await startMcp();
    const seen = [];
    await startBrowser(() => ({ content: [{ type: "text", text: "ok" }] }), seen);
    send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 99 } });
    expect((await request("tools/call", { name: "list_tabs", arguments: {} })).result.content[0].text).toBe("ok");
    expect(seen.some((m) => m.type === MSG.CANCEL_CALL)).toBe(false);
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

  it("tells the user how to fix a missing helper or extension", async () => {
    const { request } = await startMcp({ PERSO_XXL_EXTENSION_WAIT_MS: "100" });
    const res = await request("tools/call", { name: "list_tabs", arguments: {} });
    expect(res.result.content[0].text).toMatch(/Open your browser with the Perso XXL extension installed/);
    expect(res.result.content[0].text).toMatch(/npx -y github:cochon123\/Perso-XXL setup/);
    expect(res.result.content[0].text).not.toMatch(/pair/i);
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
      const { startBrowser, send, request, unsolicited } = await startMcp();
      const calls = [];
      await startBrowser((msg) => (calls.push(msg), { content: [] }));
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
