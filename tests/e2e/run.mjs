#!/usr/bin/env node
// Perso XXL end-to-end test.
//
// Chain under test: real Chromium (headless, with the built extension loaded) <-> bridge
// (`node bridge/cli.js mcp`, MCP over stdio) <-> optional headless Claude Code agent run.
//
// Usage:
//   node tests/e2e/run.mjs                     # build, deterministic steps, then 2 agent runs
//   node tests/e2e/run.mjs --skip-build       # reuse dist/chrome
//   node tests/e2e/run.mjs --skip-agent       # only the deterministic MCP steps (no subscription use)
//   node tests/e2e/run.mjs --agent-runs=1
// Env: PXXL_CHROME=/path/to/chrome overrides the Chromium binary.
//
// Exit code 0 only if every step passed.

import { execFileSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { runUiChecks } from "./ui-checks.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..", "..");
const BRIDGE = join(ROOT, "bridge", "cli.js");
const EXT_DIR = join(ROOT, "dist", "chrome");
const CHROME = process.env.PXXL_CHROME ?? "/home/cochon/.cache/ms-playwright/chromium-1255/chrome-linux64/chrome";
const SHOT_DIR = process.env.PXXL_SHOT_DIR ?? "/tmp/pxxl-ui-shots";
const argv = new Set(process.argv.slice(2));
const AGENT_RUNS = Number((process.argv.find((a) => a.startsWith("--agent-runs=")) ?? "--agent-runs=2").split("=")[1]);

const EXPECTED_TOOLS = [
  "list_tabs", "read_page", "find_elements", "get_user_selection", "screenshot", "preview_modification",
  "clear_preview", "save_modification", "list_modifications", "set_modification_enabled", "delete_modification",
];
const EXPECTED_MRBEAST = 5; // channel "MrBeast" cards in fixture.html
const AGENT_PROMPT = "On my open browser tab (the fixture page), hide the Shorts shelf and every video from MrBeast. Save it.";

// ------------------------------------------------------------------ reporting

let failures = 0;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (line) => console.log(line);

async function check(name, fn) {
  const t = Date.now();
  try {
    const detail = await fn();
    log(`PASS ${name}${detail ? ` - ${detail}` : ""} [${Date.now() - t} ms]`);
  } catch (err) {
    failures++;
    log(`FAIL ${name} - ${err.message}`);
  }
}

function expect(cond, message) {
  if (!cond) throw new Error(message);
}

async function waitFor(fn, timeoutMs = 10_000, every = 250) {
  const end = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < end) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (err) {
      lastErr = err;
    }
    await sleep(every);
  }
  throw new Error(`condition not met within ${timeoutMs} ms${lastErr ? ` (last error: ${lastErr.message})` : ""}`);
}

// ------------------------------------------------------------------ fixture server

