#!/usr/bin/env node
// Take 0: the "problem" footage. The pointer visits the clutter (cookie wall, popup, ad banner, Shorts shelf), then the
// page is scrolled. No extension involved, no model.
// Output: $PXXL_VIDEO_WORK/problem/{frames,marks.json}
import { sleep } from "./lib/cdp.mjs";
import { runCleanup } from "./lib/isolation.mjs";
import { createStage } from "./lib/stage.mjs";

const stage = await createStage();
const { human } = stage;
try {
  await stage.init();
  await stage.resetMods();
  await stage.reload();
  await sleep(500);
  await human.teleport(900, 300);
  await stage.startRec("problem");
  await sleep(400);
  stage.mark("visit:cookie");
  await human.moveTo(210, 585, 700);
  await sleep(450);
  stage.mark("visit:popup");
  await human.moveTo(590, 545, 650);
  await sleep(450);
  stage.mark("visit:banner");
  await human.moveTo(930, 420, 650);
  await sleep(450);
  stage.mark("visit:shorts");
  await human.moveTo(560, 250, 650);
  await sleep(500);
  stage.mark("scroll");
  await human.scroll(330, 1500);
  await sleep(300);
  stage.mark("end");
  stage.mark("done");
} catch (err) {
  console.error("CAPTURE FAILED:", String(err.message ?? err));
  process.exitCode = 1;
} finally {
  try {
    await stage.stopRec();
    if (process.exitCode) await stage.discardRec();
    else await stage.commitRec();
  } catch (err) {
    console.error("SAVING THE TAKE FAILED:", String(err.message ?? err));
    process.exitCode = 1;
  }
  try {
    await stage.close();
  } catch (err) {
    console.error("CLEANUP FAILED:", err.message);
    process.exitCode = 1;
  }
}
await runCleanup();
