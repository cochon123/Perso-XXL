#!/usr/bin/env node
// Perso XXL end-to-end test, Firefox edition (also runs against Zen: PXXL_FIREFOX=~/.local/share/zen/zen).
//
// Chain under test, all real: `node bridge/cli.js setup` into a temp HOME (native messaging manifest in the temp
// ~/.mozilla/native-messaging-hosts) -> standalone Firefox/Zen (headless, built dist/firefox installed as a
// temporary add-on, driven with WebDriver BiDi) -> the native host the browser starts -> MCP server
// (`<installed>/bridge/cli.js mcp`, stdio, JSON-RPC driven here).
//
// Usage:
//   node tests/e2e/firefox.mjs                 # bundle dist/firefox, then run every step
//   node tests/e2e/firefox.mjs --skip-build    # reuse dist/firefox
// Env: PXXL_FIREFOX=/path/to/firefox-or-zen (default ~/.cache/pxxl-firefox/firefox/firefox).
//
// Exit code 0 only if every step passed. Screenshots are kept in a temp dir and their paths printed.

import { execFileSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { listEndpoints } from "../../bridge/ipc.js";
import { defaultContext } from "../../bridge/paths.js";
import { runUiChecks } from "./ui-checks.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..", "..");
const SOURCE_CLI = join(ROOT, "bridge", "cli.js");
const EXT_DIR = join(ROOT, "dist", "firefox");
const FIREFOX = process.env.PXXL_FIREFOX ?? join(homedir(), ".cache", "pxxl-firefox", "firefox", "firefox");
const EXT_ID = "perso-xxl@cochon123.github.io";
// Fixed internal UUID (pref extensions.webextensions.uuids) so extension pages have a known URL.
const EXT_UUID = "6f1c2a4e-9b7d-4e3a-8c51-2d0e7b9a4f10";
const EXT_ORIGIN = `moz-extension://${EXT_UUID}`;
const SHOT_DIR = process.env.PXXL_SHOT_DIR ?? "/tmp/pxxl-ui-shots";
const argv = new Set(process.argv.slice(2));

const EXPECTED_TOOLS = [
  "list_tabs", "read_page", "find_elements", "get_user_selection", "screenshot", "preview_modification",
  "clear_preview", "save_modification", "save_javascript", "list_modifications", "set_modification_enabled", "delete_modification",
];
const EXPECTED_MRBEAST = 5; // channel "MrBeast" cards in fixture.html
const SCREENSHOT_DIR = await mkdtemp(join(tmpdir(), "pxxl-e2e-firefox-shots-"));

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