async function startFixture() {
  const html = await readFile(join(HERE, "fixture.html"));
  const server = createServer((req, res) => {
    const path = req.url.split("?")[0];
    if (path === "/" || path === "/fixture.html") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      res.end(html);
    } else {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { server, url: `http://127.0.0.1:${server.address().port}/` };
}

// ------------------------------------------------------------------ MCP client over the bridge's stdio

function startBridge(command, env) {
  const child = spawn(process.execPath, [BRIDGE, command], { cwd: ROOT, env: { ...process.env, ...env }, stdio: ["pipe", "pipe", "pipe"] });
  const pending = new Map();
  const logs = [];
  let nextId = 1;

  createInterface({ input: child.stdout }).on("line", (line) => {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      logs.push(`BAD STDOUT LINE: ${line}`);
      return;
    }
    const p = pending.get(msg.id);
    if (!p) return;
    pending.delete(msg.id);
    if (msg.error) p.reject(new Error(`JSON-RPC error: ${JSON.stringify(msg.error)}`));
    else p.resolve(msg.result);
  });
  createInterface({ input: child.stderr }).on("line", (line) => logs.push(line));

  const request = (method, params, timeoutMs = 90_000) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`${method} timed out after ${timeoutMs} ms`));
      }, timeoutMs);
      pending.set(id, {
        resolve: (r) => (clearTimeout(timer), resolve(r)),
        reject: (e) => (clearTimeout(timer), reject(e)),
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });

  return {
    child,
    logs,
    request,
    notify: (method, params) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`),
    call: (name, args = {}) => request("tools/call", { name, arguments: args }),
    close() {
      try {
        child.stdin.end();
      } catch {}
      child.kill("SIGTERM");
    },
  };
}

/** Text of an MCP result. */
const textOf = (result) => (result.content ?? []).map((c) => c.text ?? "").join("\n");

/** Pages' text is wrapped in <page_content>; return the JSON inside it. */
function untrustedJson(result) {
  const text = textOf(result);
  const m = /<page_content[^>]*>\n([\s\S]*)\n<\/page_content>/.exec(text);
  return JSON.parse(m ? m[1] : text);
}

// ------------------------------------------------------------------ minimal CDP client (Node built-in WebSocket)

class Cdp {
  constructor(url) {
    this.ws = new WebSocket(url);
    this.id = 0;
    this.pending = new Map();
    this.listeners = new Map();
    this.opened = new Promise((resolve, reject) => {
      this.ws.onopen = resolve;
      this.ws.onerror = () => reject(new Error(`CDP connect failed: ${url}`));
    });
    this.ws.onmessage = (ev) => {
      const m = JSON.parse(typeof ev.data === "string" ? ev.data : ev.data.toString());
      if (m.id && this.pending.has(m.id)) {
        const p = this.pending.get(m.id);
        this.pending.delete(m.id);
        if (m.error) p.reject(new Error(`CDP ${m.error.message}`));
        else p.resolve(m.result);
      } else if (m.method && this.listeners.has(m.method)) {
        for (const fn of this.listeners.get(m.method)) fn(m.params);
      }
    };
  }

  /** `sessionId` addresses a target attached through this (browser-level) connection with flatten:true. */
  async send(method, params = {}, sessionId) {
    await this.opened;
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params, ...(sessionId && { sessionId }) }));
    });
  }

  waitEvent(method, timeoutMs = 15_000) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`no ${method} within ${timeoutMs} ms`)), timeoutMs);
      const fn = (params) => {
        clearTimeout(timer);
        this.listeners.set(method, (this.listeners.get(method) ?? []).filter((f) => f !== fn));
        resolve(params);
      };
      this.listeners.set(method, [...(this.listeners.get(method) ?? []), fn]);
    });
  }

  async eval(expression) {
    const r = await this.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result.value;
  }

  close() {
    try {
      this.ws.close();
    } catch {}
  }
}

// ------------------------------------------------------------------ browser

async function launchChrome(profileDir, extDir) {
  const started = Date.now();
  const child = spawn(
    CHROME,
    [
      "--headless=new",
      // The Chromium sandbox cannot start here (AppArmor blocks unprivileged user namespaces).
      // This browser only loads the local build and a local fixture, with a throwaway profile.
      "--no-sandbox",
      `--user-data-dir=${profileDir}`,
      `--load-extension=${extDir}`,
      `--disable-extensions-except=${extDir}`,
      "--remote-debugging-port=0",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-gpu",
      "--window-size=1280,900",
      "about:blank",
    ],
    { stdio: ["ignore", "ignore", "pipe"] },
  );
  let stderrTail = "";
  child.stderr.on("data", (d) => (stderrTail = (stderrTail + d).slice(-4000)));
  child.stderrTail = () => stderrTail;
  const port = await waitFor(async () => Number((await readFile(join(profileDir, "DevToolsActivePort"), "utf8")).split("\n")[0]), 30_000, 200);
  return { child, port, started };
}

async function jsonList(port) {
  return (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
}

/** CDP session on Perso XXL's service worker (Chromium also ships its own extensions with workers). */
async function connectToWorker(port) {
  for (const target of (await jsonList(port)).filter((t) => t.type === "service_worker" && t.url.startsWith("chrome-extension://"))) {
    const cdp = new Cdp(target.webSocketDebuggerUrl);
    if ((await cdp.eval("chrome.runtime.getManifest().name")) === "Perso XXL") return cdp;
    cdp.close();
  }
  throw new Error("extension service worker not found");
}

async function attachToPage(port, matches) {
  const target = await waitFor(async () => (await jsonList(port)).find((t) => t.type === "page" && matches(t)), 15_000);
  const cdp = new Cdp(target.webSocketDebuggerUrl);
  await cdp.send("Page.enable");
  await waitFor(() => cdp.eval("document.readyState === 'complete'"), 15_000);
  return cdp;
}

async function openTab(port, url) {
  const version = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
  const browser = new Cdp(version.webSocketDebuggerUrl);
  const { targetId } = await browser.send("Target.createTarget", { url });
  browser.close();
  return attachToPage(port, (t) => t.id === targetId);
}

/** The extension's own pages cannot be opened from outside, so ask the service worker to. */
async function openExtensionPage(port, path) {
  const worker = await connectToWorker(port);
  let url;
  try {
    url = await worker.eval(`(async () => { const url = chrome.runtime.getURL(${JSON.stringify(path)}); await chrome.tabs.create({ url }); return url; })()`);
  } finally {
    worker.close();
  }
  return attachToPage(port, (t) => t.url === url);
}

async function openPage(port, url) {
  const cdp = await openTab(port, url);
  await waitFor(() => cdp.eval("!!document.querySelector('.video-card')"), 15_000);
  return cdp;
}

async function reloadPage(cdp) {
  const loaded = cdp.waitEvent("Page.loadEventFired", 20_000);
  await cdp.send("Page.reload", { ignoreCache: true });
  await loaded;
  await waitFor(() => cdp.eval("!!document.querySelector('.video-card')"), 10_000);
}

/** Clears saved modifications via the extension's service worker (test reset). */
async function resetExtensionStorage(port) {
  const cdp = await connectToWorker(port);
  try {
    await cdp.eval("chrome.storage.local.set({ modifications: {} }).then(() => true)");
  } finally {
    cdp.close();
  }
}

async function savedModifications(port) {
  const cdp = await connectToWorker(port);
  try {
    return JSON.parse(await cdp.eval("chrome.storage.local.get('modifications').then(r => JSON.stringify(r.modifications ?? {}))"));
  } finally {
    cdp.close();
  }
}

/** What the user sees on the fixture page, read from the real DOM. */
async function pageState(cdp) {
  return JSON.parse(
    await cdp.eval(`JSON.stringify({
      shelf: document.querySelector('#shorts-shelf') ? getComputedStyle(document.querySelector('#shorts-shelf')).display : 'missing',
      cards: [...document.querySelectorAll('.video-card')].map(c => ({
        title: c.querySelector('h3').textContent,
        channel: c.querySelector('.channel').textContent.trim(),
        hidden: getComputedStyle(c).display === 'none'
      }))
    })`),
  );
}

const shelfHidden = (s) => s.shelf === "none";
const shelfVisible = (s) => s.shelf !== "none" && s.shelf !== "missing";
const mrbeastCards = (s) => s.cards.filter((c) => c.channel === "MrBeast");
const otherCards = (s) => s.cards.filter((c) => c.channel !== "MrBeast");
const hiddenCount = (s) => s.cards.filter((c) => c.hidden).length;
const allVisible = (s) => s.cards.every((c) => !c.hidden);
const filterApplied = (s) =>
  mrbeastCards(s).length === EXPECTED_MRBEAST && mrbeastCards(s).every((c) => c.hidden) && otherCards(s).every((c) => !c.hidden);
const describe = (s) =>
  `shelf display=${s.shelf}, cards hidden ${hiddenCount(s)}/${s.cards.length} (MrBeast ${mrbeastCards(s).filter((c) => c.hidden).length}/${mrbeastCards(s).length}, others hidden ${otherCards(s).filter((c) => c.hidden).length})`;

async function expectState(cdp, label, pred, timeoutMs = 10_000) {
  let last = null;
  try {
    return await waitFor(async () => {
      last = await pageState(cdp);
      return pred(last) ? last : null;
    }, timeoutMs);
  } catch {
    throw new Error(`${label}: ${last ? describe(last) : "no page state"}`);
  }
}

// ------------------------------------------------------------------ chat panel UI checks (ui-checks.mjs)

/** Lets ui-checks.mjs drive this Chromium: the page over its own CDP session, the panel iframe over a second one. */
async function chromiumUiEnv({ port, page, tabId, bridge }) {
  const version = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
  const browser = new Cdp(version.webSocketDebuggerUrl);
  let panelSession = null;
  let panelOrigin = null;

  const panelEval = async (expression, { gesture = false } = {}) => {
    const r = await browser.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true, userGesture: gesture }, panelSession);
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result.value;
  };
  const key = (target, sessionId, params) => target.send("Input.dispatchKeyEvent", params, sessionId);

  return {
    browser: "chromium",
    canSend: true,
    check,
    expect,
    waitFor,
    sleep,
    log,
    textOf,
    callTool: (name, args) => bridge.call(name, { tabId, ...args }),
    page: {
      eval: (expression) => page.eval(expression),
      move: (x, y) => page.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y }),
      async click(x, y, { shift = false } = {}) {
        const modifiers = shift ? 8 : 0;
        await page.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y, modifiers });
        await page.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1, modifiers });
        await page.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1, modifiers });
      },
      async key(name) {
        const codes = { Escape: 27, Enter: 13 };
        const base = { key: name, code: name, windowsVirtualKeyCode: codes[name] };
        await key(page, undefined, { type: "keyDown", ...base });
        await key(page, undefined, { type: "keyUp", ...base });
      },
    },
    panel: {
      eval: panelEval,
      /** Run `expression` (which writes to the clipboard) with clipboard permission and a user gesture. */
      async writeClipboard(expression) {
        await browser.send("Browser.grantPermissions", { origin: panelOrigin, permissions: ["clipboardReadWrite", "clipboardSanitizedWrite"] });
        await panelEval(expression, { gesture: true });
      },
      async paste() {
        const base = { key: "v", code: "KeyV", windowsVirtualKeyCode: 86, modifiers: 2, commands: ["paste"] };
        await key(browser, panelSession, { type: "keyDown", ...base });
        await key(browser, panelSession, { type: "keyUp", ...base });
      },
    },
    async open() {
      const worker = await connectToWorker(port);
      try {
        await worker.eval(`chrome.tabs.sendMessage(${tabId}, { type: "pxxl:toggle-panel" }).then(() => "ok")`);
      } finally {
        worker.close();
      }
      const target = await waitFor(async () => {
        const { targetInfos } = await browser.send("Target.getTargets");
        return targetInfos.find((t) => t.type === "iframe" && /^chrome-extension:\/\/[^/]+\/panel\/panel\.html/.test(t.url));
      }, 15_000, 250);
      panelOrigin = `chrome-extension://${new URL(target.url).host}`;
      panelSession = (await browser.send("Target.attachToTarget", { targetId: target.targetId, flatten: true })).sessionId;
      await waitFor(() => panelEval("document.readyState === 'complete' && !!document.querySelector('.panel')"), 15_000, 200);
    },
    async screenshot(name) {
      const { data } = await page.send("Page.captureScreenshot", { format: "png" });
      await mkdir(SHOT_DIR, { recursive: true });
      await writeFile(join(SHOT_DIR, `chromium-${name}.png`), Buffer.from(data, "base64"));
      return Buffer.from(data, "base64");
    },
    async configure(settings) {
      const worker = await connectToWorker(port);
      try {
        await worker.eval(`chrome.storage.local.get("settings").then((r) => chrome.storage.local.set({ settings: { ...(r.settings ?? {}), ...${JSON.stringify(settings)} } })).then(() => "ok")`);
      } finally {
        worker.close();
      }
    },
    close: () => browser.close(),
  };
}

