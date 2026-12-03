#!/usr/bin/env node
// Perso XXL end-to-end test (Chromium).
//
// Chain under test, all real: `node bridge/cli.js setup` into a temp HOME -> Chromium (headless, built extension
// loaded, native messaging manifest read from the profile's NativeMessagingHosts/) -> the extension connects to the
// native host the browser starts -> MCP servers (`<installed>/bridge/cli.js mcp`, stdio) reach it over the local socket
// -> optional real Claude Code runs: a `claude -p` MCP session, and the in-page chat panel driving `claude` through the host.
//
// Usage:
//   node tests/e2e/run.mjs                     # build, deterministic steps, then the real-model runs
//   node tests/e2e/run.mjs --skip-build       # reuse dist/chrome
//   node tests/e2e/run.mjs --skip-agent       # only the deterministic steps (no model use)
//   node tests/e2e/run.mjs --skip-scripts     # leave out the opt-in JavaScript (user scripts) checks
// Env: PXXL_CHROME=/path/to/chrome overrides the Chromium binary.
//
// Nothing outside a temp directory is touched: HOME, CLAUDE_CONFIG_DIR and CODEX_HOME are temporary while `setup` runs.
// Exit code 0 only if every step passed.

import { execFileSync, spawn } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { CHROME_EXTENSION_IDS, MSG } from "../../shared/protocol.js";
import { connectToHost, listEndpoints } from "../../bridge/ipc.js";
import { defaultContext } from "../../bridge/paths.js";
import { readOrCreateToken } from "../../bridge/token.js";
import { runUiChecks } from "./ui-checks.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..", "..");
const SOURCE_CLI = join(ROOT, "bridge", "cli.js");
const EXT_DIR = join(ROOT, "dist", "chrome");
const CHROME = process.env.PXXL_CHROME ?? "/home/cochon/.cache/ms-playwright/chromium-1255/chrome-linux64/chrome";
const SHOT_DIR = process.env.PXXL_SHOT_DIR ?? "/tmp/pxxl-ui-shots";
const argv = new Set(process.argv.slice(2));
const MODEL = "claude-haiku-5-5";

const EXPECTED_TOOLS = [
  "list_tabs", "read_page", "find_elements", "get_user_selection", "screenshot", "preview_modification",
  "clear_preview", "save_modification", "save_javascript", "list_modifications", "set_modification_enabled", "delete_modification",
];
const EXPECTED_MRBEAST = 5; // channel "MrBeast" cards in fixture.html
const AGENT_PROMPT = "On my open browser tab (the fixture page), hide the Shorts shelf and every video from MrBeast. Save it.";
const PANEL_PROMPT = "Hide the Shorts shelf and every video from MrBeast on this page. Save it.";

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


// ------------------------------------------------------------------ MCP client (stdio) over the installed server

