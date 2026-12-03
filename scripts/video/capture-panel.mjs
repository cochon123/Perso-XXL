#!/usr/bin/env node
// Take 1: the in-page chat panel on a real model (OpenRouter openai/gpt-6-luna), recorded as screencast frames.
// Output: $PXXL_VIDEO_WORK/panel/{frames,marks.json,transcripts.json}
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { sleep } from "./lib/cdp.mjs";
import { createStage } from "./lib/stage.mjs";
import { runCleanup } from "./lib/isolation.mjs";
import { redactDeep } from "./lib/redact.mjs";

const PROMPT_A = "Hide the ads, Shorts, cookie banner and the newsletter popup, and make the site dark with a pink accent.";
const PROMPT_B = "Hide every video from these channels.";
const PROMPT_C = "Remove this chat bubble.";

const stage = await createStage();
const { page, human, session } = stage;
const transcripts = {};
const timings = {};
let failed = null;
try {
  await stage.init();
  await stage.useOpenRouter();
  await stage.resetMods();
  await stage.reload();
  await sleep(800);
  await human.teleport(760, 470);
  await stage.startRec("panel");
  await sleep(1200);

  // --- the problem: a cluttered page
  stage.mark("problem:start");
  await human.moveTo(520, 360, 900);
  await human.scroll(330, 2200);
  await sleep(700);
  await human.moveTo(380, 260, 700);
  await sleep(500);
  await human.scroll(-330, 1500);
  await sleep(600);
  stage.mark("problem:end");

  // --- open the panel with its shortcut (shown as key caps)
  stage.mark("open:keys");
  await human.keycaps(["Alt", "Shift", "P"]);
  await sleep(1100);
  await stage.openPanel();
  stage.mark("open:panel");
  await sleep(300);
  await human.keycaps([]);
  await sleep(500);

  // --- A: a request, streamed, the page changes
  await stage.typeInPanel(PROMPT_A, { label: "A", cps: 13 });
  stage.mark("A:typed");
  timings.A = await stage.sendAndWait("A");
  transcripts.A = await stage.panelTranscript();
  await human.moveTo(430, 330, 800);
  await sleep(1600);

  // --- B: the picker, numbered outlines, then "these"
  const cardAvatar = async (channel, nth = 0) =>
    JSON.parse(
      await page.eval(`(() => {
      const cards = [...document.querySelectorAll('.video-card')].filter(c => c.querySelector('.channel').textContent.trim() === ${JSON.stringify(channel)} && getComputedStyle(c).display !== 'none');
      const c = cards[${nth}]; if (!c) return 'null';
      const r = c.querySelector('.av').getBoundingClientRect();
      return JSON.stringify({ x: r.x + r.width / 2, y: r.y + r.height / 2 });
    })()`),
    );
  stage.mark("B:start");
  await stage.clickPanel(".composer-row .icon-btn.pick");
  stage.mark("B:pick-on");
  await sleep(450);
  await page.eval(`(() => { const c = [...document.querySelectorAll('.video-card')].find(c => c.querySelector('.channel').textContent.trim() === 'Reaction Lab'); window.scrollTo(0, Math.max(0, c.getBoundingClientRect().top + scrollY - 100)); })()`);
  await sleep(300);
  const q1 = await cardAvatar("Reaction Lab", 0);
  await human.moveTo(q1.x - 120, q1.y - 40, 800);
  await human.moveTo(q1.x, q1.y, 450);
  await sleep(350);
  await human.click({ shift: true });
  stage.mark("B:pick1");
  await sleep(350);
  const q2 = await cardAvatar("Pranks Inc", 0);
  await human.moveTo(q2.x - 90, q2.y + 30, 800);
  await human.moveTo(q2.x, q2.y, 450);
  await sleep(350);
  await human.click({ shift: true });
  stage.mark("B:pick2");
  await sleep(500);
  await stage.clickPanel(".pickbar-done", 0, { viaDom: true });
  stage.mark("B:picked");
  console.log("  chips after picking:", await stage.pe(`document.querySelectorAll('.chips .chip').length`));
  await sleep(500);
  await stage.typeInPanel(PROMPT_B, { label: "B", cps: 13 });
  timings.B = await stage.sendAndWait("B");
  transcripts.B = await stage.panelTranscript();
  await human.moveTo(430, 330, 800);
  await sleep(1400);

  // --- C: paste a screenshot of the thing that annoys you
  stage.mark("C:start");
  await page.eval(`window.scrollTo(0, 0)`);
  const r = JSON.parse(await page.eval(`(() => { const r = document.querySelector('#support-chat').getBoundingClientRect(); return JSON.stringify({ x: r.x, y: r.y, width: r.width, height: r.height }); })()`));
  const shot = await page.send("Page.captureScreenshot", { format: "png", clip: { x: r.x - 6, y: r.y - 6, width: r.width + 12, height: r.height + 12, scale: 1 } });
  await stage.clickPanel("textarea.input");
  await sleep(300);
  const b2 = await session.browserCdp();
  await b2.send("Browser.grantPermissions", { origin: stage.panelOrigin, permissions: ["clipboardReadWrite", "clipboardSanitizedWrite"] });
  b2.close();
  await stage.pe(
    `(async () => { const bin = atob(${JSON.stringify(shot.data)}); const u = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i); await navigator.clipboard.write([new ClipboardItem({ "image/png": new Blob([u], { type: "image/png" }) })]); return true; })()`,
    { userGesture: true },
  );
  await human.keycaps(["Ctrl", "V"]);
  await sleep(550);
  await human.key("v", { code: "KeyV", vk: 86, modifiers: 2, commands: ["paste"] });
  stage.mark("C:pasted");
  await sleep(600);
  await human.keycaps([]);
  await sleep(400);
  await stage.clickPanel("textarea.input");
  await sleep(250);
  stage.mark("C:type-start");
  await human.type(PROMPT_C, { cps: 13 });
  timings.C = await stage.sendAndWait("C");
  transcripts.C = await stage.panelTranscript();
  await human.moveTo(430, 330, 800);
  await sleep(1300);

  // --- This page: toggles
  stage.mark("D:start");
  await stage.clickPanel(".tabs button", 1);
  await sleep(1100);
  const titles = JSON.parse(await stage.pe(`JSON.stringify([...document.querySelectorAll('.mod-title')].map(e => e.textContent))`));
  transcripts.mods = titles;
  console.log("  mods:", titles);
  let idx = titles.findIndex((t) => /dark|theme|pink|night|colou?r/i.test(t));
  if (idx < 0) idx = 0;
  await stage.clickPanel(".mod .switch", idx);
  stage.mark("D:off");
  await sleep(1900);
  await stage.clickPanel(".mod .switch", idx);
  stage.mark("D:on");
  await sleep(1500);

  // --- Reload: it persists
  stage.mark("E:start");
  await human.keycaps(["F5"]);
  await sleep(800);
  await stage.reload();
  stage.mark("E:reloaded");
  await sleep(300);
  await human.keycaps([]);
  await human.moveTo(520, 340, 900);
  await sleep(2800);
  stage.mark("end");
} catch (err) {
  failed = err;
  console.error("CAPTURE FAILED:", String(err.message ?? err));
  console.error(await stage.panelTranscript().catch(() => ""));
} finally {
  try {
    const index = await stage.stopRec();
    console.log("frames:", index?.frames?.length, "timings(ms):", JSON.stringify(timings));
    console.log("transcripts:\n", JSON.stringify(redactDeep(transcripts), null, 1));
    if (!failed && !stage.marks.some((m) => m.name === "end")) failed = new Error("the take did not reach its end");
    // Frames reach WORK only after the take passed: an aborted take (possibly showing an error) is deleted.
    if (failed) await stage.discardRec();
    else await stage.commitRec({ "transcripts.json": JSON.stringify(redactDeep({ failed: false, transcripts, timings }), null, 1) });
  } catch (err) {
    failed = failed ?? err;
    console.error("SAVING THE TAKE FAILED:", String(err.message ?? err));
    await stage.discardRec().catch(() => {});
  }
  try {
    await stage.close();
  } catch (err) {
    failed = failed ?? err;
    console.error("CLEANUP FAILED:", err.message);
  }
}
if (failed) console.error("FAILED:", String(failed.message ?? failed));
await runCleanup();
process.exit(failed ? 1 : 0);