// ------------------------------------------------------------------ agent run

async function findTranscript(sessionId) {
  const base = join(homedir(), ".claude", "projects");
  for (const dir of await readdir(base).catch(() => [])) {
    const file = join(base, dir, `${sessionId}.jsonl`);
    if (existsSync(file)) return file;
  }
  return null;
}

async function runClaudeAgent(pageUrl, bridgeEnv) {
  const cwd = await mkdtemp(join(tmpdir(), "pxxl-e2e-agent-"));
  const mcpConfig = JSON.stringify({ mcpServers: { "perso-xxl": { command: process.execPath, args: [BRIDGE, "mcp"], env: bridgeEnv } } });
  const args = [
    "-p", AGENT_PROMPT,
    "--model", "claude-haiku-5-5",
    "--mcp-config", mcpConfig,
    "--strict-mcp-config",
    "--allowedTools", "mcp__perso-xxl__*",
    "--tools", "",
    "--permission-mode", "dontAsk",
    "--output-format", "json",
  ];
  const started = Date.now();
  const child = spawn("claude", args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (d) => (stdout += d));
  child.stderr.on("data", (d) => (stderr += d));
  const timer = setTimeout(() => child.kill("SIGKILL"), 10 * 60_000);
  const code = await new Promise((resolve) => child.on("close", resolve));
  clearTimeout(timer);
  const wallMs = Date.now() - started;
  await rm(cwd, { recursive: true, force: true });

  let parsed = null;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    // leave null; reported below
  }
  const toolUses = [];
  let toolErrors = 0;
  const transcript = parsed?.session_id ? await findTranscript(parsed.session_id) : null;
  if (transcript) {
    for (const line of (await readFile(transcript, "utf8")).split("\n")) {
      if (!line.trim()) continue;
      let obj;
      try {
        obj = JSON.parse(line);
      } catch {
        continue;
      }
      for (const block of obj.message?.content ?? []) {
        if (block.type === "tool_use") toolUses.push({ name: block.name, input: block.input });
        if (block.type === "tool_result" && block.is_error) toolErrors++;
      }
    }
  }
  return { exitCode: code, wallMs, parsed, stdoutHead: stdout.slice(0, 500), stderrTail: stderr.slice(-800), toolUses, toolErrors, transcript };
}