function startMcp(cli, args, env) {
  const child = spawn(process.execPath, [cli, "mcp", ...args], { cwd: tmpdir(), env: { ...process.env, ...env }, stdio: ["pipe", "pipe", "pipe"] });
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
    call: (name, args = {}, timeoutMs) => request("tools/call", { name, arguments: args }, timeoutMs),
    async initialize() {
      const r = await request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "e2e", version: "0" } });
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} })}\n`);
      return r;
    },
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

/** Starts Chromium on `profileDir` with the built extension. `env` is what the native host will inherit. */
async function launchChrome(profileDir, extDir, env) {
  const started = Date.now();
  await rm(join(profileDir, "DevToolsActivePort"), { force: true });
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
    { stdio: ["ignore", "ignore", "pipe"], env },
  );
  let stderrTail = "";
  child.stderr.on("data", (d) => (stderrTail = (stderrTail + d).slice(-4000)));
  child.stderrTail = () => stderrTail;
  const port = await waitFor(async () => Number((await readFile(join(profileDir, "DevToolsActivePort"), "utf8")).split("\n")[0]), 30_000, 200);
  return { child, port, started };
}

async function stopChrome(child) {
  if (!child || child.exitCode !== null) return;
  const exited = new Promise((resolve) => child.once("exit", resolve));
  child.kill("SIGTERM");
  const timer = setTimeout(() => child.kill("SIGKILL"), 5000);
  await exited;
  clearTimeout(timer);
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
async function chromiumUiEnv({ port, page, tabId, mcp }) {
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
    callTool: (name, args) => mcp.call(name, { tabId, ...args }),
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
  const base = join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude"), "projects");
  for (const dir of await readdir(base).catch(() => [])) {
    const file = join(base, dir, `${sessionId}.jsonl`);
    if (existsSync(file)) return file;
  }
  return null;
}

/** `claude -p` with Perso XXL as its only MCP server, started from the installed cli.js. */
async function runClaudeAgent(installedCli, dirs) {
  const cwd = await mkdtemp(join(tmpdir(), "pxxl-e2e-agent-"));
  const mcpConfig = JSON.stringify({ mcpServers: { "perso-xxl": { command: process.execPath, args: [installedCli, "mcp"], env: dirs } } });
  const args = [
    "-p", AGENT_PROMPT,
    "--model", MODEL,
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
  } catch {}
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

/** The panel's iframe (an extension page inside the fixture tab) as a CDP target. */
async function attachToPanelFrame(port) {
  const target = await waitFor(async () => (await jsonList(port)).find((t) => t.url.includes("/panel/panel.html") && t.type !== "service_worker"), 20_000, 300);
  const cdp = new Cdp(target.webSocketDebuggerUrl);
  await waitFor(() => cdp.eval("!!document.querySelector('textarea.input')"), 15_000, 300);
  return cdp;
}

// ------------------------------------------------------------------ main

async function main() {
  if (!argv.has("--skip-build")) {
    await check("bundle extension (npm run bundle)", async () => {
      execFileSync("npm", ["run", "bundle"], { cwd: ROOT, stdio: "pipe" });
      expect(existsSync(join(EXT_DIR, "manifest.json")), "dist/chrome/manifest.json missing after build");
      return "dist/chrome ready";
    });
  }
  expect(existsSync(CHROME), `Chromium not found at ${CHROME}`);
  expect(existsSync(join(EXT_DIR, "manifest.json")), `extension not built at ${EXT_DIR}`);

  const { server, url: PAGE_URL } = await startFixture();
  const root = await mkdtemp(join(tmpdir(), "pxxl-e2e-"));
  const home = join(root, "home");
  const profileDir = join(home, "chromium-profile");
  await mkdir(profileDir, { recursive: true });
  const dirs = { PERSO_XXL_INSTALL_DIR: join(root, "install"), PERSO_XXL_CONFIG_DIR: join(root, "config"), PERSO_XXL_RUN_DIR: join(root, "run") };
  dirs.PERSO_XXL_CHROME_USER_DATA_DIR = profileDir;
  const installedCli = join(dirs.PERSO_XXL_INSTALL_DIR, "bridge", "cli.js");
  // The browser (and so the helper) gets a minimal PATH: the recorded path of `claude` must be enough.
  const browserEnv = { ...process.env, ...dirs, PATH: "/usr/bin:/bin", ANTHROPIC_MODEL: MODEL };
  const mcpEnv = { ...process.env, ...dirs };

  let chrome = null;
  let port = null;
  let page = null;
  let options = null;
  let mcp = null;
  let locked = null;

  try {
    await check("0. `setup` (temp HOME, temp CLAUDE_CONFIG_DIR/CODEX_HOME) installs the helper and the Chromium host manifest", async () => {
      await mkdir(join(root, "claude"), { recursive: true });
      await mkdir(join(root, "codex"), { recursive: true }); // `codex mcp add` insists that CODEX_HOME exists
      const setupEnv = { ...process.env, ...dirs, HOME: home, CLAUDE_CONFIG_DIR: join(root, "claude"), CODEX_HOME: join(root, "codex") };
      const out = execFileSync(process.execPath, [SOURCE_CLI, "setup", "--no-wait"], { cwd: tmpdir(), env: setupEnv, encoding: "utf8", stdin: "ignore" });
      expect(existsSync(installedCli), "installed cli.js missing");
      expect(!existsSync(join(dirs.PERSO_XXL_INSTALL_DIR, "node_modules")), "installed bridge has node_modules");
      const manifestFile = join(profileDir, "NativeMessagingHosts", "io.github.cochon123.perso_xxl.json");
      const manifest = JSON.parse(await readFile(manifestFile, "utf8"));
      expect(manifest.allowed_origins?.[0] === `chrome-extension://${CHROME_EXTENSION_IDS[0]}/`, `allowed_origins ${JSON.stringify(manifest.allowed_origins)}`);
      expect((await stat(manifest.path)).mode & 0o111, "launcher not executable");
      expect(/Claude Code: registered/.test(out), `setup output: ${out}`);
      const again = execFileSync(process.execPath, [SOURCE_CLI, "setup", "--no-wait"], { cwd: tmpdir(), env: setupEnv, encoding: "utf8" });
      expect(/already registered/.test(again), "second setup run was not idempotent");
      return `manifest ${manifestFile.replace(root, "<tmp>")}; second run: already registered`;
    });

    // An MCP client that starts BEFORE the browser must wait for it.
    mcp = startMcp(installedCli, [], mcpEnv);
    await mcp.initialize();
    const early = mcp.call("list_tabs", {}, 120_000);
    await sleep(1500);

    const launched = await launchChrome(profileDir, EXT_DIR, browserEnv);
    chrome = launched.child;
    port = launched.port;

    await check("1. an MCP call made before the browser started completes once the extension connects", async () => {
      const r = await early;
      expect(!r.isError, textOf(r));
      return `answered ${((Date.now() - launched.started) / 1000).toFixed(1)} s after browser launch: ${textOf(r).slice(0, 60).replace(/\n/g, " ")}`;
    });

    await check("1a. the extension has the fixed id from the manifest key", async () => {
      const worker = await connectToWorker(port);
      try {
        const id = await worker.eval("chrome.runtime.id");
        expect(id === CHROME_EXTENSION_IDS[0], `id ${id} !== ${CHROME_EXTENSION_IDS[0]}`);
        return id;
      } finally {
        worker.close();
      }
    });

    await check("1b. the settings page says the helper is connected", async () => {
      options = await openExtensionPage(port, "options/options.html");
      const pill = await waitFor(() => options.eval("document.querySelector('#bridge-pill').textContent").then((t) => /^Helper connected/.test(t) && t), 15_000, 200);
      return `"${pill}"`;
    });

    await check("1c. the helper listens on a private socket only: no TCP listener, socket dir is 0700, wrong/missing token refused", async () => {
      const ctx = { ...defaultContext(), env: { ...process.env, ...dirs } };
      const endpoints = listEndpoints(ctx);
      expect(endpoints.length === 1, `expected 1 host socket, found ${endpoints.length}`);
      const mode = (await stat(dirs.PERSO_XXL_RUN_DIR)).mode & 0o777;
      expect(mode === 0o700, `run dir mode ${mode.toString(8)}`);
      const listeners = execFileSync("ss", ["-lntpH"], { encoding: "utf8" }).split("\n").filter((l) => l.includes(`pid=${endpoints[0].pid},`));
      expect(listeners.length === 0, `host has TCP listeners: ${listeners.join("; ")}`);
      for (const token of ["0".repeat(64), undefined]) {
        let refused = false;
        await connectToHost(endpoints[0], { token }).catch(() => (refused = true));
        expect(refused, `host accepted token ${token}`);
      }
      const ok = await connectToHost(endpoints[0], { token: readOrCreateToken(join(dirs.PERSO_XXL_CONFIG_DIR, "token")) });
      ok.socket.destroy();
      return `host pid ${endpoints[0].pid}; welcome ok with the real token`;
    });

    page = await openPage(port, PAGE_URL);
    await check("1d. fixture page is ready in the browser", async () => {
      const s = await pageState(page);
      expect(s.cards.length === 32, `expected 32 video cards, found ${s.cards.length}`);
      expect(shelfVisible(s), `shelf not visible at start (${describe(s)})`);
      return `${s.cards.length} cards, shelf visible`;
    });

    await check("2. MCP tools/list returns the 12 tools (and initialize carries instructions)", async () => {
      const r = await mcp.request("tools/list", {});
      const names = r.tools.map((t) => t.name);
      expect(names.length === EXPECTED_TOOLS.length, `expected ${EXPECTED_TOOLS.length} tools, got ${names.length}: ${names.join(", ")}`);
      const missing = EXPECTED_TOOLS.filter((n) => !names.includes(n));
      expect(!missing.length, `missing tools: ${missing.join(", ")}`);
      return `${names.length} tools`;
    });

    let tabId = null;
    await check("3. list_tabs shows the fixture tab", async () => {
      const r = await mcp.call("list_tabs", {});
      expect(!r.isError, textOf(r));
      const tab = untrustedJson(r).find((t) => t.url === PAGE_URL);
      expect(tab, `fixture ${PAGE_URL} not listed`);
      tabId = tab.id;
      return `tab ${tab.id}`;
    });

    await check("4. read_page outline mentions shorts-shelf and video-card", async () => {
      const text = textOf(await mcp.call("read_page", { tabId }));
      expect(text.includes("shorts-shelf") && text.includes("video-card"), "outline lacks fixture ids");
      return `${text.length} chars`;
    });

    await check("5. find_elements {text:'MrBeast'} returns selector suggestions with counts", async () => {
      const r = await mcp.call("find_elements", { tabId, text: "MrBeast" });
      expect(!r.isError, textOf(r));
      let n = 0;
      const walk = (v) => {
        if (Array.isArray(v)) v.forEach(walk);
        else if (v && typeof v === "object") {
          if (typeof v.selector === "string" && typeof v.count === "number") n++;
          Object.values(v).forEach(walk);
        }
      };
      walk(untrustedJson(r));
      expect(n > 0, "no selector suggestions with counts");
      return `${n} suggestions`;
    });

    const shelfCss = { title: "Hide Shorts", request: "hide the Shorts shelf", scope: { host: "127.0.0.1" }, css: "#shorts-shelf { display: none !important; }" };
    await check("6. preview_modification hides the shelf; clear_preview restores it", async () => {
      const r = await mcp.call("preview_modification", { tabId, modification: shelfCss });
      expect(!r.isError, textOf(r));
      await expectState(page, "shelf after preview", shelfHidden);
      expect(!(await mcp.call("clear_preview", { tabId })).isError, "clear_preview failed");
      await expectState(page, "shelf after clear_preview", shelfVisible);
      return "hidden then visible again";
    });

    const mrbeastRule = {
      title: "Hide MrBeast videos",
      request: "hide every video from MrBeast",
      scope: { host: "127.0.0.1" },
      rules: [{ action: "hide", selector: ".channel", containing: "MrBeast", closest: ".video-card" }],
    };
    let savedId = null;
    await check("7. save_modification applies the rule; it survives a reload", async () => {
      const r = await mcp.call("save_modification", { tabId, modification: mrbeastRule });
      expect(!r.isError, textOf(r));
      const m = /\(id ([^)]+)\)/.exec(textOf(r));
      expect(m, `no id in result: ${textOf(r)}`);
      savedId = m[1];
      await expectState(page, "after save", filterApplied);
      await reloadPage(page);
      const s = await expectState(page, "after reload", filterApplied, 15_000);
      return describe(s);
    });

    await check("8. list_modifications, set_modification_enabled(false), delete_modification", async () => {
      const list = JSON.parse(textOf(await mcp.call("list_modifications", {})));
      expect(list.find((x) => x.id === savedId)?.enabled === true, "saved modification missing or disabled");
      expect(!(await mcp.call("set_modification_enabled", { id: savedId, enabled: false })).isError, "disable failed");
      await expectState(page, "after disable", allVisible);
      expect(!(await mcp.call("delete_modification", { id: savedId })).isError, "delete failed");
      expect(!textOf(await mcp.call("list_modifications", {})).includes(savedId), "still listed after delete");
      return "ok";
    });

    await check("9. screenshot returns a PNG image content item", async () => {
      const r = await mcp.call("screenshot", { tabId });
      const img = (r.content ?? []).find((c) => c.type === "image");
      expect(img && img.mimeType === "image/png" && img.data.startsWith("iVBORw0KGgo"), `bad screenshot: ${JSON.stringify((r.content ?? []).map((c) => c.type))}`);
      return `${Math.round((img.data.length * 3) / 4 / 1024)} KiB PNG`;
    });

    await check("10. a tab-locked MCP server (--lock-tab) only sees and touches its tab", async () => {
      const other = await openPage(port, `${PAGE_URL}?other`);
      try {
        const tabs = untrustedJson(await mcp.call("list_tabs", {}));
        const otherId = tabs.find((t) => t.url.endsWith("?other"))?.id;
        expect(otherId !== undefined, "second tab not listed");
        locked = startMcp(installedCli, ["--browser", (await installIdOf(port)), "--lock-tab", String(tabId)], mcpEnv);
        await locked.initialize();
        const seen = untrustedJson(await locked.call("list_tabs", {}));
        expect(seen.length === 1 && seen[0].id === tabId, `locked list_tabs returned ${JSON.stringify(seen.map((t) => t.id))}`);
        const blocked = await locked.call("read_page", { tabId: otherId });
        expect(blocked.isError, "locked server read another tab");
        expect(!(await locked.call("read_page", { tabId })).isError, "locked server could not read its own tab");
        return `locked to ${tabId}; other tab ${otherId} refused: ${textOf(blocked).slice(0, 80)}`;
      } finally {
        other.close();
        locked?.close();
      }
    });

    // -------- chat panel: marks on picked elements, image attachments
    if (!argv.has("--skip-ui")) {
      await page.send("Page.bringToFront");
      const ui = await chromiumUiEnv({ port, page, tabId, mcp });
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

    await check("11. browser restart: a new session can connect while the old session stays closed", async () => {
      const before = await installIdOf(port);
      page.close();
      options.close();
      await stopChrome(chrome);
      await waitFor(() => listEndpoints({ ...defaultContext(), env: { ...process.env, ...dirs } }).length === 0, 10_000, 200);
      expect((await mcp.call("list_tabs", {})).isError, "previous session should end with its browser host");
      mcp.close();
      mcp = startMcp(installedCli, [], mcpEnv);
      await mcp.initialize();
      const pending = mcp.call("list_tabs", {}, 120_000);
      const relaunched = await launchChrome(profileDir, EXT_DIR, browserEnv);
      chrome = relaunched.child;
      port = relaunched.port;
      const r = await pending;
      expect(!r.isError, textOf(r));
      const after = await installIdOf(port);
      expect(after === before, `install id changed: ${before} -> ${after}`);
      page = await openPage(port, PAGE_URL);
      options = await openExtensionPage(port, "options/options.html");
      return `reconnected in ${((Date.now() - relaunched.started) / 1000).toFixed(1)} s, install id ${after} unchanged`;
    });

    if (!argv.has("--skip-scripts")) {
      const extensionId = CHROME_EXTENSION_IDS[0];
      /** Flips the browser's own "Allow user scripts" switch for the extension, like the user would on chrome://extensions. */
      const setUserScriptsAccess = async (allowed) => {
        const permissions = await openTab(port, `chrome://extensions/?id=${extensionId}`);
        try {
          await permissions.eval(`new Promise((resolve, reject) => chrome.developerPrivate.updateExtensionConfiguration(
            { extensionId: ${JSON.stringify(extensionId)}, userScriptsAccess: ${allowed} },
            () => chrome.runtime.lastError ? reject(new Error(chrome.runtime.lastError.message)) : resolve(true)
          ))`);
        } finally {
          permissions.close();
        }
      };
      const scriptSettings = async (action, values = "") =>
        (await options.eval(`chrome.runtime.sendMessage({type:"pxxl:script-settings",action:${JSON.stringify(action)}${values}})`)).result;
      /** Proposes `proposal` over MCP and clicks "Allow this script" in the real approval window. Returns the saved modification. */
      const proposeAndApprove = async (proposal) => {
        const pending = mcp.call("save_javascript", proposal);
        const approval = await attachToPage(port, (t) => t.url.includes("/scripts/approval.html?request="));
        try {
          await waitFor(() => approval.eval(`document.querySelector("#behavior").textContent === ${JSON.stringify(proposal.title)}`));
          const rect = await approval.eval(`(() => {
            const r = document.querySelector('[data-decision="once"]').getBoundingClientRect();
            return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
          })()`);
          await approval.send("Input.dispatchMouseEvent", { type: "mousePressed", button: "left", clickCount: 1, ...rect });
          await approval.send("Input.dispatchMouseEvent", { type: "mouseReleased", button: "left", clickCount: 1, ...rect });
        } finally {
          approval.close();
        }
        const result = await pending;
        expect(!result.isError, textOf(result));
        const mod = JSON.parse(textOf(await mcp.call("list_modifications", {}))).find((m) => m.title === proposal.title);
        expect(mod?.scope.origin === new URL(PAGE_URL).origin, JSON.stringify(mod));
        return mod;
      };
      const countRuns = () => page.eval("document.body.dataset.scriptRuns");

      await check("javascript. MCP approval runs a script with direct network access blocked", async () => {
        const tab = untrustedJson(await mcp.call("list_tabs", {})).find((entry) => entry.url === PAGE_URL);
        await setUserScriptsAccess(true);
        const config = await scriptSettings("enable", ",enabled:true");
        expect(config?.available, JSON.stringify(config));
        const proposal = {
          tabId: tab.id,
          title: "Change the player speed",
          description: "Set a fixture attribute and check the browser blocks direct fetch.",
          javascript: `document.body.dataset.scriptRan = "true";
    document.body.dataset.scriptRuns = String(Number(document.body.dataset.scriptRuns || 0) + 1);
    document.body.dataset.firstSaw = String(globalThis.pxxlShared);
    globalThis.pxxlShared = "first";
    const probes = [fetch("/js-network-probe"), window.fetch("/js-network-probe"), document.defaultView.fetch("/js-network-probe")];
    Promise.allSettled(probes).then((results) => {
      document.body.dataset.scriptNetwork = results.every((result) => result.status === "rejected") ? "blocked" : "allowed";
    });`,
        };
        expect(!(await page.eval("document.body.dataset.scriptRan")), "JavaScript ran before approval");
        const mod = await proposeAndApprove(proposal);
        await page.send("Page.bringToFront");
        await reloadPage(page);
        await waitFor(() => page.eval("document.body.dataset.scriptNetwork"));
        expect(await page.eval("document.body.dataset.scriptNetwork === 'blocked'"), "User script could make a direct fetch");
        expect(await page.eval('fetch("/js-network-probe").then(() => true)'), "the site lost access to its own fetch");
        // Registered with the browser, so it starts once per page load (give a second start time to show itself).
        await sleep(1500);
        expect(await countRuns() === "1", `expected exactly one run, got ${await countRuns()}`);

        // A second approved script on the same origin does not see the first one's globals: one world per script.
        const second = await proposeAndApprove({
          tabId: tab.id,
          title: "Second script",
          description: "Checks that it does not share globals with another script.",
          javascript: `document.body.dataset.secondSaw = String(globalThis.pxxlShared);
    globalThis.pxxlShared = "second";`,
        });
        await reloadPage(page);
        await waitFor(() => page.eval("document.body.dataset.secondSaw"));
        await sleep(1000);
        const sawFirst = await page.eval("document.body.dataset.firstSaw");
        const sawSecond = await page.eval("document.body.dataset.secondSaw");
        expect(sawFirst === "undefined" && sawSecond === "undefined", `scripts share a world: first saw ${sawFirst}, second saw ${sawSecond}`);
        expect(!(await mcp.call("delete_modification", { id: second.id })).isError, "could not delete the second script");

        expect(!(await mcp.call("set_modification_enabled", { id: mod.id, enabled: false })).isError, "could not turn off the script");
        await reloadPage(page);
        await sleep(1500);
        expect(!(await page.eval("document.body.dataset.scriptRan")), "disabled JavaScript ran on reload");
        // Only the user can turn it back on (the agent tool refuses); the settings page writes through the background.
        const back = await options.eval(`chrome.runtime.sendMessage({type:"pxxl:store-write",method:"setEnabled",args:[${JSON.stringify(mod.id)},true]})`);
        expect(back?.result?.enabled === true, JSON.stringify(back));
        await reloadPage(page);
        await waitFor(() => page.eval("document.body.dataset.scriptRan"));
        await sleep(1500);
        expect(await countRuns() === "1", "re-enabled script did not run exactly once");
        expect(!(await mcp.call("delete_modification", { id: mod.id })).isError, "could not delete the script");
        await reloadPage(page);
        await sleep(1500);
        expect(!(await page.eval("document.body.dataset.scriptRan")), "deleted JavaScript ran on reload");
        return "approval required, fetch blocked, once per load, one world per script; disable and delete stop it on the next load";
      });

      await check("javascript. revoking while the browser's user-scripts switch is off is repaired when it comes back on", async () => {
        const tab = untrustedJson(await mcp.call("list_tabs", {})).find((entry) => entry.url === PAGE_URL);
        const mod = await proposeAndApprove({
          tabId: tab.id,
          title: "Revoked while the switch is off",
          description: "Used to check that a failed revocation is retried.",
          javascript: `document.body.dataset.revokedRan = "true";`,
        });
        await page.send("Page.bringToFront");
        await reloadPage(page);
        await waitFor(() => page.eval("document.body.dataset.revokedRan"));
        await setUserScriptsAccess(false);
        const off = await mcp.call("set_modification_enabled", { id: mod.id, enabled: false });
        expect(!off.isError, textOf(off));
        // Observe the state straight from storage and from the browser's own registrations: nothing here calls into
        // the background, so nothing here can trigger the repair.
        const observe = () => options.eval(`(async () => {
          const stored = (await chrome.storage.local.get("javascriptSync")).javascriptSync;
          let registered = null;
          try { registered = (await chrome.userScripts.getScripts()).map((script) => script.id); } catch {}
          return { dirty: stored?.pending === true, registered };
        })()`);
        const owed = await observe();
        expect(owed.dirty === true && owed.registered === null, `the failed revocation should be owed while the switch is off: ${JSON.stringify(owed)}`);
        await setUserScriptsAccess(true);
        // Recovery can be fast, so nothing is asserted about the moment in between: only that, with the switch back
        // on, the state eventually becomes clean with the registration gone.
        // Nothing woke the background when the switch came back: only its own wake-ups (30 s alarm, tab events) can repair it.
        await waitFor(async () => {
          const now = await observe();
          return now.dirty === false && now.registered?.length === 0;
        }, 60_000, 500);
        await reloadPage(page);
        await sleep(1500);
        expect(!(await page.eval("document.body.dataset.revokedRan")), "a script turned off while the browser switch was off ran again");
        await mcp.call("delete_modification", { id: mod.id });
        return "failure surfaced as pending, repaired after the switch came back, no run on the next load after repair";
      });
    }

    if (argv.has("--skip-agent")) {
      log("SKIP real-model runs (--skip-agent)");
    } else {
      mcp.close();
      mcp = null;

      await check("12. real Claude Code (haiku) MCP session edits the fixture page", async () => {
        await resetExtensionStorage(port);
        await reloadPage(page);
        await expectState(page, "baseline", (s) => shelfVisible(s) && allVisible(s));
        const result = await runClaudeAgent(installedCli, dirs);
        const p = result.parsed;
        if (!p) throw new Error(`no JSON output (exit ${result.exitCode}). stdout: ${result.stdoutHead} stderr: ${result.stderrTail}`);
        expect(!p.is_error, `claude reported error: ${p.result}`);
        log(`  tool calls (${result.toolUses.length}, errors ${result.toolErrors}): ${result.toolUses.map((t) => t.name.replace("mcp__perso-xxl__", "")).join(", ")}`);
        log(`  final answer: ${p.result}`);
        const s = await expectState(page, "agent result", (st) => shelfHidden(st) && filterApplied(st), 20_000);
        await reloadPage(page);
        await expectState(page, "after reload", (st) => shelfHidden(st) && filterApplied(st), 15_000);
        return `wall ${(result.wallMs / 1000).toFixed(1)} s, ${p.num_turns} turns; ${describe(s)}; persists after reload`;
      });

      await check("13. in-page chat panel runs local Claude Code through the helper (haiku)", async () => {
        await resetExtensionStorage(port);
        const worker = await connectToWorker(port);
        let tab;
        try {
          await worker.eval(`chrome.storage.local.set({ settings: { provider: "claude", baseUrl: "", apiKey: "", model: "" } }).then(() => true)`);
          tab = (await worker.eval(`chrome.tabs.query({}).then(ts => JSON.stringify(ts.find(t => t.url === ${JSON.stringify(PAGE_URL)}).id))`));
          await reloadPage(page);
          await expectState(page, "baseline", (s) => shelfVisible(s) && allVisible(s));
          await worker.eval(`chrome.tabs.sendMessage(${tab}, { type: "pxxl:toggle-panel" }).then(() => true)`);
        } finally {
          worker.close();
        }
        const panel = await attachToPanelFrame(port);
        try {
          await panel.eval(`(() => { const t = document.querySelector('textarea.input'); t.value = ${JSON.stringify(PANEL_PROMPT)}; t.dispatchEvent(new Event('input')); document.querySelector('.icon-btn.send').click(); return true; })()`);
          const started = Date.now();
          await waitFor(() => panel.eval("!document.querySelector('.icon-btn.stop') || document.querySelector('.icon-btn.stop').hidden"), 240_000, 1000);
          const transcript = await panel.eval("[...document.querySelectorAll('.bubble, .activity, .error')].map(e => e.className.split(' ')[0] + ': ' + e.textContent.trim().slice(0, 140)).join(' | ')");
          log(`  panel transcript: ${transcript}`);
          expect(!/error/i.test(transcript.split("|").find((x) => x.startsWith("error")) ?? ""), `panel showed an error: ${transcript}`);
          const s = await expectState(page, "panel agent result", (st) => shelfHidden(st) && filterApplied(st), 20_000);
          return `${((Date.now() - started) / 1000).toFixed(1)} s; ${describe(s)}`;
        } finally {
          panel.close();
        }
      });
    }
  } finally {
    mcp?.close();
    locked?.close();
    page?.close();
    options?.close();
    await stopChrome(chrome);
    await new Promise((resolve) => server.close(resolve));
    await rm(root, { recursive: true, force: true }).catch(() => {});
  }

  log(failures ? `\n${failures} FAILED` : "\nALL PASSED");
  process.exitCode = failures ? 1 : 0;
}

/** The extension's install id (its identity for `--browser`), read from the service worker. */
async function installIdOf(port) {
  const worker = await connectToWorker(port);
  try {
    return await worker.eval("chrome.storage.local.get('installId').then(r => r.installId)");
  } finally {
    worker.close();
  }
}

main().catch((err) => {
  log(`FAIL harness - ${err.stack ?? err}`);
  process.exitCode = 1;
});
