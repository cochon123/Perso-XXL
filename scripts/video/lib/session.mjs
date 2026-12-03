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

const HERE = dirname(fileURLToPath(import.meta.url));
export const ROOT = join(HERE, "..", "..", "..");
export const CHROME = process.env.PXXL_CHROME ?? join(process.env.HOME, ".cache/ms-playwright/chromium-1255/chrome-linux64/chrome");
const SOURCE_CLI = join(ROOT, "bridge", "cli.js");
export const EXT_DIR = join(ROOT, "dist", "chrome");
export const DEMO_HOST = "lumeo.test";

/** Static server for scripts/video/demo/*. */
export async function startDemoServer(dir = join(HERE, "..", "demo")) {
  const server = createServer(async (req, res) => {
    const path = req.url.split("?")[0];
    const name = path === "/" ? "lumeo.html" : path.slice(1);
    try {
      const body = await readFile(join(dir, name));
      const type = name.endsWith(".html") ? "text/html; charset=utf-8" : name.endsWith(".svg") ? "image/svg+xml" : "application/octet-stream";
      res.writeHead(200, { "content-type": type, "cache-control": "no-store" });
      res.end(body);
    } catch {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  return { server, port, url: `http://${DEMO_HOST}:${port}/`, close: () => new Promise((r) => server.close(r)) };
}

export async function createSession({ build = false } = {}) {
  if (build || !existsSync(join(EXT_DIR, "manifest.json"))) execFileSync("npm", ["run", "bundle"], { cwd: ROOT, stdio: "pipe" });
  const root = await mkdtemp(join(tmpdir(), "pxxl-video-"));
  const home = join(root, "home");
  const profileDir = join(home, "chromium-profile");
  await mkdir(profileDir, { recursive: true });
  const dirs = {
    PERSO_XXL_INSTALL_DIR: join(root, "install"),
    PERSO_XXL_CONFIG_DIR: join(root, "config"),
    PERSO_XXL_RUN_DIR: join(root, "run"),
    PERSO_XXL_CHROME_USER_DATA_DIR: profileDir,
  };
  await mkdir(join(root, "claude"), { recursive: true });
  await mkdir(join(root, "codex"), { recursive: true });
  const setupEnv = { ...process.env, ...dirs, HOME: home, CLAUDE_CONFIG_DIR: join(root, "claude"), CODEX_HOME: join(root, "codex") };
  const setupOut = execFileSync(process.execPath, [SOURCE_CLI, "setup", "--no-wait"], { cwd: tmpdir(), env: setupEnv, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const installedCli = join(dirs.PERSO_XXL_INSTALL_DIR, "bridge", "cli.js");
  const browserEnv = { ...process.env, ...dirs, PATH: "/usr/bin:/bin:" + dirname(process.execPath) + ":" + join(process.env.HOME, ".local/bin") };

  const rmProfileLock = () => rm(join(profileDir, "DevToolsActivePort"), { force: true });
  await rmProfileLock();
  const child = spawn(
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
      "about:blank",
    ],
    { stdio: ["ignore", "ignore", "pipe"], env: browserEnv },
  );
  const port = await waitFor(async () => Number((await readFile(join(profileDir, "DevToolsActivePort"), "utf8")).split("\n")[0]), 30_000, 200);

  const s = {
    root, home, profileDir, dirs, installedCli, port, child, setupOut, mcpEnv: { ...process.env, ...dirs },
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
    async stop() {
      if (child.exitCode === null) {
        const exited = new Promise((r) => child.once("exit", r));
        child.kill("SIGTERM");
        const t = setTimeout(() => child.kill("SIGKILL"), 5000);
        await exited;
        clearTimeout(t);
      }
    },
    async cleanup() {
      await s.stop();
      await rm(root, { recursive: true, force: true }).catch(() => {});
    },
  };
  return s;
}
