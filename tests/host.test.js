// @vitest-environment node
import { chmodSync, mkdtempSync, rmSync, symlinkSync, statSync, writeFileSync, existsSync, readdirSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { FrameDecoder, encodeFrame } from "../bridge/framing.js";
import { NativeHost, isTrustedCaller } from "../bridge/host.js";
import { connectToHost, listEndpoints, stopHosts } from "../bridge/ipc.js";
import { BrowserRouter } from "../bridge/router.js";
import { defaultContext } from "../bridge/paths.js";
import { readOrCreateToken } from "../bridge/token.js";
import { CHROME_EXTENSION_IDS, FIREFOX_EXTENSION_ID, MAX_TO_EXTENSION_BYTES, MSG, PROTOCOL_VERSION } from "../shared/protocol.js";

const cleanups = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()();
});

const until = async (predicate, timeoutMs = 5000) => {
  const start = Date.now();
  while (!(await predicate())) {
    if (Date.now() - start > timeoutMs) throw new Error("timed out waiting for condition");
    await new Promise((r) => setTimeout(r, 10));
  }
};

function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), "pxxl-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** A user's directories, all under one temp dir. */
function newUser() {
  const root = tempDir();
  const env = { PERSO_XXL_RUN_DIR: join(root, "run"), PERSO_XXL_CONFIG_DIR: join(root, "config"), PERSO_XXL_INSTALL_DIR: join(root, "install") };
  const ctx = { ...defaultContext(), env: { ...process.env, ...env }, home: root };
  return { root, ctx, token: readOrCreateToken(join(root, "config", "token")) };
}

const INSTALL_A = "aaaaaaaaaaaaaaaa";
const INSTALL_B = "bbbbbbbbbbbbbbbb";

/** A native host wired to in-memory pipes, with a fake extension on the other end. */
async function startHost(user, { installId = INSTALL_A, agents = [], pid = process.pid, onCall, hello = true, ...options } = {}) {
  const input = new PassThrough();
  const output = new PassThrough();
  const host = new NativeHost({ input, output, token: user.token, ctx: user.ctx, detectAgents: () => agents, pid, ...options }).start();
  cleanups.push(() => host.close());
  const received = [];
  const decoder = new FrameDecoder();
  output.on("data", (chunk) => {
    for (const message of decoder.push(chunk)) {
      received.push(message);
      if (message.type === MSG.CALL && onCall) {
        const result = onCall(message);
        if (result !== undefined) input.write(encodeFrame({ type: MSG.RESULT, id: message.id, result }));
      }
    }
  });
  const send = (message) => input.write(encodeFrame(message));
  if (hello) {
    send({ type: MSG.HELLO, protocol: PROTOCOL_VERSION, installId, browser: "chrome", extensionVersion: "1.0.0" });
    await until(() => received.some((m) => m.type === MSG.HELLO || m.type === MSG.ERROR));
  }
  return { host, input, output, received, send };
}

const ok = (text) => ({ content: [{ type: "text", text }] });

describe("caller verification", () => {
  it("accepts Chrome's origin argument, with or without the Windows parent window", () => {
    const origin = `chrome-extension://${CHROME_EXTENSION_IDS[0]}/`;
    expect(isTrustedCaller([origin])).toBe(true);
    expect(isTrustedCaller([origin, "--parent-window=1234"])).toBe(true);
  });

  it("accepts Firefox's manifest path + extension id", () => {
    expect(isTrustedCaller(["/home/u/.mozilla/native-messaging-hosts/x.json", FIREFOX_EXTENSION_ID])).toBe(true);
  });

  it("rejects other extensions, a bare run and look-alikes", () => {
    expect(isTrustedCaller([])).toBe(false);
    expect(isTrustedCaller(["chrome-extension://abcdefghijklmnopabcdefghijklmnop/"])).toBe(false);
    expect(isTrustedCaller([`chrome-extension://${CHROME_EXTENSION_IDS[0]}x/`])).toBe(false);
    expect(isTrustedCaller(["moz-extension://perso-xxl@cochon123.github.io"])).toBe(false);
  });
});