async function freePort() {
  return new Promise((resolve) => {
    const s = createNetServer();
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

// ------------------------------------------------------------------ fixture server

async function startFixture() {
  const html = await readFile(join(HERE, "fixture.html"));
  const server = createHttpServer((req, res) => {
    const path = req.url.split("?")[0];
    if (path === "/" || path === "/fixture.html") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      res.end(html);
    } else if (path === "/strict.html") {
      // Hostile page: a strict CSP that forbids every frame. The panel iframe must still load (or show the notice).
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "content-security-policy": "default-src 'none'; frame-src 'none'",
      });
      res.end(html);
    } else {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  return { server, url: `${base}/`, strictUrl: `${base}/strict.html` };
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

// ------------------------------------------------------------------ minimal WebDriver BiDi client

class Bidi {
  constructor(url) {
    this.ws = new WebSocket(url);
    this.id = 0;
    this.pending = new Map();
    this.opened = new Promise((resolve, reject) => {
      this.ws.onopen = resolve;
      this.ws.onerror = () => reject(new Error(`BiDi connect failed: ${url}`));
    });
    this.ws.onmessage = (ev) => {
      const m = JSON.parse(typeof ev.data === "string" ? ev.data : ev.data.toString());
      const p = m.id !== undefined && this.pending.get(m.id);
      if (!p) return;
      this.pending.delete(m.id);
      if (m.type === "error") p.reject(new Error(`BiDi ${m.error}: ${m.message}`));
      else p.resolve(m.result);
    };
  }

  async send(method, params = {}) {
    await this.opened;
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  /** Runs `expression` in the top-level realm of `context` and returns its JSON-stringified value. */
  async evalIn(context, expression, { userActivation = false } = {}) {
    const r = await this.send("script.evaluate", {
      expression,
      target: { context },
      ...(userActivation && { userActivation }),
      awaitPromise: true,
      resultOwnership: "none",
      serializationOptions: { maxObjectDepth: 0 },
    });
    if (r.type === "exception") throw new Error(r.exceptionDetails?.text ?? "script exception");
    const v = r.result;
    if (v.type === "string") return v.value;
    if (v.type === "undefined" || v.type === "null") return null;
    return v.value ?? v.type;
  }

  /** JSON-valued evaluation: the expression must return a string holding JSON. */
  async json(context, expression, options) {
    const s = await this.evalIn(context, expression, options);
    return JSON.parse(s);
  }

  close() {
    try {
      this.ws.close();
    } catch {}
  }
}

// ------------------------------------------------------------------ browser

async function writeProfile(dir) {
  await writeFile(
    join(dir, "user.js"),
    [
      `user_pref("extensions.webextensions.uuids", ${JSON.stringify(JSON.stringify({ [EXT_ID]: EXT_UUID }))});`,
      `user_pref("browser.shell.checkDefaultBrowser", false);`,
      `user_pref("browser.aboutwelcome.enabled", false);`,
      `user_pref("trailhead.firstrun.didSeeAboutWelcome", true);`,
      `user_pref("datareporting.policy.dataSubmissionEnabled", false);`,
      `user_pref("toolkit.telemetry.reportingpolicy.firstRun", false);`,
      `user_pref("app.update.enabled", false);`,
      `user_pref("browser.startup.homepage", "about:blank");`,
      `user_pref("browser.tabs.warnOnClose", false);`,
      `user_pref("extensions.autoDisableScopes", 0);`,
      `user_pref("xpinstall.signatures.required", false);`,
    ].join("\n") + "\n",
  );
}

async function launchFirefox(profileDir, extraEnv) {
  const port = await freePort();
  const started = Date.now();
  // detached: Firefox forks content processes; we kill the whole group at the end.
  const child = spawn(
    FIREFOX,
    ["-headless", "-no-remote", "-profile", profileDir, `--remote-debugging-port=${port}`, "about:blank"],
    { env: { ...process.env, ...extraEnv, MOZ_DISABLE_CONTENT_SANDBOX: "1", MOZ_REMOTE_ALLOW_SYSTEM_ACCESS: "1" }, stdio: ["ignore", "ignore", "pipe"], detached: true },
  );
  let stderrTail = "";
  child.stderr.on("data", (d) => (stderrTail = (stderrTail + d).slice(-4000)));
  child.stderrTail = () => stderrTail;
  const bidi = await waitFor(async () => {
    const b = new Bidi(`ws://127.0.0.1:${port}/session`);
    try {
      await b.opened;
      return b;
    } catch (err) {
      b.close();
      throw err;
    }
  }, 30_000, 300);
  await bidi.send("session.new", { capabilities: {} });
  return { child, bidi, port, started };
}

function killFirefox(child) {
  if (!child || child.exitCode !== null) return;
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch {
    try {
      child.kill("SIGKILL");
    } catch {}
  }
}

async function topContext(bidi) {
  const tree = await bidi.send("browsingContext.getTree", {});
  return tree.contexts[0].context;
}

/** Opens a new tab, makes it the active one, and navigates it to `url`. Returns its context id. */
async function openTab(bidi, url) {
  const { context } = await bidi.send("browsingContext.create", { type: "tab" });
  await bidi.send("browsingContext.activate", { context });
  await bidi.send("browsingContext.navigate", { context, url, wait: "complete" });
  return context;
}

async function waitForFixture(bidi, context) {
  await waitFor(() => bidi.evalIn(context, "!!document.querySelector('.video-card')"), 20_000, 250);
}

async function reloadContext(bidi, context) {
  await bidi.send("browsingContext.reload", { context, wait: "complete" });
}

/** What the user sees on the fixture page, read from the real DOM. */
async function pageState(bidi, context) {
  return bidi.json(
    context,
    `JSON.stringify({
      shelf: document.querySelector('#shorts-shelf') ? getComputedStyle(document.querySelector('#shorts-shelf')).display : 'missing',
      cards: [...document.querySelectorAll('.video-card')].map(c => ({
        title: c.querySelector('h3').textContent,
        channel: c.querySelector('.channel').textContent.trim(),
        hidden: getComputedStyle(c).display === 'none'
      }))
    })`,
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

async function expectState(bidi, context, label, pred, timeoutMs = 10_000) {
  let last = null;
  try {
    return await waitFor(async () => {
      last = await pageState(bidi, context);
      return pred(last) ? last : null;
    }, timeoutMs);
  } catch {
    throw new Error(`${label}: ${last ? describe(last) : "no page state"}`);
  }
}

async function screenshotContext(bidi, context, name) {
  const { data } = await bidi.send("browsingContext.captureScreenshot", { context });
  const path = join(SCREENSHOT_DIR, `${name}.png`);
  await writeFile(path, Buffer.from(data, "base64"));
  return path;
}

/** Waits for a browsing context (tab or frame) whose URL starts with `prefix`, searching the whole tree. */
async function waitForExtensionPage(bidi, prefix) {
  return waitFor(async () => {
    const tree = await bidi.send("browsingContext.getTree", {});
    const all = [];
    const walk = (node) => {
      all.push(node);
      (node.children ?? []).forEach(walk);
    };
    tree.contexts.forEach(walk);
    return all.find((c) => c.url.startsWith(prefix))?.context ?? null;
  }, 20_000, 300);
}

/** Child browsing contexts (iframes, including the closed-shadow-root panel frame) under `context`. */
async function childContexts(bidi, context) {
  const tree = await bidi.send("browsingContext.getTree", { root: context });
  const out = [];
  const walk = (node) => {
    for (const c of node.children ?? []) {
      out.push(c);
      walk(c);
    }
  };
  walk(tree.contexts[0]);
  return out;
}

// ------------------------------------------------------------------ main

async function main() {
  if (!argv.has("--skip-build")) {
    await check("bundle extension (npm run bundle)", async () => {
      execFileSync("npm", ["run", "bundle"], { cwd: ROOT, stdio: "pipe" });
      expect(existsSync(join(EXT_DIR, "manifest.json")), "dist/firefox/manifest.json missing after build");
      return "dist/firefox ready";
    });
  }
  expect(existsSync(FIREFOX), `Firefox not found at ${FIREFOX}`);
  expect(existsSync(join(EXT_DIR, "manifest.json")), `extension not built at ${EXT_DIR}`);

  const { server, url: PAGE_URL, strictUrl: STRICT_URL } = await startFixture();
  const root = await mkdtemp(join(tmpdir(), "pxxl-e2e-ff-"));
  const home = join(root, "home");
  await mkdir(join(home, ".mozilla"), { recursive: true });
  await mkdir(join(root, "claude"), { recursive: true });
  await mkdir(join(root, "codex"), { recursive: true });
  const dirs = { PERSO_XXL_INSTALL_DIR: join(root, "install"), PERSO_XXL_CONFIG_DIR: join(root, "config"), PERSO_XXL_RUN_DIR: join(root, "run") };
  const installedCli = join(dirs.PERSO_XXL_INSTALL_DIR, "bridge", "cli.js");
  const browserEnv = { ...process.env, ...dirs, HOME: home, XDG_CONFIG_HOME: join(home, ".config") };
  const profileDir = await mkdtemp(join(tmpdir(), "pxxl-e2e-ff-profile-"));
  let bridge = null;
  let ff = null;
  let bidi = null;
  let fixtureTab = null;
  let optionsTab = null;

  try {
    await writeProfile(profileDir);
    if (!argv.has("--skip-scripts")) {
      // Grant the optional browser permission in this temporary profile. The script approval below is still interactive.
      await writeFile(join(profileDir, "extension-preferences.json"), JSON.stringify({
        [EXT_ID]: { permissions: ["userScripts"], origins: [] },
      }));
    }

    await check("0. `setup` (temp HOME) writes the Firefox-family host manifest and installs the helper", async () => {
      const setupEnv = { ...process.env, ...dirs, HOME: home, CLAUDE_CONFIG_DIR: join(root, "claude"), CODEX_HOME: join(root, "codex") };
      const out = execFileSync(process.execPath, [SOURCE_CLI, "setup", "--no-wait"], { cwd: tmpdir(), env: setupEnv, encoding: "utf8" });
      const manifest = JSON.parse(await readFile(join(home, ".mozilla", "native-messaging-hosts", "io.github.cochon123.perso_xxl.json"), "utf8"));
      expect(manifest.allowed_extensions?.[0] === EXT_ID, `allowed_extensions ${JSON.stringify(manifest.allowed_extensions)}`);
      expect(existsSync(installedCli), "installed cli.js missing");
      // Experiment: PXXL_MOVE_MANIFEST=<dir relative to HOME> moves the manifest there, to find out which directories the browser reads.
      if (process.env.PXXL_MOVE_MANIFEST) {
        const target = join(home, process.env.PXXL_MOVE_MANIFEST);
        await mkdir(target, { recursive: true });
        await rename(join(home, ".mozilla", "native-messaging-hosts", "io.github.cochon123.perso_xxl.json"), join(target, "io.github.cochon123.perso_xxl.json"));
      }
      return out.split("\n").filter((l) => /Firefox|Zen/.test(l)).join(" / ");
    });

    // An MCP client that starts before the browser waits for it.
    bridge = startMcp(installedCli, [], { ...process.env, ...dirs });
    await bridge.initialize();
    const early = bridge.call("list_tabs", {}, 180_000);

    ff = await launchFirefox(profileDir, browserEnv);
    bidi = ff.bidi;

    await check("1. the extension loads as a temporary add-on", async () => {
      const r = await bidi.send("webExtension.install", { extensionData: { type: "path", path: EXT_DIR } });
      expect(r.extension === EXT_ID, `install returned ${JSON.stringify(r)}`);
      optionsTab = await waitForExtensionPage(bidi, `${EXT_ORIGIN}/options/options.html`);
      const title = await waitFor(() => bidi.evalIn(optionsTab, "document.title"), 15_000, 200);
      return `installed ${EXT_ID}; settings page title "${title}"`;
    });

    let hostPid = null;
    await check("2. the extension connects to the host the browser starts; the early MCP call completes; settings says so", async () => {
      const r = await early;
      expect(!r.isError, textOf(r));
      const pill = await waitFor(() => bidi.evalIn(optionsTab, "document.querySelector('#bridge-pill')?.textContent").then((t) => /^Helper connected/.test(t) && t), 30_000, 200);
      const [endpoint] = listEndpoints({ ...defaultContext(), env: { ...process.env, ...dirs } });
      expect(endpoint, "no host socket in the run dir");
      hostPid = endpoint.pid;
      return `${((Date.now() - ff.started) / 1000).toFixed(1)} s after launch; host pid ${hostPid}; "${pill}"`;
    });

    // -------- MCP steps (through the bridge's stdio, as an agent would)

    await check("3a. MCP initialize", async () => {
      const r = await bridge.request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "e2e-firefox", version: "0" } });
      expect(r.serverInfo?.name === "perso-xxl", `serverInfo ${JSON.stringify(r.serverInfo)}`);
      expect(typeof r.instructions === "string" && r.instructions.length > 100, "missing agent instructions");
            return `protocol ${r.protocolVersion}, ${r.instructions.length} chars of instructions`;
    });

    await check("3b. tools/list returns the 12 tools", async () => {
      const r = await bridge.request("tools/list", {});
      const names = r.tools.map((t) => t.name);
      expect(names.length === EXPECTED_TOOLS.length, `expected ${EXPECTED_TOOLS.length} tools, got ${names.length}: ${names.join(", ")}`);
      const missing = EXPECTED_TOOLS.filter((n) => !names.includes(n));
      expect(!missing.length, `missing tools: ${missing.join(", ")}`);
      return `${names.length} tools`;
    });

    fixtureTab = await openTab(bidi, PAGE_URL);
    await waitForFixture(bidi, fixtureTab);
    let tabId = null;
    await check("3c. fixture page is ready in Firefox", async () => {
      const s = await pageState(bidi, fixtureTab);
      expect(s.cards.length === 32, `expected 32 video cards, found ${s.cards.length}`);
      expect(shelfVisible(s), `shelf not visible at start (${describe(s)})`);
      return `${s.cards.length} cards, shelf visible`;
    });

    await check("3d. list_tabs shows the fixture tab", async () => {
      const r = await bridge.call("list_tabs", {});
      expect(!r.isError, textOf(r));
      const tabs = untrustedJson(r);
      const tab = tabs.find((t) => t.url === PAGE_URL);
      expect(tab, `fixture ${PAGE_URL} not in ${JSON.stringify(tabs.map((t) => t.url))}`);
      tabId = tab.id;
      return `tab ${tab.id}${tab.active ? " (active)" : ""}`;
    });

    await check("3e. read_page outline mentions shorts-shelf and video-card", async () => {
      const r = await bridge.call("read_page", { tabId });
      const text = textOf(r);
      expect(text.includes("shorts-shelf"), "outline lacks shorts-shelf");
      expect(text.includes("video-card"), "outline lacks video-card");
      return `${text.length} chars`;
    });

    await check("3f. find_elements {text:'MrBeast'} returns selector suggestions with counts", async () => {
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
    await check("3g. preview_modification (css hides #shorts-shelf) takes effect in the DOM", async () => {
      const r = await bridge.call("preview_modification", { tabId, modification: shelfCss });
      expect(!r.isError, textOf(r));
      await expectState(bidi, fixtureTab, "shelf after preview", shelfHidden);
      return textOf(r).split("\n")[0];
    });

    await check("3h. clear_preview restores the shelf", async () => {
      const r = await bridge.call("clear_preview", { tabId });
      expect(!r.isError, textOf(r));
      await expectState(bidi, fixtureTab, "shelf after clear_preview", shelfVisible);
      return "shelf visible again";
    });

    const mrbeastMod = {
      title: "Hide MrBeast videos and the Shorts shelf",
      request: "hide the Shorts shelf and every video from MrBeast",
      scope: { host: "127.0.0.1" },
      css: "#shorts-shelf { display: none !important; }",
      rules: [{ action: "hide", selector: ".channel", containing: "MrBeast", closest: ".video-card" }],
    };
    let savedId = null;
    await check("3i. save_modification (rule hide .channel containing MrBeast, closest .video-card; css hides #shorts-shelf)", async () => {
      const r = await bridge.call("save_modification", { tabId, modification: mrbeastMod });
      expect(!r.isError, textOf(r));
      const m = /\(id ([^)]+)\)/.exec(textOf(r));
      expect(m, `no id in result: ${textOf(r)}`);
      savedId = m[1];
      await expectState(bidi, fixtureTab, "after save", (s) => shelfHidden(s) && filterApplied(s));
      const s = await pageState(bidi, fixtureTab);
      return `${describe(s)}; id ${savedId}`;
    });

    await check("3j. saved change re-applies after reload", async () => {
      await reloadContext(bidi, fixtureTab);
      await waitForFixture(bidi, fixtureTab);
      const s = await expectState(bidi, fixtureTab, "after reload", (st) => shelfHidden(st) && filterApplied(st), 15_000);
      return describe(s);
    });

    await check("3k. list_modifications includes the saved id, enabled", async () => {
      const r = await bridge.call("list_modifications", {});
      expect(!r.isError, textOf(r));
      const list = JSON.parse(textOf(r));
      const mod = list.find((m) => m.id === savedId);
      expect(mod, `id ${savedId} not listed`);
      expect(mod.enabled === true, "saved modification not enabled");
      return `${list.length} saved, "${mod.title}" enabled`;
    });

    await check("3l. set_modification_enabled false restores the cards without reload", async () => {
      const r = await bridge.call("set_modification_enabled", { id: savedId, enabled: false });
      expect(!r.isError, textOf(r));
      const s = await expectState(bidi, fixtureTab, "after disable", (st) => allVisible(st) && shelfVisible(st));
      return describe(s);
    });

    await check("3m. delete_modification removes it", async () => {
      const r = await bridge.call("delete_modification", { id: savedId });
      expect(!r.isError, textOf(r));
      const list = textOf(await bridge.call("list_modifications", {}));
      expect(!list.includes(savedId), "modification still listed after delete");
      return list.startsWith("No saved modifications") ? "none left" : "other modifications remain";
    });

    await check("3n. screenshot tool returns a PNG image content item", async () => {
      const r = await bridge.call("screenshot", { tabId });
      expect(!r.isError, textOf(r));
      const img = (r.content ?? []).find((c) => c.type === "image");
      expect(img, `no image item: ${JSON.stringify((r.content ?? []).map((c) => c.type))}`);
      expect(img.mimeType === "image/png", `mimeType ${img.mimeType}`);
      expect(img.data.startsWith("iVBORw0KGgo"), "data is not PNG base64");
      return `${Math.round((img.data.length * 3) / 4 / 1024)} KiB PNG`;
    });

    await check("3o. the event page stays alive with the native port open (45 s idle, same host process, no reconnect)", async () => {
      await sleep(45_000);
      const [endpoint] = listEndpoints({ ...defaultContext(), env: { ...process.env, ...dirs } });
      expect(endpoint?.pid === hostPid, `host pid changed: ${hostPid} -> ${endpoint?.pid}`);
      const r = await bridge.call("list_tabs", {});
      expect(!r.isError, textOf(r));
      return `host pid ${hostPid} unchanged; list_tabs ok`;
    });

    // -------- chat panel in Firefox

    await check("4a. the panel page loads as an extension page (moz-extension panel/panel.html)", async () => {
      // Opened from the settings page (an extension page), since BiDi cannot navigate to moz-extension:// itself.
      await bidi.evalIn(optionsTab, `browser.tabs.create({ url: ${JSON.stringify(`${EXT_ORIGIN}/panel/panel.html`)} }).then(() => "ok")`);
      const panelTab = await waitForExtensionPage(bidi, `${EXT_ORIGIN}/panel/panel.html`);
      const text = await waitFor(() => bidi.evalIn(panelTab, "document.body && document.body.innerText.trim().length > 0 && document.body.innerText"), 15_000, 200);
      await bidi.evalIn(optionsTab, `browser.tabs.query({ url: ${JSON.stringify(`${EXT_ORIGIN}/panel/panel.html`)} }).then(ts => browser.tabs.remove(ts.map(t => t.id)).then(() => "ok"))`);
      return `renders ${text.length} chars of text (first line: "${text.split("\n")[0].slice(0, 60)}")`;
    });

    if (!argv.has("--skip-scripts")) {
      /** Proposes `proposal` over MCP and clicks "Allow this script" in the real approval window. Returns the saved modification. */
      const proposeAndApprove = async (proposal) => {
        const pending = bridge.call("save_javascript", proposal);
        const approval = await waitForExtensionPage(bidi, `${EXT_ORIGIN}/scripts/approval.html?request=`);
        await waitFor(() => bidi.evalIn(approval, `document.querySelector("#behavior").textContent === ${JSON.stringify(proposal.title)}`));
        const { x, y } = await bidi.json(approval, `(() => {
          const r = document.querySelector('[data-decision="once"]').getBoundingClientRect();
          return JSON.stringify({ x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) });
        })()`);
        await bidi.send("input.performActions", {
          context: approval,
          actions: [{
            type: "pointer", id: "script-approval", parameters: { pointerType: "mouse" },
            actions: [
              { type: "pointerMove", x, y, origin: "viewport" },
              { type: "pointerDown", button: 0 },
              { type: "pointerUp", button: 0 },
            ],
          }],
        });
        const result = await pending;
        expect(!result.isError, textOf(result));
        const mod = JSON.parse(textOf(await bridge.call("list_modifications", {}))).find((m) => m.title === proposal.title);
        expect(mod?.scope.origin === new URL(PAGE_URL).origin, JSON.stringify(mod));
        return mod;
      };
      const reload = () => bidi.send("browsingContext.reload", { context: fixtureTab, wait: "complete" });
      const dataset = (name) => bidi.evalIn(fixtureTab, `document.body.dataset.${name}`);

      await check("javascript. MCP approval runs a script with direct network access blocked", async () => {
        const config = await bidi.json(optionsTab, `browser.runtime.sendMessage({
          type:"pxxl:script-settings",action:"enable",enabled:true
        }).then(JSON.stringify)`);
        expect(config.result?.available, JSON.stringify(config));
        const proposal = {
          tabId,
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
        expect(!(await bidi.evalIn(fixtureTab, "!!document.body.dataset.scriptRan")), "JavaScript ran before approval");
        const mod = await proposeAndApprove(proposal);
        await reload();
        await waitFor(() => dataset("scriptNetwork"));
        expect(await dataset("scriptNetwork") === "blocked", "User script could make a direct fetch");
        expect(await bidi.evalIn(fixtureTab, 'fetch("/js-network-probe").then(() => true)'), "the site lost access to its own fetch");
        // Registered with the browser, so it starts once per page load (give a second start time to show itself).
        await sleep(1500);
        const runs = await dataset("scriptRuns");
        expect(runs === "1", `expected exactly one run, got ${runs}`);

        // The same host on another port is another origin. Firefox cannot match a port in a registration, so the
        // script is injected there and its own origin guard has to stop it.
        const other = await startFixture();
        try {
          const otherTab = await openTab(bidi, other.url);
          await waitForFixture(bidi, otherTab);
          await sleep(2000);
          expect(!(await bidi.evalIn(otherTab, "!!document.body.dataset.scriptRan")), "the script ran on the same host at another port");
          await bidi.send("browsingContext.close", { context: otherTab });
        } finally {
          other.server.close();
        }
        await bidi.send("browsingContext.activate", { context: fixtureTab });

        // A second approved script on the same origin does not see the first one's globals: one world per script.
        const second = await proposeAndApprove({
          tabId,
          title: "Second script",
          description: "Checks that it does not share globals with another script.",
          javascript: `document.body.dataset.secondSaw = String(globalThis.pxxlShared);
    globalThis.pxxlShared = "second";`,
        });
        await reload();
        await waitFor(() => dataset("secondSaw"));
        await sleep(1000);
        const sawFirst = await dataset("firstSaw");
        const sawSecond = await dataset("secondSaw");
        expect(sawFirst === "undefined" && sawSecond === "undefined", `scripts share a world: first saw ${sawFirst}, second saw ${sawSecond}`);
        expect(!(await bridge.call("delete_modification", { id: second.id })).isError, "could not delete the second script");

        expect(!(await bridge.call("set_modification_enabled", { id: mod.id, enabled: false })).isError, "could not turn off the script");
        await reload();
        await sleep(1500);
        expect(!(await bidi.evalIn(fixtureTab, "!!document.body.dataset.scriptRan")), "disabled JavaScript ran on reload");
        // Only the user can turn it back on (the agent tool refuses); the settings page writes through the background.
        const back = await bidi.json(optionsTab, `browser.runtime.sendMessage({type:"pxxl:store-write",method:"setEnabled",args:[${JSON.stringify(mod.id)},true]}).then(JSON.stringify)`);
        expect(back?.result?.enabled === true, JSON.stringify(back));
        await reload();
        await waitFor(() => dataset("scriptRan"));
        await sleep(1500);
        expect((await dataset("scriptRuns")) === "1", "re-enabled script did not run exactly once");
        expect(!(await bridge.call("delete_modification", { id: mod.id })).isError, "could not delete the script");
        await reload();
        await sleep(1500);
        expect(!(await bidi.evalIn(fixtureTab, "!!document.body.dataset.scriptRan")), "deleted JavaScript ran on reload");
        return "approval required, fetch blocked, once per load, one world per script; disable and delete stop it on the next load";
      });

      await check("javascript. revoking the user-scripts permission keeps the revocation owed and says so", async () => {
        const mod = await proposeAndApprove({ tabId, title: "Revoked with the permission", description: "Checks that a revocation survives a lost permission.", javascript: `document.body.dataset.probeRan = "true";` });
        await reload();
        await waitFor(() => dataset("probeRan"));
        const observe = () => bidi.json(optionsTab, `(async () => {
          const stored = (await browser.storage.local.get("javascriptSync")).javascriptSync;
          return JSON.stringify({ dirty: stored?.pending === true, api: typeof browser.userScripts?.getScripts === "function" });
        })()`);
        expect((await bidi.json(optionsTab, `browser.permissions.remove({permissions:["userScripts"]}).then(JSON.stringify)`)) === true, "could not revoke the permission");
        // Without the permission the browser drops the registrations and the API is gone from a new context.
        const off = await bridge.call("set_modification_enabled", { id: mod.id, enabled: false });
        expect(!off.isError, textOf(off));
        expect(/not applied it yet/.test(textOf(off)), `the reply should say the change is only saved: ${textOf(off)}`);
        const owed = await observe();
        expect(owed.dirty === true && owed.api === false, `the revocation should be owed while the permission is gone: ${JSON.stringify(owed)}`);
        await reload();
        await sleep(1500);
        expect(!(await bidi.evalIn(fixtureTab, "!!document.body.dataset.probeRan")), "the script ran without the permission");
        // The settings page tells the user (read-only status: it does not try to repair anything).
        const status = await bidi.json(optionsTab, `browser.runtime.sendMessage({type:"pxxl:script-settings",action:"status"}).then(JSON.stringify)`);
        expect(status.result?.sync?.pending === true && status.result?.available === false, `settings should show the owed revocation: ${JSON.stringify(status)}`);
        // Granting the permission again needs a real user prompt that BiDi cannot answer, so the repair after it is
        // covered by the unit tests and the Chromium e2e. The delete is also only "saved" until then.
        const gone = await bridge.call("delete_modification", { id: mod.id });
        expect(/not applied it yet/.test(textOf(gone)), `delete should say it is only saved: ${textOf(gone)}`);
        return "revocation stays owed and is reported (saved, not applied) while the permission is gone; no run without the permission";
      });
    }

    /** Toggles the panel on `context` by sending the same message the toolbar button sends (see background togglePanel). */
    async function togglePanelVia(context, tabIdForPage) {
      // Preferred: real keyboard shortcut (Alt+Shift+P, the `toggle-panel` command), synthesised by BiDi.
      await bidi.send("input.performActions", {
        context,
        actions: [{
          type: "key",
          id: "kb",
          actions: [
            { type: "keyDown", value: "" }, // Alt
            { type: "keyDown", value: "" }, // Shift
            { type: "keyDown", value: "p" },
            { type: "keyUp", value: "p" },
            { type: "keyUp", value: "" },
            { type: "keyUp", value: "" },
          ],
        }],
      });
      await sleep(1500);
      const hostNow = await bidi.evalIn(context, "!!document.querySelector('pxxl-ui[data-pxxl-ui]')");
      if (hostNow) return "shortcut";
      // Fallback: ask the browser to open the panel from an extension page, as the toolbar button does.
      await bidi.evalIn(optionsTab, `(async () => { await browser.tabs.sendMessage(${tabIdForPage}, { type: "pxxl:toggle-panel" }); return "ok"; })()`);
      return "extension page message";
    }

    let toggleVia = null;
    await check("4b. the chat panel opens on the fixture page (toggle, then [data-pxxl-ui] host exists)", async () => {
      toggleVia = await togglePanelVia(fixtureTab, tabId);
      const host = await waitFor(() => bidi.evalIn(fixtureTab, "!!document.querySelector('pxxl-ui[data-pxxl-ui]')"), 10_000, 250);
      expect(host, "no pxxl-ui host after toggle");
      return `host present; toggled via ${toggleVia}`;
    });

    await check("4c. the panel iframe is present and its document loads the panel page", async () => {
      const frame = await waitFor(async () => {
        const kids = await childContexts(bidi, fixtureTab);
        return kids.find((c) => c.url.startsWith(`${EXT_ORIGIN}/panel/panel.html`)) ?? null;
      }, 15_000, 300);
      const info = await waitFor(() => bidi.evalIn(frame.context, "document.readyState + ' ' + document.body.innerText.slice(0, 120).replace(/\\n/g, ' | ')"), 15_000, 300);
      return `iframe context ${frame.context.slice(0, 8)}…, ${info}`;
    });

    await check("4d. screenshot of the open panel on the fixture page", async () => {
      await sleep(1000);
      const path = await screenshotContext(bidi, fixtureTab, "panel-open");
      return `saved ${path}`;
    });

    // -------- picked-element marks and image attachments (shared with the Chromium run, see ui-checks.mjs)
    if (!argv.has("--skip-ui")) {
      const KEYS = { Escape: "\uE00C", Enter: "\uE007", Shift: "\uE008", Control: "\uE009" };
      const panelContext = async () => (await childContexts(bidi, fixtureTab)).find((c) => c.url.startsWith(`${EXT_ORIGIN}/panel/panel.html`))?.context;
      const perform = (actions) => bidi.send("input.performActions", { context: fixtureTab, actions });
      const pointer = (...steps) => ({ type: "pointer", id: "mouse", parameters: { pointerType: "mouse" }, actions: steps });
      const at = (x, y) => ({ type: "pointerMove", x: Math.round(x), y: Math.round(y), origin: "viewport" });
      const panelEval = async (expression, userActivation = false) => {
        const r = await bidi.send("script.evaluate", {
          expression,
          target: { context: await panelContext() },
          awaitPromise: true,
          resultOwnership: "none",
          userActivation,
          serializationOptions: { maxObjectDepth: 0 },
        });
        if (r.type === "exception") throw new Error(r.exceptionDetails?.text ?? "script exception");
        return r.result.type === "undefined" || r.result.type === "null" ? null : (r.result.value ?? r.result.type);
      };
      const ui = {
        browser: "firefox",
        // The panel's data-collection consent cannot be granted from a script, so a message cannot reach a model here.
        canSend: false,
        check, expect, waitFor, sleep, log, textOf,
        callTool: (name, args) => bridge.call(name, { tabId, ...args }),
        page: {
          eval: (expression) => bidi.evalIn(fixtureTab, expression),
          move: (x, y) => perform([pointer(at(x, y))]),
          async click(x, y, { shift = false } = {}) {
            const shiftKey = (type) => perform([{ type: "key", id: "kb", actions: [{ type, value: KEYS.Shift }] }]);
            if (shift) await shiftKey("keyDown");
            try {
              await perform([pointer(at(x, y), { type: "pointerDown", button: 0 }, { type: "pointerUp", button: 0 })]);
            } finally {
              if (shift) await shiftKey("keyUp");
            }
          },
          key: (name) => perform([{ type: "key", id: "kb", actions: [{ type: "keyDown", value: KEYS[name] }, { type: "keyUp", value: KEYS[name] }] }]),
        },
        panel: {
          eval: (expression) => panelEval(expression),
          writeClipboard: (expression) => panelEval(expression, true),
          paste: () =>
            perform([{ type: "key", id: "kb", actions: [{ type: "keyDown", value: KEYS.Control }, { type: "keyDown", value: "v" }, { type: "keyUp", value: "v" }, { type: "keyUp", value: KEYS.Control }] }]),
        },
        async open() {
          // The panel is already open from the checks above; just make sure it has loaded.
          await waitFor(async () => (await panelContext()) && (await panelEval("!!document.querySelector('.panel')")), 15_000, 250);
        },
        async screenshot(name) {
          const { data } = await bidi.send("browsingContext.captureScreenshot", { context: fixtureTab });
          await mkdir(SHOT_DIR, { recursive: true });
          await writeFile(join(SHOT_DIR, `firefox-${name}.png`), Buffer.from(data, "base64"));
          return Buffer.from(data, "base64");
        },
        configure: (settings) =>
          bidi.evalIn(optionsTab, `browser.storage.local.get("settings").then((r) => browser.storage.local.set({ settings: { ...(r.settings ?? {}), ...${JSON.stringify(settings)} } })).then(() => "ok")`),
      };
      await runUiChecks(ui);
      await bidi.evalIn(fixtureTab, "window.scrollTo(0, 0), 'ok'");
    }

    // Strict CSP: a page whose CSP forbids every frame. Chrome does not apply it to extension frames; Firefox is unverified.
    const strictTab = await openTab(bidi, STRICT_URL);
    await waitForFixture(bidi, strictTab);
    await check("4e. panel on a page served with CSP `default-src 'none'; frame-src 'none'`", async () => {
      const strictTabId = untrustedJson(await bridge.call("list_tabs", {})).find((t) => t.url === STRICT_URL)?.id;
      expect(strictTabId !== undefined, "strict-CSP tab not listed by list_tabs");
      toggleVia = await togglePanelVia(strictTab, strictTabId);
      await waitFor(() => bidi.evalIn(strictTab, "!!document.querySelector('pxxl-ui[data-pxxl-ui]')"), 10_000, 250);
      // The panel must report PANEL_READY within 5 s, or the content script shows a fallback notice instead.
      await sleep(7000);
      const frame = (await childContexts(bidi, strictTab)).find((c) => c.url.startsWith(`${EXT_ORIGIN}/panel/panel.html`));
      const path = await screenshotContext(bidi, strictTab, "panel-strict-csp");
      expect(frame, "panel iframe not loaded on strict-CSP page");
      const info = await bidi.evalIn(frame.context, "document.readyState + ' ' + document.body.innerText.slice(0, 120).replace(/\\n/g, ' | ')");
      return `iframe loaded under CSP (${info}); screenshot ${path}`;
    });

    await check("4f. the MCP bridge still answers after the panel work", async () => {
      const r = await bridge.call("list_tabs", {});
      expect(!r.isError, textOf(r));
      return "list_tabs ok";
    });
  } finally {
    bridge?.close();
    if (ff) {
      try {
        ff.bidi.close();
      } catch {}
      killFirefox(ff.child);
    }
    await new Promise((resolve) => server.close(resolve));
    await rm(profileDir, { recursive: true, force: true }).catch(() => {});
    await rm(root, { recursive: true, force: true }).catch(() => {});
  }

  log(`screenshots kept in ${SCREENSHOT_DIR}`);
  log(failures ? `\n${failures} FAILED` : "\nALL PASSED");
  process.exitCode = failures ? 1 : 0;
}

main().catch((err) => {
  log(`FAIL harness - ${err.stack ?? err}`);
  process.exitCode = 1;
});
