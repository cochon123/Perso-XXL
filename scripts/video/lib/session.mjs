// A throwaway Chromium + the built extension + the helper installed into a temp HOME,
// the same way tests/e2e/run.mjs does it. Nothing outside the temp dir is touched.
import { execFileSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Cdp, sleep, waitFor } from "./cdp.mjs";
import { assertIsolated, isolatedEnv, onCleanup, removeTree, stopChild } from "./isolation.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
export const ROOT = join(HERE, "..", "..", "..");
export const CHROME = process.env.PXXL_CHROME ?? join(process.env.HOME, ".cache/ms-playwright/chromium-1255/chrome-linux64/chrome");
const SOURCE_CLI = join(ROOT, "bridge", "cli.js");
export const EXT_DIR = join(ROOT, "dist", "chrome");
export const DEMO_HOST = "lumeo.test";

/** The only files the demo server serves. Everything else, including `..` tricks, is a 404. */
const ROUTES = { "/": "lumeo.html", "/lumeo.html": "lumeo.html" };

/** Static server for the demo page, bound to 127.0.0.1, serving an explicit allowlist of routes. */
export async function startDemoServer(dir = join(HERE, "..", "demo")) {
  const server = createServer(async (req, res) => {
    const notFound = () => (res.writeHead(404, { "content-type": "text/plain" }), res.end("not found"));
    if (req.method !== "GET" && req.method !== "HEAD") return notFound();
    let path;
    try {
      path = new URL(req.url, "http://localhost").pathname; // normalises dot segments and decodes nothing else
    } catch {
      return notFound();
    }
    const name = Object.hasOwn(ROUTES, path) ? ROUTES[path] : null;
    if (!name || req.url.includes("..") || /%2e|%2f|%5c/i.test(req.url)) return notFound();
    try {
      const body = await readFile(join(dir, name));
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      res.end(req.method === "HEAD" ? undefined : body);
    } catch {
      notFound();
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  return { server, port, url: `http://${DEMO_HOST}:${port}/`, close: () => new Promise((r) => server.close(r)) };
}

export async function createSession({ build = false } = {}) {
  if (build || !existsSync(join(EXT_DIR, "manifest.json"))) execFileSync("npm", ["run", "bundle"], { cwd: ROOT, stdio: "pipe" });
  const root = await mkdtemp(join(tmpdir(), "pxxl-video-"));
  const env0 = isolatedEnv(root);
  const home = env0.HOME;
  const profileDir = join(home, "chromium-profile");
  await mkdir(profileDir, { recursive: true });
  const dirs = {
    PERSO_XXL_INSTALL_DIR: join(root, "install"),
    PERSO_XXL_CONFIG_DIR: join(root, "config"),
    PERSO_XXL_RUN_DIR: join(root, "run"),
    PERSO_XXL_CHROME_USER_DATA_DIR: profileDir,
  };
  let child = null;
  let removing = null;
  /** One cleanup promise: every caller (signal handler, finally block) awaits the same work. */
  const removeRoot = () =>
    (removing ??= (async () => {
      await stopChild(child);
      await removeTree(root);
      if (existsSync(root)) throw new Error(`temp directory ${root} could not be deleted (it may hold the API key in extension storage)`);
    })());
  onCleanup(`session ${root}`, removeRoot);
  assertIsolated(root, env0, [join(profileDir, "NativeMessagingHosts"), ...Object.values(dirs)]);
  await mkdir(join(root, "claude"), { recursive: true });
  await mkdir(join(root, "codex"), { recursive: true });
  const setupEnv = { ...env0, ...dirs, CLAUDE_CONFIG_DIR: join(root, "claude"), CODEX_HOME: join(root, "codex") };
  if (process.env.PXXL_VIDEO_PRINT_ENV) console.log("setup env:", JSON.stringify(Object.fromEntries(Object.entries(setupEnv).filter(([k]) => /^(HOME|XDG_|CHROME_|PERSO_XXL_|CLAUDE_CONFIG_DIR|CODEX_HOME)/.test(k))), null, 1));
  const setupOut = execFileSync(process.execPath, [SOURCE_CLI, "setup", "--no-wait"], { cwd: tmpdir(), env: setupEnv, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const installedCli = join(dirs.PERSO_XXL_INSTALL_DIR, "bridge", "cli.js");
  const browserEnv = { ...env0, ...dirs, PATH: "/usr/bin:/bin:" + dirname(process.execPath) + ":" + join(process.env.HOME, ".local/bin") };

  const rmProfileLock = () => rm(join(profileDir, "DevToolsActivePort"), { force: true });
  await rmProfileLock();
  child = spawn(
    CHROME,
    [
      "--headless=new",
      "--no-sandbox", // AppArmor blocks unprivileged user namespaces here; throwaway profile, local pages only
      `--user-data-dir=${profileDir}`,
      `--load-extension=${EXT_DIR}`,
      `--disable-extensions-except=${EXT_DIR}`,
      "--remote-debugging-port=0",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-gpu",
      "--hide-scrollbars",
      "--force-color-profile=srgb",
      "--font-render-hinting=none",
      `--host-resolver-rules=MAP ${DEMO_HOST} 127.0.0.1`,
      "--force-device-scale-factor=1.4",
      "--window-size=1152,790",
      "--disable-breakpad", // with a temp HOME the crash handler stalls the browser on the first scroll (then the DevTools sockets drop)
      "about:blank",
    ],
    { stdio: ["ignore", "ignore", "pipe"], env: browserEnv },
  );
  // Drain stderr: an unread pipe fills up (64 KB) and then blocks Chromium. Keep only a short tail for diagnostics.
  let stderrTail = "";
  child.stderr.on("data", (d) => (stderrTail = (stderrTail + d).slice(-2000)));
  child.on("exit", (code, signal) => process.env.PXXL_VIDEO_DEBUG && console.error(`chromium exited code=${code} signal=${signal}`));
  const port = await waitFor(async () => {
    if (child.exitCode !== null || child.signalCode !== null) throw new Error(`Chromium exited early (${child.exitCode ?? child.signalCode})`);
    return Number((await readFile(join(profileDir, "DevToolsActivePort"), "utf8")).split("\n")[0]);
  }, 30_000, 200);

  const s = {
    root, home, profileDir, dirs, installedCli, browserEnv, port, child, setupOut, mcpEnv: { ...env0, ...dirs },
    jsonList: async () => (await fetch(`http://127.0.0.1:${port}/json/list`)).json(),
    async browserCdp() {
      const version = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
      return new Cdp(version.webSocketDebuggerUrl);
    },
    async worker() {
      for (const t of (await s.jsonList()).filter((t) => t.type === "service_worker" && t.url.startsWith("chrome-extension://"))) {
        const cdp = new Cdp(t.webSocketDebuggerUrl);
        if ((await cdp.eval("chrome.runtime.getManifest().name")) === "Perso XXL") return cdp;
        cdp.close();
      }
      throw new Error("extension service worker not found");
    },
    async workerEval(expr) {
      const w = await s.worker();
      try {
        return await w.eval(expr);
      } finally {
        w.close();
      }
    },
    async openTab(url) {
      const b = await s.browserCdp();
      const { targetId } = await b.send("Target.createTarget", { url });
      b.close();
      const target = await waitFor(async () => (await s.jsonList()).find((t) => t.id === targetId), 15_000);
      const cdp = new Cdp(target.webSocketDebuggerUrl);
      await cdp.send("Page.enable");
      return { cdp, targetId };
    },
    stop: () => stopChild(child),
    /** Idempotent: stops Chromium and deletes the temp profile and home. Throws if the deletion failed. */
    cleanup: removeRoot,
  };
  return s;
}