// ------------------------------------------------------------------ main

async function main() {
  if (!argv.has("--skip-build")) {
    await check("bundle extension (npm run bundle)", async () => {
      execFileSync("npm", ["run", "bundle"], { cwd: ROOT, stdio: "pipe" });
      expect(existsSync(join(EXT_DIR, "manifest.json")), "dist/chrome/manifest.json missing after build");
      return `dist/chrome ready`;
    });
  }
  expect(existsSync(CHROME), `Chromium not found at ${CHROME}`);
  expect(existsSync(join(EXT_DIR, "manifest.json")), `extension not built at ${EXT_DIR}`);

  const { server, url: PAGE_URL } = await startFixture();
  // Pairing secrets go to a throwaway config dir, so the user's real ~/.config/perso-xxl is never touched.
  const configDir = await mkdtemp(join(tmpdir(), "pxxl-e2e-config-"));
  const bridgeEnv = { XDG_CONFIG_HOME: configDir };
  let bridge = startBridge("mcp", bridgeEnv);
  let chrome = null;
  let page = null;
  let options = null;
  const profileDir = await mkdtemp(join(tmpdir(), "pxxl-e2e-profile-"));
  let port = null;
  let bridgeHasListened = false;

  try {
    // The bridge must be listening before Chrome starts, so the extension's startup scan finds it.
    await waitFor(() => bridge.logs.some((l) => /listening on ws:/.test(l)), 15_000, 100);
    bridgeHasListened = true;
    const launched = await launchChrome(profileDir, EXT_DIR);
    chrome = launched.child;
    port = launched.port;

    await check("1. an unpaired extension is refused by the bridge", async () => {
      await waitFor(() => bridge.logs.some((l) => /not paired/.test(l)), 60_000, 200);
      expect(!bridge.logs.some((l) => /extension connected/.test(l)), "bridge accepted an unpaired extension");
      return "bridge answered unpaired";
    });

    let pairingCode = null;
    await check("1a. settings page shows the pairing command", async () => {
      options = await openExtensionPage(port, "options/options.html");
      const command = await waitFor(() => options.eval("document.querySelector('#setup-command')?.textContent"), 10_000, 200);
      const m = /^npx -y github:cochon123\/Perso-XXL setup --pair (pxxl_[0-9a-f]{64})$/.exec(command);
      expect(m, `unexpected pairing command: ${command}`);
      pairingCode = m[1];
      await waitFor(() => options.eval("/isn't paired/.test(document.querySelector('#bridge-pill').textContent)"), 15_000, 200).catch(async () => {
        throw new Error(`settings page status before pairing: ${await options.eval("document.querySelector('#bridge-pill').textContent")}`);
      });
      return "setup --pair pxxl_...; status says the helper is not paired";
    });

    await check("1b. `perso-xxl pair <code>` stores the secret in a user-only file", async () => {
      const out = execFileSync(process.execPath, [BRIDGE, "pair", pairingCode], { cwd: ROOT, env: { ...process.env, ...bridgeEnv }, encoding: "utf8" });
      expect(/Paired with/.test(out), `unexpected output: ${out}`);
      return out.split("\n")[0];
    });

    await check("1c. extension connects to the bridge (mutual authentication) and the settings page says so", async () => {
      await waitFor(() => bridge.logs.some((l) => /extension connected/.test(l)), 30_000, 200);
      const line = bridge.logs.find((l) => /extension connected/.test(l));
      const pill = await waitFor(() => options.eval("document.querySelector('#bridge-pill').textContent").then((t) => /^Connected/.test(t) && t), 15_000, 200);
      return `${line.replace("[perso-xxl] ", "")}; ${((Date.now() - launched.started) / 1000).toFixed(1)} s after browser launch; settings: "${pill}"`;
    });

    page = await openPage(port, PAGE_URL);
    await check("1d. fixture page is ready in the browser", async () => {
      const s = await pageState(page);
      expect(s.cards.length === 32, `expected 32 video cards, found ${s.cards.length}`);
      expect(shelfVisible(s), `shelf not visible at start (${describe(s)})`);
      return `${s.cards.length} cards, shelf visible`;
    });

    // -------- MCP steps
    await check("2. MCP initialize", async () => {
      const r = await bridge.request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "e2e", version: "0" } });
      expect(r.serverInfo?.name === "perso-xxl", `serverInfo ${JSON.stringify(r.serverInfo)}`);
      expect(typeof r.instructions === "string" && r.instructions.length > 100, "missing agent instructions");
      bridge.notify("notifications/initialized", {});
      return `protocol ${r.protocolVersion}, ${r.instructions.length} chars of instructions`;
    });

    await check("3. tools/list returns the 11 tools", async () => {
      const r = await bridge.request("tools/list", {});
      const names = r.tools.map((t) => t.name);
      expect(names.length === 11, `expected 11 tools, got ${names.length}: ${names.join(", ")}`);
      const missing = EXPECTED_TOOLS.filter((n) => !names.includes(n));
      expect(!missing.length, `missing tools: ${missing.join(", ")}`);
      return `${names.length} tools`;
    });

    let tabId = null;
    await check("4. list_tabs shows the fixture tab", async () => {
      const r = await bridge.call("list_tabs", {});
      expect(!r.isError, textOf(r));
      const tabs = untrustedJson(r);
      const tab = tabs.find((t) => t.url === PAGE_URL);
      expect(tab, `fixture ${PAGE_URL} not in ${JSON.stringify(tabs.map((t) => t.url))}`);
      tabId = tab.id;
      return `tab ${tab.id}${tab.active ? " (active)" : ""}`;
    });

    await check("5. read_page outline mentions shorts-shelf and video-card", async () => {
      const r = await bridge.call("read_page", { tabId });
      const text = textOf(r);
      expect(text.includes("shorts-shelf"), "outline lacks shorts-shelf");
      expect(text.includes("video-card"), "outline lacks video-card");
      return `${text.length} chars`;
    });

    await check("6. find_elements {text:'MrBeast'} returns selector suggestions with counts", async () => {
      const r = await bridge.call("find_elements", { tabId, text: "MrBeast" });
      expect(!r.isError, textOf(r));
      const found = untrustedJson(r);
      const counts = [];
      const walk = (v) => {
        if (Array.isArray(v)) v.forEach(walk);
        else if (v && typeof v === "object") {
          if (typeof v.selector === "string" && typeof v.count === "number") counts.push({ sel: v.selector, n: v.count });
          Object.values(v).forEach(walk);
        }
      };
      walk(found);
      expect(counts.length > 0, "no selector suggestions with counts");
      return `${Array.isArray(found) ? found.length : "?"} matches; suggestions: ${counts.slice(0, 4).map((c) => `${c.sel} x${c.n}`).join(", ")}`;
    });

    const shelfCss = { title: "Hide Shorts", request: "hide the Shorts shelf", scope: { host: "127.0.0.1" }, css: "#shorts-shelf { display: none !important; }" };
    await check("7. preview_modification (css hides #shorts-shelf) takes effect in the page", async () => {
      const r = await bridge.call("preview_modification", { tabId, modification: shelfCss });
      expect(!r.isError, textOf(r));
      await expectState(page, "shelf after preview", shelfHidden);
      return textOf(r).split("\n")[0];
    });

    await check("8. clear_preview restores the shelf", async () => {
      const r = await bridge.call("clear_preview", { tabId });
      expect(!r.isError, textOf(r));
      await expectState(page, "shelf after clear_preview", shelfVisible);
      return "shelf visible again";
    });

    const mrbeastRule = {
      title: "Hide MrBeast videos",
      request: "hide every video from MrBeast",
      scope: { host: "127.0.0.1" },
      rules: [{ action: "hide", selector: ".channel", containing: "MrBeast", closest: ".video-card" }],
    };
    let savedId = null;
    await check("9. save_modification (rule hide .channel containing MrBeast, closest .video-card)", async () => {
      const r = await bridge.call("save_modification", { tabId, modification: mrbeastRule });
      expect(!r.isError, textOf(r));
      const m = /\(id ([^)]+)\)/.exec(textOf(r));
      expect(m, `no id in result: ${textOf(r)}`);
      savedId = m[1];
      await expectState(page, "after save", filterApplied);
      const s = await pageState(page);
      return `${describe(s)}; the "MrBeast Reacts to Memes" title card stays visible`;
    });

    await check("10. saved change re-applies after reload", async () => {
      await reloadPage(page);
      const s = await expectState(page, "after reload", filterApplied, 15_000);
      return describe(s);
    });

    await check("11. list_modifications includes the saved id", async () => {
      const r = await bridge.call("list_modifications", {});
      expect(!r.isError, textOf(r));
      const list = JSON.parse(textOf(r));
      const mod = list.find((m) => m.id === savedId);
      expect(mod, `id ${savedId} not listed`);
      expect(mod.enabled === true, "saved modification not enabled");
      return `${list.length} saved, "${mod.title}" enabled`;
    });

    await check("12. set_modification_enabled false restores the cards without reload", async () => {
      const r = await bridge.call("set_modification_enabled", { id: savedId, enabled: false });
      expect(!r.isError, textOf(r));
      const s = await expectState(page, "after disable", allVisible);
      return describe(s);
    });

    await check("13. delete_modification removes it", async () => {
      const r = await bridge.call("delete_modification", { id: savedId });
      expect(!r.isError, textOf(r));
      const list = textOf(await bridge.call("list_modifications", {}));
      expect(!list.includes(savedId), "modification still listed after delete");
      return list.startsWith("No saved modifications") ? "none left" : "other modifications remain";
    });

    await check("14. screenshot returns a PNG image content item", async () => {
      const r = await bridge.call("screenshot", { tabId });
      expect(!r.isError, textOf(r));
      const img = (r.content ?? []).find((c) => c.type === "image");
      expect(img, `no image item: ${JSON.stringify(r.content.map((c) => c.type))}`);
      expect(img.mimeType === "image/png", `mimeType ${img.mimeType}`);
      expect(img.data.startsWith("iVBORw0KGgo"), "data is not PNG base64");
      return `${Math.round((img.data.length * 3) / 4 / 1024)} KiB PNG`;
    });

    // -------- chat panel: marks on picked elements, image attachments
    if (!argv.has("--skip-ui")) {
      const ui = await chromiumUiEnv({ port, page, tabId, bridge });
      try {
        await runUiChecks(ui);
      } finally {
        ui.close();
        await check("ui end. the fixture page is as it was", async () => {
          await resetExtensionStorage(port);
          await reloadPage(page);
          await expectState(page, "baseline", (s) => shelfVisible(s) && allVisible(s));
          return "reloaded, nothing saved";
        });
      }
    }

    // -------- real agent runs
    if (argv.has("--skip-agent")) {
      log("SKIP agent runs (--skip-agent)");
    } else {
      bridge.close();
      bridge = null;
      log("NOTE closed the test bridge; waiting 35 s so the extension finds the agent's own bridge (scan every 30 s)");
      await sleep(35_000);

      for (let run = 1; run <= AGENT_RUNS; run++) {
        const label = `agent run ${run}/${AGENT_RUNS}`;
        await check(`${label}: reset (no saved modifications, fresh fixture)`, async () => {
          await resetExtensionStorage(port);
          await reloadPage(page);
          await expectState(page, "baseline", (s) => shelfVisible(s) && allVisible(s));
          return "baseline: shelf visible, 32/32 cards visible";
        });

        let result = null;
        await check(`${label}: claude -p (haiku) completes`, async () => {
          result = await runClaudeAgent(PAGE_URL, bridgeEnv);
          const p = result.parsed;
          if (!p) throw new Error(`no JSON output (exit ${result.exitCode}). stdout: ${result.stdoutHead} stderr: ${result.stderrTail}`);
          expect(!p.is_error, `claude reported error: ${p.result}`);
          return `exit ${result.exitCode}, wall ${(result.wallMs / 1000).toFixed(1)} s, claude ${(p.duration_ms / 1000).toFixed(1)} s, ${p.num_turns} turns`;
        });

        if (result) {
          if (result.transcript) {
            log(`  agent run ${run} tool calls (${result.toolUses.length}, tool errors ${result.toolErrors}):`);
            for (const t of result.toolUses) log(`    - ${t.name} ${JSON.stringify(t.input).slice(0, 160)}`);
          } else {
            log(`  agent run ${run} tool calls: NOT CAPTURED (no session transcript on disk; ${result.parsed?.num_turns ?? "?"} turns)`);
          }
          log(`  agent run ${run} final answer: ${result.parsed?.result ?? "(none)"}`);
        }

        await check(`${label}: page shows shelf hidden and MrBeast cards hidden, others visible`, async () => {
          const s = await expectState(page, "agent result", (st) => shelfHidden(st) && filterApplied(st), 20_000);
          return describe(s);
        });

        await check(`${label}: changes persist after reload`, async () => {
          await reloadPage(page);
          const s = await expectState(page, "after reload", (st) => shelfHidden(st) && filterApplied(st), 15_000);
          return describe(s);
        });

        await check(`${label}: saved modifications`, async () => {
          const mods = Object.values(await savedModifications(port));
          return `${mods.length} saved: ${mods.map((m) => `"${m.title}" (${(m.rules?.length ?? 0)} rules, css ${m.css ? "yes" : "no"})`).join("; ") || "none"}`;
        });

        if (run < AGENT_RUNS) {
          log("NOTE waiting 35 s before the next agent run (its bridge must be found by the extension)");
          await sleep(35_000);
        }
      }
    }
  } finally {
    bridge?.close();
    page?.close();
    options?.close();
    if (chrome) {
      chrome.kill("SIGTERM");
      await sleep(500);
      chrome.kill("SIGKILL");
    }
    await new Promise((resolve) => server.close(resolve));
    await rm(profileDir, { recursive: true, force: true }).catch(() => {});
    await rm(configDir, { recursive: true, force: true }).catch(() => {});
    if (!bridgeHasListened) log("NOTE the test bridge never started listening");
  }

  log(failures ? `\n${failures} FAILED` : "\nALL PASSED");
  process.exitCode = failures ? 1 : 0;
}

main().catch((err) => {
  log(`FAIL harness - ${err.stack ?? err}`);
  process.exitCode = 1;
});