describe("token", () => {
  it("is created once with mode 0600 and read back, even when racing", () => {
    const dir = tempDir();
    const file = join(dir, "sub", "token");
    const [a, b] = [readOrCreateToken(file), readOrCreateToken(file)];
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(b).toBe(a);
    if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readdirSync(join(dir, "sub"))).toEqual(["token"]);
  });

  it("refuses malformed, readable and symlinked tokens", () => {
    const dir = tempDir();
    const file = join(dir, "token");
    writeFileSync(file, "garbage", { mode: 0o600 });
    expect(() => readOrCreateToken(file)).toThrow(/Invalid Perso XXL token/);
    writeFileSync(file, "a".repeat(64));
    chmodSync(file, 0o644);
    expect(() => readOrCreateToken(file)).toThrow(/Unsafe Perso XXL token/);
    chmodSync(file, 0o600);
    const link = join(dir, "link");
    symlinkSync(file, link);
    expect(() => readOrCreateToken(link)).toThrow();
  });
});

describe("native host", () => {
  it("answers the hello with its version and the agents it found, then listens in the run dir", async () => {
    const user = newUser();
    const { received } = await startHost(user, { agents: ["claude"] });
    expect(received[0]).toMatchObject({ type: MSG.HELLO, protocol: PROTOCOL_VERSION, agents: ["claude"] });
    const endpoints = listEndpoints(user.ctx);
    expect(endpoints).toHaveLength(1);
    expect(endpoints[0].installId).toBe(INSTALL_A);
    if (process.platform !== "win32") expect(statSync(user.ctx.env.PERSO_XXL_RUN_DIR).mode & 0o777).toBe(0o700);
  });

  it("rejects a hello with another protocol version or a bad install id", async () => {
    const user = newUser();
    const wrong = await startHost(user, { hello: false });
    wrong.send({ type: MSG.HELLO, protocol: 1, installId: INSTALL_A });
    await until(() => wrong.received.length);
    expect(wrong.received[0]).toMatchObject({ type: MSG.ERROR });
    expect(wrong.received[0].message).toMatch(/protocol/);

    const bad = await startHost(user, { hello: false });
    bad.send({ type: MSG.HELLO, protocol: PROTOCOL_VERSION, installId: "../../etc/passwd" });
    await until(() => bad.received.length);
    expect(bad.received[0]).toMatchObject({ type: MSG.ERROR });
    expect(listEndpoints(user.ctx)).toHaveLength(0);
  });

  it("ignores everything before the hello", async () => {
    const user = newUser();
    const { send, received } = await startHost(user, { hello: false });
    send({ type: MSG.RESULT, id: "1", result: ok("x") });
    send({ type: MSG.AGENTS });
    await new Promise((r) => setTimeout(r, 100));
    expect(received).toEqual([]);
  });

  it("exits (closes) when the extension's stdin ends, and removes its socket", async () => {
    const user = newUser();
    const { host, input } = await startHost(user);
    expect(listEndpoints(user.ctx)).toHaveLength(1);
    const closed = new Promise((resolve) => host.once("close", resolve));
    input.end();
    await closed;
    expect(listEndpoints(user.ctx)).toHaveLength(0);
  });

  it("closes on a corrupt or oversize frame", async () => {
    const user = newUser();
    const { host, input } = await startHost(user);
    const closed = new Promise((resolve) => host.once("close", resolve));
    const header = Buffer.alloc(4);
    header.writeUInt32LE(0xffffffff, 0);
    input.write(header);
    await closed;
  });

  it("relays calls from an authenticated IPC client to the extension and results back", async () => {
    const user = newUser();
    const { received } = await startHost(user, { onCall: (m) => ok(`ran ${m.tool} ${JSON.stringify(m.args)}`) });
    const [endpoint] = listEndpoints(user.ctx);
    const messages = [];
    const { socket, welcome } = await connectToHost(endpoint, { token: user.token, onMessage: (m) => messages.push(m) });
    cleanups.push(() => socket.destroy());
    expect(welcome).toMatchObject({ installId: INSTALL_A, browser: "chrome", extensionVersion: "1.0.0" });
    expect(welcome.features).toContain("cancel");
    socket.write(`${JSON.stringify({ type: MSG.CALL, id: "c1", tool: "list_tabs", args: { x: 1 } })}\n`);
    await until(() => messages.length);
    expect(messages[0]).toEqual({ type: MSG.RESULT, id: "c1", result: ok('ran list_tabs {"x":1}') });
    const call = received.find((m) => m.type === MSG.CALL);
    expect(call).toMatchObject({ tool: "list_tabs", args: { x: 1 } });
    expect(call.lockTabId).toBeUndefined();
  });

  it("passes a client's tab lock on to the extension", async () => {
    const user = newUser();
    const { received } = await startHost(user, { onCall: () => ok("x") });
    const [endpoint] = listEndpoints(user.ctx);
    const messages = [];
    const { socket } = await connectToHost(endpoint, { token: user.token, lockTabId: 7, onMessage: (m) => messages.push(m) });
    cleanups.push(() => socket.destroy());
    socket.write(`${JSON.stringify({ type: MSG.CALL, id: "c1", tool: "read_page", args: {} })}\n`);
    await until(() => messages.length);
    expect(received.find((m) => m.type === MSG.CALL).lockTabId).toBe(7);
  });

  it("keeps concurrent calls from two clients apart", async () => {
    const user = newUser();
    const held = [];
    const { input } = await startHost(user, { onCall: (m) => (held.push(m), undefined) });
    const [endpoint] = listEndpoints(user.ctx);
    const [m1, m2] = [[], []];
    const a = await connectToHost(endpoint, { token: user.token, onMessage: (m) => m1.push(m) });
    const b = await connectToHost(endpoint, { token: user.token, onMessage: (m) => m2.push(m) });
    cleanups.push(() => (a.socket.destroy(), b.socket.destroy()));
    a.socket.write(`${JSON.stringify({ type: MSG.CALL, id: "same", tool: "t1", args: {} })}\n`);
    b.socket.write(`${JSON.stringify({ type: MSG.CALL, id: "same", tool: "t2", args: {} })}\n`);
    await until(() => held.length === 2);
    // answer in reverse order
    for (const call of [...held].reverse()) input.write(encodeFrame({ type: MSG.RESULT, id: call.id, result: ok(call.tool) }));
    await until(() => m1.length && m2.length);
    expect(m1[0].result).toEqual(ok("t1"));
    expect(m2[0].result).toEqual(ok("t2"));
  });

  it("rejects clients with no token or a wrong token, and drops silent ones", async () => {
    const user = newUser();
    const { received } = await startHost(user, { authTimeoutMs: 150, onCall: () => ok("never") });
    const [endpoint] = listEndpoints(user.ctx);
    await expect(connectToHost(endpoint, { token: "0".repeat(64) })).rejects.toThrow(/Unauthorized/);
    await expect(connectToHost(endpoint, { token: undefined })).rejects.toThrow(/Unauthorized/);
    // sends a call without authenticating first
    const { connect } = await import("node:net");
    const raw = connect(endpoint.path).on("error", () => {});
    raw.resume();
    cleanups.push(() => raw.destroy());
    await new Promise((resolve) => raw.once("connect", resolve));
    raw.write(`${JSON.stringify({ type: MSG.CALL, id: "x", tool: "list_tabs", args: {} })}\n`);
    await new Promise((resolve) => raw.once("close", resolve));
    expect(received.filter((m) => m.type === MSG.CALL)).toEqual([]);
    // silent client is dropped after the auth timeout
    const silent = connect(endpoint.path).on("error", () => {});
    silent.resume();
    cleanups.push(() => silent.destroy());
    await new Promise((resolve) => silent.once("close", resolve));
  });

  it("fails calls clearly when the extension does not answer in time", async () => {
    const user = newUser();
    await startHost(user, { callTimeoutMs: 100, onCall: () => undefined });
    const [endpoint] = listEndpoints(user.ctx);
    const messages = [];
    const { socket } = await connectToHost(endpoint, { token: user.token, onMessage: (m) => messages.push(m) });
    cleanups.push(() => socket.destroy());
    socket.write(`${JSON.stringify({ type: MSG.CALL, id: "slow", tool: "screenshot", args: {} })}\n`);
    await until(() => messages.length);
    expect(messages[0].result.isError).toBe(true);
    expect(messages[0].result.content[0].text).toMatch(/did not answer screenshot/);
  });

  it("fails a call whose message would exceed the 1 MB limit to the extension, instead of sending it", async () => {
    const user = newUser();
    const { received } = await startHost(user, { onCall: () => ok("x") });
    const [endpoint] = listEndpoints(user.ctx);
    const messages = [];
    const { socket } = await connectToHost(endpoint, { token: user.token, onMessage: (m) => messages.push(m) });
    cleanups.push(() => socket.destroy());
    socket.write(`${JSON.stringify({ type: MSG.CALL, id: "big", tool: "save_modification", args: { css: "x".repeat(MAX_TO_EXTENSION_BYTES) } })}\n`);
    await until(() => messages.length);
    expect(messages[0].result.isError).toBe(true);
    expect(messages[0].result.content[0].text).toMatch(/too large/);
    expect(received.filter((m) => m.type === MSG.CALL)).toEqual([]);
  });

  it("truncates an over-long agent text event rather than exceeding the 1 MB limit", async () => {
    const user = newUser();
    const { host, received } = await startHost(user);
    const sent = host.sendTo(null, { type: MSG.AGENT_EVENT, id: "r", event: { kind: "text", text: "é".repeat(900_000) } });
    expect(sent).toBe(true);
    await until(() => received.some((m) => m.type === MSG.AGENT_EVENT));
    const event = received.find((m) => m.type === MSG.AGENT_EVENT).event;
    expect(event.text.length).toBeLessThan(900_000);
    expect(event.text).toMatch(/truncated/);
    expect(Buffer.byteLength(JSON.stringify(received.find((m) => m.type === MSG.AGENT_EVENT)))).toBeLessThanOrEqual(MAX_TO_EXTENSION_BYTES);
  });

  it("emits agent_run / agent_cancel from the extension, and answers an agents refresh", async () => {
    const user = newUser();
    const { host, send, received } = await startHost(user, { agents: ["codex"] });
    const seen = [];
    host.on(MSG.AGENT_RUN, (msg, ext) => seen.push(["run", msg.id, ext.installId]));
    host.on(MSG.AGENT_CANCEL, (msg) => seen.push(["cancel", msg.id]));
    send({ type: MSG.AGENT_RUN, id: "r1", agent: "codex", prompt: "p", tabId: 2 });
    send({ type: MSG.AGENT_CANCEL, id: "r1" });
    send({ type: MSG.AGENTS });
    await until(() => received.some((m) => m.type === MSG.AGENTS));
    expect(seen).toEqual([["run", "r1", INSTALL_A], ["cancel", "r1"]]);
    expect(received.find((m) => m.type === MSG.AGENTS).agents).toEqual(["codex"]);
  });
});

