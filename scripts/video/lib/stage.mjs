// Shared scene plumbing for the capture scripts: a recorded tab with a human pointer and the panel attached.
import { readFileSync } from "node:fs";
import { cp, mkdir, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { sleep, waitFor } from "./cdp.mjs";
import { createHuman } from "./human.mjs";
import { startRecording } from "./recorder.mjs";
import { createSession, startDemoServer } from "./session.mjs";
import { onCleanup } from "./isolation.mjs";
import { redact } from "./redact.mjs";

export const VIEWPORT = { width: 1152, height: 648 };
export const DSF = 1.4;
export const WORK = process.env.PXXL_VIDEO_WORK ?? join(homedir(), ".cache", "pxxl-video-work");
const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const ENV_FILE = process.env.PXXL_ENV_FILE ?? join(REPO_ROOT, ".env");

/** The OpenRouter key, read from the .env file. Never printed or logged. */
export function readOpenRouterKey() {
  const m = /^OPENROUTER_API_KEY=(.*)$/m.exec(readFileSync(ENV_FILE, "utf8"));
  if (!m) throw new Error("OPENROUTER_API_KEY missing");
  return m[1].trim().replace(/^["']|["']$/g, "");
}

export async function createStage() {
  const demo = await startDemoServer();
  onCleanup("demo server", () => demo.close());
  const session = await createSession();
  const { cdp: page } = await session.openTab(demo.url);
  await page.send("Emulation.setDeviceMetricsOverride", { ...VIEWPORT, deviceScaleFactor: DSF, mobile: false });
  await page.send("Page.bringToFront");
  const browser = await session.browserCdp();
  let panelSession = null;
  const human = createHuman({ page, browser, getPanelSession: () => panelSession, viewport: VIEWPORT });
  const stage = {
    demo, session, page, browser, human, marks: [], rec: null,
    tabId: null,
    get panelSession() {
      return panelSession;
    },
    mark(name, extra = {}) {
      const m = { name, t: Date.now(), ...extra };
      stage.marks.push(m);
      console.log(`  [mark] ${name}`);
      return m;
    },
    async init() {
      await page.eval("document.readyState === 'complete'");
      await waitFor(() => page.eval("!!document.querySelector('.video-card')"), 15_000);
      await human.setup();
      stage.tabId = await session.workerEval(`chrome.tabs.query({}).then(ts => ts.find(t => t.url.includes("${demo.url}")).id)`);
    },
    /** Settings are written through the extension's own storage; the key never leaves this process. */
    async useOpenRouter() {
      const key = readOpenRouterKey();
      await session.workerEval(`chrome.storage.local.set({ settings: { provider: "openrouter", baseUrl: "", apiKey: ${JSON.stringify(key)}, model: "openai/gpt-6-luna" } }).then(() => true)`);
    },
    async useClaude() {
      await session.workerEval(`chrome.storage.local.set({ settings: { provider: "claude", baseUrl: "", apiKey: "", model: "" } }).then(() => true)`);
    },
    resetMods: () => session.workerEval(`chrome.storage.local.set({ modifications: {} }).then(() => true)`),
    async reload() {
      const loaded = page.waitEvent("Page.loadEventFired", 20_000);
      await page.send("Page.reload", { ignoreCache: true });
      await loaded;
      await waitFor(() => page.eval("!!document.querySelector('.video-card')"), 15_000);
      await human.reshow();
    },
    /** Frames go to a staging dir inside the temp root; they reach WORK only through commitRec() after validation. */
    async startRec(name) {
      stage.recName = name;
      stage.recDir = join(session.root, "staging", name);
      await mkdir(stage.recDir, { recursive: true });
      stage.rec = await startRecording(page, join(stage.recDir, "frames"), { width: 1600, height: 900, quality: 82 });
      stage.mark("rec:start");
    },
    async stopRec() {
      if (!stage.rec) return null;
      const index = await stage.rec.stop();
      stage.rec = null;
      await writeFile(join(stage.recDir, "marks.json"), JSON.stringify(stage.marks, null, 1));
      return index;
    },
    /** Moves a finished, validated take from staging into WORK/<name> (replacing the old take). `files` are extra {name: text}. */
    async commitRec(files = {}) {
      const dest = join(WORK, stage.recName);
      for (const [name, text] of Object.entries(files)) await writeFile(join(stage.recDir, name), text);
      await mkdir(WORK, { recursive: true });
      await rm(dest, { recursive: true, force: true });
      await cp(stage.recDir, dest, { recursive: true });
      await rm(stage.recDir, { recursive: true, force: true });
      return dest;
    },
    /** Aborted take: the staged frames (which may show an error) are deleted. */
    async discardRec() {
      if (stage.recDir) await rm(stage.recDir, { recursive: true, force: true });
    },
    // ---------------------------------------------------------------- panel
    async openPanel() {
      await session.workerEval(`chrome.tabs.sendMessage(${stage.tabId}, { type: "pxxl:toggle-panel" }).then(() => "ok")`);
      const target = await waitFor(async () => (await browser.send("Target.getTargets")).targetInfos.find((t) => t.type === "iframe" && /panel\/panel\.html/.test(t.url)), 15_000, 200);
      stage.panelOrigin = `chrome-extension://${new URL(target.url).host}`;
      panelSession = (await browser.send("Target.attachToTarget", { targetId: target.targetId, flatten: true })).sessionId;
      await waitFor(() => stage.pe("document.readyState === 'complete' && !!document.querySelector('.panel')"), 15_000, 200);
      // If a provider error ever shows up, keep its text out of the recorded frames (the take is aborted anyway).
      await stage.pe(`document.head.append(Object.assign(document.createElement("style"), { textContent: ".bubble.error, .command { visibility: hidden !important; }" })), true`);
      await human.reshow();
    },
    pe: (expr, opts) => browser.eval(expr, panelSession, opts),
    /** Centre of a panel element in page (viewport) coordinates. */
    async panelPoint(selector, nth = 0) {
      await waitFor(() => stage.pe(`(() => { const e = document.querySelectorAll(${JSON.stringify(selector)})[${nth}]; if (!e) return false; const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; })()`), 8000, 100);
      await sleep(120); // let a resize/animation settle
      const r = JSON.parse(await stage.pe(`(() => { const e = document.querySelectorAll(${JSON.stringify(selector)})[${nth}]; if (!e) return "null"; const r = e.getBoundingClientRect(); return JSON.stringify({ x: r.x, y: r.y, w: r.width, h: r.height, iw: innerWidth, ih: innerHeight }); })()`));
      if (!r) throw new Error(`panel element not found: ${selector}`);
      return { x: VIEWPORT.width - 16 - r.iw + r.x + r.w / 2, y: VIEWPORT.height - 16 - r.ih + r.y + r.h / 2, w: r.w, h: r.h };
    },
    /** Move the pointer to a panel element and click it. `viaDom`: the click itself is dispatched in the panel
     *  (headless Chromium does not route a CDP mouse press into the panel while the picker has the page focused);
     *  the pointer, its press animation and the product's own click handler are the same. */
    async clickPanel(selector, nth = 0, { viaDom = false } = {}) {
      const p = await stage.panelPoint(selector, nth);
      await human.moveTo(p.x + (Math.random() - 0.5) * Math.min(p.w * 0.4, 8), p.y + (Math.random() - 0.5) * Math.min(p.h * 0.4, 6));
      await sleep(180);
      if (!viaDom) return human.click();
      await page.eval(`window.__pxc.down(), window.__pxc.ripple()`);
      await sleep(90);
      await stage.pe(`document.querySelectorAll(${JSON.stringify(selector)})[${nth}].click(), true`, { userGesture: true });
      await page.eval(`window.__pxc.up()`);
    },
    async typeInPanel(text, { label, ...opts } = {}) {
      await stage.clickPanel("textarea.input");
      await sleep(300);
      if (label) stage.mark(`${label}:type-start`);
      await human.type(text, opts);
    },
    /** Press Send with the mouse and wait for the run to finish. Returns how long it ran (ms). */
    async sendAndWait(label, { timeoutMs = 300_000 } = {}) {
      await sleep(450);
      await stage.clickPanel(".icon-btn.send");
      const t0 = Date.now();
      stage.mark(`${label}:send`);
      await waitFor(() => stage.pe("(() => { const b = document.querySelector('.icon-btn.stop'); return !!b && !b.hidden; })()"), 20_000, 100).catch(() => {});
      await waitFor(() => stage.pe("(() => { const b = document.querySelector('.icon-btn.stop'); return !b || b.hidden; })()"), timeoutMs, 400);
      stage.mark(`${label}:done`);
      await stage.assertNoPanelError(label);
      return Date.now() - t0;
    },
    /** A provider or connection error in the panel makes the take invalid: abort, and never keep its text. */
    async assertNoPanelError(label) {
      const n = Number(await stage.pe(`document.querySelectorAll('.bubble.error').length`));
      if (n > 0) throw new Error(`run ${label}: the panel showed an error bubble (text not saved); fix the provider/key and record again`);
    },
    panelTranscript: () => stage.pe("[...document.querySelectorAll('.bubble, .activity, .error')].map(e => e.className.split(' ').join('.') + ': ' + (e.classList.contains('error') ? '[error bubble, text withheld]' : e.textContent.trim().slice(0, 200))).join('\\n')").then(redact),
    /** Idempotent: every call awaits the same cleanup. Always deletes the temp profile and home; throws if that failed. */
    close() {
      return (stage.closing ??= (async () => {
        stage.rec = null;
        try {
          await human.keycaps([]);
        } catch {}
        browser.close();
        page.close();
        const errors = [];
        for (const fn of [() => session.cleanup(), () => demo.close()]) {
          try {
            await fn();
          } catch (err) {
            errors.push(err.message);
          }
        }
        if (errors.length) throw new Error(errors.join("; "));
      })());
    },
  };
  return stage;
}
