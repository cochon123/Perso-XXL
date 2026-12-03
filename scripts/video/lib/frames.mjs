// Renders HTML (title cards, captions, terminal replay, backdrops) to PNG with the same headless Chromium.
import { spawn } from "node:child_process";
import { copyFile, link, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Cdp, sleep, waitFor } from "./cdp.mjs";
import { CHROME } from "./session.mjs";
import { assertIsolated, isolatedEnv, onCleanup, removeTree, stopChild } from "./isolation.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
export const OVERLAY_DIR = join(HERE, "..", "overlay");

async function launch() {
  const profile = await mkdtemp(join(tmpdir(), "pxxl-render-"));
  const env = isolatedEnv(profile);
  assertIsolated(profile, env, []);
  let child = null;
  let done = false;
  const cleanup = async () => {
    if (done) return;
    done = true;
    await stopChild(child, 2000);
    await removeTree(profile);
  };
  onCleanup(`renderer ${profile}`, cleanup);
  child = spawn(
    CHROME,
    ["--headless=new", "--no-sandbox", `--user-data-dir=${join(profile, "data")}`, "--remote-debugging-port=0", "--no-first-run", "--disable-gpu", "--hide-scrollbars", "--force-color-profile=srgb", "--allow-file-access-from-files", "--font-render-hinting=none", "about:blank"],
    { stdio: "ignore", env },
  );
  const port = await waitFor(async () => {
    if (child.exitCode !== null || child.signalCode !== null) throw new Error("renderer Chromium exited early");
    return Number((await readFile(join(profile, "data", "DevToolsActivePort"), "utf8")).split("\n")[0]);
  }, 30_000, 150);
  const version = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
  const browser = new Cdp(version.webSocketDebuggerUrl);
  return {
    browser,
    async close() {
      browser.close();
      await cleanup();
    },
  };
}

async function openPage(browser, url, { width, height, transparent, preload }) {
  const { targetId } = await browser.send("Target.createTarget", { url: "about:blank" });
  const { sessionId } = await browser.send("Target.attachToTarget", { targetId, flatten: true });
  const send = (m, p) => browser.send(m, p, sessionId);
  await send("Page.enable");
  await send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
  if (transparent) await send("Emulation.setDefaultBackgroundColorOverride", { color: { r: 0, g: 0, b: 0, a: 0 } });
  if (preload) await send("Page.addScriptToEvaluateOnNewDocument", { source: preload });
  await send("Page.navigate", { url });
  await waitFor(async () => (await browser.eval("document.readyState", sessionId)) === "complete", 20_000, 100);
  await browser.eval("document.fonts.ready.then(() => true)", sessionId);
  await browser.eval(`Promise.all([...document.images].map(i => i.complete ? 0 : new Promise(r => { i.onload = i.onerror = r; })))`, sessionId);
  return {
    sessionId,
    eval: (expr) => browser.eval(expr, sessionId),
    async shot(path, { transparent: t = false } = {}) {
      const r = await send("Page.captureScreenshot", { format: "png", optimizeForSpeed: true, fromSurface: true });
      await writeFile(path, Buffer.from(r.data, "base64"));
    },
    async close() {
      await browser.send("Target.closeTarget", { targetId }).catch(() => {});
    },
  };
}

/** A single opaque still, e.g. a backdrop: bg.html?layout=... */
export async function renderStill(url, out, { width = 1920, height = 1080 } = {}) {
  const r = await launch();
  try {
    const page = await openPage(r.browser, url, { width, height, transparent: false });
    await page.shot(out);
  } finally {
    await r.close();
  }
}

/** Renders `spec` (see overlay.html) at `fps` for `duration` seconds into outDir/f%05d.png (transparent). */
export async function renderOverlay(spec, layout, { fps = 30, duration, outDir, concurrency = 6, width = 1920, height = 1080 }) {
  await rm(outDir, { recursive: true, force: true });
  await mkdir(outDir, { recursive: true });
  const total = Math.ceil(duration * fps);
  const preload = `window.SPEC = ${JSON.stringify(spec)}; window.LAYOUT = ${JSON.stringify(layout)};`;
  const url = pathToFileURL(join(OVERLAY_DIR, "overlay.html")).href;
  const r = await launch();
  const name = (i) => join(outDir, `f${String(i).padStart(5, "0")}.png`);
  let done = 0;
  try {
    const blank = join(outDir, "blank.png");
    const pages = await Promise.all(Array.from({ length: concurrency }, () => openPage(r.browser, url, { width, height, transparent: true, preload })));
    await pages[0].eval("window.setT(-100)");
    await pages[0].shot(blank);
    const per = Math.ceil(total / concurrency);
    await Promise.all(
      pages.map(async (page, w) => {
        let lastSig = null;
        let lastFile = null;
        for (let i = w * per; i < Math.min(total, (w + 1) * per); i++) {
          const sig = await page.eval(`window.setT(${(i / fps).toFixed(4)})`);
          const file = name(i);
          if (sig === "") await link(blank, file);
          else if (sig === lastSig && lastFile) await link(lastFile, file);
          else {
            await page.shot(file);
            lastSig = sig;
            lastFile = file;
          }
          if (++done % 300 === 0) console.log(`  overlay ${done}/${total}`);
        }
      }),
    );
    for (const p of pages) await p.close();
  } finally {
    await r.close();
  }
  return { pattern: join(outDir, "f%05d.png"), frames: total };
}