describe("browser router (the MCP server's side)", () => {
  const newRouter = (user, options = {}) => {
    const router = new BrowserRouter({ ctx: user.ctx, token: () => user.token, extensionWaitMs: 300, pollMs: 20, ...options });
    cleanups.push(() => router.close());
    return router;
  };

  it("discovers a host, calls a tool through it and returns the extension's result", async () => {
    const user = newUser();
    await startHost(user, { onCall: (m) => ok(`browser A ${m.tool}`) });
    const router = newRouter(user);
    expect(await router.call("list_tabs", {})).toEqual(ok("browser A list_tabs"));
  });

  it("waits for a browser that appears after the MCP server started", async () => {
    const user = newUser();
    const router = newRouter(user, { extensionWaitMs: 5000 });
    const pending = router.call("list_tabs", {});
    await new Promise((r) => setTimeout(r, 150));
    await startHost(user, { onCall: () => ok("late") });
    expect(await pending).toEqual(ok("late"));
  });

  it("fails with a helpful message when no browser shows up in time", async () => {
    const user = newUser();
    await expect(newRouter(user, { extensionWaitMs: 100 }).call("list_tabs", {})).rejects.toThrow(/Open your browser with the Perso XXL extension installed.*setup/s);
  });

  it("removes a stale socket whose host died, and still reaches the live one", async () => {
    const user = newUser();
    // a socket file nobody listens on: bind then close without unlinking
    const run = user.ctx.env.PERSO_XXL_RUN_DIR;
    await startHost(user, { installId: INSTALL_B, onCall: () => ok("live") });
    const stale = join(run, `${INSTALL_A}-99999.sock`);
    const dead = createServer();
    await new Promise((resolve) => dead.listen(stale, resolve));
    dead.close();
    await until(() => !dead.listening);
    expect(listEndpoints(user.ctx)).toHaveLength(existsSync(stale) ? 2 : 1);
    const router = newRouter(user);
    expect(await router.call("list_tabs", {})).toEqual(ok("live"));
    await until(() => !existsSync(stale));
  });

  it("sticks to the first browser it used, even when the other becomes more recently active", async () => {
    const user = newUser();
    await startHost(user, { installId: INSTALL_A, pid: 1001, onCall: () => ok("A") });
    const router = newRouter(user);
    expect(await router.call("list_tabs", {})).toEqual(ok("A"));
    await startHost(user, { installId: INSTALL_B, pid: 1002, onCall: () => ok("B") });
    await router.refresh();
    expect(await router.call("list_tabs", {})).toEqual(ok("A"));
    expect(router.pinInstallId).toBe(INSTALL_A);
  });

  it("with --browser, uses only that browser and never falls back", async () => {
    const user = newUser();
    await startHost(user, { installId: INSTALL_A, pid: 1001, onCall: () => ok("A") });
    await startHost(user, { installId: INSTALL_B, pid: 1002, onCall: () => ok("B") });
    expect(await newRouter(user, { pinInstallId: INSTALL_B }).call("t", {})).toEqual(ok("B"));
    const missing = newRouter(user, { pinInstallId: "cccccccccccccccc", extensionWaitMs: 100 });
    await expect(missing.call("t", {})).rejects.toThrow(/no longer connected/);
  });

  it("refuses to send an old session's call to another host after disconnect", async () => {
    const user = newUser();
    const a = await startHost(user, { installId: INSTALL_A, pid: 1001, onCall: () => ok("A") });
    const router = newRouter(user);
    expect(await router.call("t", {})).toEqual(ok("A"));
    await startHost(user, { installId: INSTALL_B, pid: 1002, onCall: () => ok("B") });
    a.host.close();
    await until(() => ![...router.hosts.values()].some((h) => h.installId === INSTALL_A));
    await startHost(user, { installId: INSTALL_A, pid: 1003, onCall: () => ok("replacement") });
    await expect(router.call("read_page", { tabId: 1 })).rejects.toThrow(/Start a new agent session/);
  });

  it("rejects copied profile IDs unless the exact host instance is named", async () => {
    const user = newUser();
    await startHost(user, { pid: 1001, onCall: () => ok("A") });
    const copy = await startHost(user, { pid: 1002, onCall: () => ok("copy") });
    await expect(newRouter(user, { pinInstallId: INSTALL_A }).call("t", {})).rejects.toThrow(/More than one browser profile/);
    expect(await newRouter(user, { pinInstallId: INSTALL_A, pinInstanceId: copy.host.ext.instanceId }).call("t", {})).toEqual(ok("copy"));
  });

  it("stops an active host and its existing MCP connections during uninstall", async () => {
    const user = newUser();
    const { host } = await startHost(user, { onCall: () => ok("A") });
    const router = newRouter(user);
    expect(await router.call("t", {})).toEqual(ok("A"));
    expect(await stopHosts(user.ctx)).toEqual([]);
    await until(() => host.closed && router.hosts.size === 0);
    await expect(router.call("t", {})).rejects.toThrow(/no longer connected/);
  });

  it("announces its tab lock so the host passes it on", async () => {
    const user = newUser();
    const { received } = await startHost(user, { onCall: () => ok("x") });
    await newRouter(user, { lockTabId: 9 }).call("read_page", {});
    expect(received.find((m) => m.type === MSG.CALL).lockTabId).toBe(9);
  });

  it("tells the browser to cancel a save_javascript call when the caller aborts", async () => {
    const user = newUser();
    const { received } = await startHost(user, { onCall: () => undefined });
    const router = newRouter(user);
    const abort = new AbortController();
    const pending = router.call("save_javascript", { title: "t" }, { signal: abort.signal });
    const settled = expect(pending).rejects.toThrow(/cancelled/);
    await until(() => received.some((m) => m.type === MSG.CALL));
    abort.abort();
    await settled;
    await until(() => received.some((m) => m.type === MSG.CANCEL_CALL));
    expect(received.find((m) => m.type === MSG.CANCEL_CALL).id).toBe(received.find((m) => m.type === MSG.CALL).id);
  });

  it("refuses save_javascript through a helper that does not announce cancellation", async () => {
    const user = newUser();
    await startHost(user, { onCall: () => ok("x") });
    const router = newRouter(user);
    await router.call("list_tabs", {});
    for (const host of router.hosts.values()) host.welcome.features = ["images"];
    await expect(router.call("save_javascript", { title: "t" })).rejects.toThrow(/out of date.*setup/s);
    for (const host of router.hosts.values()) delete host.welcome.features;
    await expect(router.call("save_javascript", { title: "t" })).rejects.toThrow(/out of date/);
    await expect(router.call("list_tabs", {})).resolves.toEqual(ok("x"));
  });

  it("refuses save_javascript from an MCP server that does not advertise cancellation", async () => {
    const user = newUser();
    const { received } = await startHost(user, { onCall: () => ok("x") });
    const [endpoint] = listEndpoints(user.ctx);
    const messages = [];
    const { socket } = await connectToHost(endpoint, { token: user.token, features: [], onMessage: (m) => messages.push(m) });
    cleanups.push(() => socket.destroy());
    socket.write(`${JSON.stringify({ type: MSG.CALL, id: "old", tool: "save_javascript", args: {} })}\n`);
    socket.write(`${JSON.stringify({ type: MSG.CALL, id: "fine", tool: "list_tabs", args: {} })}\n`);
    await until(() => messages.length >= 2);
    const old = messages.find((m) => m.id === "old");
    expect(old.result.isError).toBe(true);
    expect(old.result.content[0].text).toMatch(/out of date.*setup.*restart the agent/s);
    expect(received.filter((m) => m.type === MSG.CALL).map((m) => m.tool)).toEqual(["list_tabs"]);
    expect(messages.find((m) => m.id === "fine").result).toEqual(ok("x"));
  });

  it("does not forward cancellation of other tools, and rejects an already aborted call", async () => {
    const user = newUser();
    const { received } = await startHost(user, { onCall: () => undefined });
    const router = newRouter(user);
    const abort = new AbortController();
    const pending = router.call("screenshot", {}, { signal: abort.signal });
    const settled = expect(pending).rejects.toThrow(/cancelled/);
    await until(() => received.some((m) => m.type === MSG.CALL));
    abort.abort();
    await settled;
    await new Promise((r) => setTimeout(r, 100));
    expect(received.some((m) => m.type === MSG.CANCEL_CALL)).toBe(false);
    await expect(router.call("screenshot", {}, { signal: AbortSignal.abort() })).rejects.toThrow(/cancelled/);
  });

  it("fails an in-flight call when the host goes away", async () => {
    const user = newUser();
    const { host } = await startHost(user, { onCall: () => undefined });
    const router = newRouter(user);
    const pending = router.call("screenshot", {});
    await new Promise((r) => setTimeout(r, 150));
    host.close();
    await expect(pending).rejects.toThrow(/disconnected/);
  });

  it("is refused by a host when its token is wrong", async () => {
    const user = newUser();
    await startHost(user, { onCall: () => ok("x") });
    const router = newRouter(user, { extensionWaitMs: 100, token: () => "f".repeat(64) });
    await expect(router.call("list_tabs", {})).rejects.toThrow(/Open your browser/);
  });
});
