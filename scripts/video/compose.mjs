#!/usr/bin/env node
// Edits the recorded takes into the final video.
//   node scripts/video/compose.mjs [--reuse-pieces] [--reuse-overlay] [--out /tmp/pxxl-video]
// Inputs : $PXXL_VIDEO_WORK/{problem,panel,agent} (see capture-*.mjs)
// Outputs: <out>/perso-xxl-demo.mp4 (+ work files under $PXXL_VIDEO_WORK/build, spec.json for the storyboard)
import { existsSync } from "node:fs";
import { copyFile, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { renderOverlay, renderStill, OVERLAY_DIR } from "./lib/frames.mjs";
import { FPS, FULL, SPLIT, composeScene, ff, loadTake, makeClip, stillVideo } from "./lib/media.mjs";
import { WORK } from "./lib/stage.mjs";
import { validateTakes } from "./lib/takes.mjs";
import { pathToFileURL } from "node:url";

const argv = process.argv.slice(2);
const flag = (n) => argv.includes(n);
const OUT = argv.includes("--out") ? argv[argv.indexOf("--out") + 1] : "/tmp/pxxl-video";
validateTakes(); // before any Chromium, FFmpeg or output directory work
const BUILD = join(WORK, "build");
await mkdir(BUILD, { recursive: true });
await mkdir(OUT, { recursive: true });

const problem = loadTake("problem");
const panel = loadTake("panel");
const agent = loadTake("agent");
const P = panel.marks;
const A = agent.marks;

// ------------------------------------------------------------------ backdrops
const bgUrl = (layout) => pathToFileURL(join(OVERLAY_DIR, "bg.html")).href + (layout ? `?layout=${encodeURIComponent(JSON.stringify(layout))}` : "");
const bg = { plain: join(BUILD, "bg-plain.png"), full: join(BUILD, "bg-full.png"), split: join(BUILD, "bg-split.png") };
if (!flag("--reuse-pieces") || !existsSync(bg.full)) {
  await renderStill(bgUrl(null), bg.plain);
  await renderStill(bgUrl(FULL.win), bg.full);
  await renderStill(bgUrl(SPLIT.win), bg.split);
}

// ------------------------------------------------------------------ pieces (each renders to a 1920x1080 mp4)
const pieces = [];
let cursor = 0; // output time
const clipOpts = { crf: 12 };

/** Registers a piece and returns its start time. */
const addPiece = (name, dur, file) => {
  const piece = { name, start: cursor, dur, file };
  pieces.push(piece);
  cursor += dur;
  return piece;
};
const f = (n) => join(BUILD, n);

// 1. hook: before/after wipe, full-bleed
const hookBefore = makeClip(panel, [{ from: 0.05, to: 1.15, speed: 0.58 }], f("hook-before.mp4"), clipOpts);
const hookAfter = makeClip(panel, [{ from: P["E:reloaded"] + 0.5, to: P["E:reloaded"] + 2.4 }], f("hook-after.mp4"), clipOpts);
const HOOK_DUR = 3.0;
const hook = addPiece("hook", HOOK_DUR, f("piece-hook.mp4"));
if (!flag("--reuse-pieces") || !existsSync(hook.file)) {
  ff(["-i", hookBefore.file, "-i", hookAfter.file, "-filter_complex", `[0:v]scale=1920:1080:flags=lanczos,setsar=1[a];[1:v]scale=1920:1080:flags=lanczos,setsar=1[b];[a][b]xfade=transition=wipeleft:duration=0.8:offset=1.1,format=yuv420p[v]`, "-map", "[v]", "-t", String(HOOK_DUR), "-r", String(FPS), "-c:v", "libx264", "-crf", "14", "-preset", "medium", hook.file]);
}

// 2. problem: the pointer visits the clutter
const probClip = makeClip(problem, [{ from: 0.35, to: 6.05, speed: 1.2 }], f("problem.mp4"), clipOpts);
const prob = addPiece("problem", probClip.duration, f("piece-problem.mp4"));
if (!flag("--reuse-pieces") || !existsSync(prob.file)) composeScene({ bg: bg.full, clip: probClip.file, box: FULL.content, dur: probClip.duration, out: prob.file });

// 3. brand card (backdrop only; the card itself is drawn in the overlay)
const BRAND_DUR = 3.0;
const brand = addPiece("brand", BRAND_DUR, f("piece-brand.mp4"));
if (!flag("--reuse-pieces") || !existsSync(brand.file)) stillVideo(bg.plain, BRAND_DUR, brand.file);

// 4. the in-page panel
const seg = (from, to, speed = 1) => ({ from, to, speed });
const panelSegments = [
  seg(P["open:keys"] - 0.25, P["A:type-start"]),
  seg(P["A:type-start"], P["A:typed"], 1.4),
  seg(P["A:typed"], P["A:send"] + 1.4),
  seg(P["A:send"] + 1.4, P["A:done"] - 0.25, 4),
  seg(P["A:done"] - 0.25, P["B:start"] - 0.05),
  seg(P["B:start"], P["B:type-start"], 1.8),
  seg(P["B:type-start"], P["B:send"], 1.5),
  seg(P["B:send"], P["B:send"] + 1.4),
  seg(P["B:send"] + 1.4, P["B:done"] - 0.25, 4),
  seg(P["B:done"] - 0.25, P["B:done"] + 1.65),
  seg(P["C:start"], P["C:send"] + 0.2, 1.5),
  seg(P["C:send"] + 0.2, P["C:send"] + 1.4),
  seg(P["C:send"] + 1.4, P["C:done"] - 0.25, 4),
  seg(P["C:done"] - 0.25, P["C:done"] + 1.45),
  seg(P["D:start"] + 0.05, P["E:start"] - 0.05, 1.4),
  seg(P["E:start"], P["E:reloaded"] + 2.9),
];
const panelClip = makeClip(panel, panelSegments, f("panel.mp4"), clipOpts);
const pt = (src) => panelClip.toOut(src); // output time inside the panel piece
const pan = addPiece("panel", panelClip.duration, f("piece-panel.mp4"));
const FOCUS = { cx: 0.81, cy: 0.6 }; // the chat panel
const zoom = [
  { t: 0, z: 1 },
  { t: pt(P["open:panel"]) + 0.2, z: 1 },
  { t: pt(P["open:panel"]) + 1.3, z: 1.34, ...FOCUS },
  { t: pt(P["A:send"]) + 0.2, z: 1.34, ...FOCUS },
  { t: pt(P["A:send"]) + 1.2, z: 1, cx: 0.5, cy: 0.5 },
  { t: pt(P["B:start"]) + 0.1, z: 1, cx: 0.5, cy: 0.5 },
  { t: pt(P["B:start"]) + 1.0, z: 1.13, cx: 0.36, cy: 0.5 },
  { t: pt(P["B:picked"]) - 0.2, z: 1.13, cx: 0.36, cy: 0.5 },
  { t: pt(P["B:picked"]) + 0.5, z: 1.34, ...FOCUS },
  { t: pt(P["B:send"]) + 0.2, z: 1.34, ...FOCUS },
  { t: pt(P["B:send"]) + 1.2, z: 1, cx: 0.5, cy: 0.5 },
  { t: pt(P["C:start"]) + 0.1, z: 1, cx: 0.5, cy: 0.5 },
  { t: pt(P["C:start"]) + 0.9, z: 1.34, ...FOCUS },
  { t: pt(P["C:send"]) + 0.2, z: 1.34, ...FOCUS },
  { t: pt(P["C:send"]) + 1.2, z: 1, cx: 0.5, cy: 0.5 },
  { t: pt(P["D:start"]) + 0.2, z: 1, cx: 0.5, cy: 0.5 },
  { t: pt(P["D:start"]) + 1.0, z: 1.26, cx: 0.84, cy: 0.42 },
  { t: pt(P["D:on"]) + 1.0, z: 1.26, cx: 0.84, cy: 0.42 },
  { t: pt(P["D:on"]) + 1.8, z: 1, cx: 0.5, cy: 0.5 },
  { t: panelClip.duration, z: 1.0 },
].filter((k, i, a) => i === 0 || k.t > a[i - 1].t);
if (!flag("--reuse-pieces") || !existsSync(pan.file)) composeScene({ bg: bg.full, clip: panelClip.file, box: FULL.content, dur: panelClip.duration, zoom, out: pan.file });

// 5. the agent in a terminal, next to the live browser
const agentSegments = [
  seg(0.2, 1.8, 1.6 / 2.4),
  seg(1.8, 3.0, 2), // the CLI starting up
  seg(3.0, A["agent:end"] + 2.0),
];
const agentClip = makeClip(agent, agentSegments, f("agent.mp4"), clipOpts);
const ag = addPiece("agent", agentClip.duration, f("piece-agent.mp4"));
if (!flag("--reuse-pieces") || !existsSync(ag.file)) composeScene({ bg: bg.split, clip: agentClip.file, box: SPLIT.content, dur: agentClip.duration, out: ag.file });

// 6. trust + call to action cards
const TRUST_DUR = 5.4;
const trust = addPiece("trust", TRUST_DUR, f("piece-trust.mp4"));
const CTA_DUR = 4.6;
const cta = addPiece("cta", CTA_DUR, f("piece-cta.mp4"));
for (const p of [trust, cta]) if (!flag("--reuse-pieces") || !existsSync(p.file)) stillVideo(bg.plain, p.dur, p.file);

const TOTAL = cursor;
console.log("pieces:", pieces.map((p) => `${p.name} ${p.start.toFixed(2)}+${p.dur.toFixed(2)}`).join(", "), "total", TOTAL.toFixed(2));

// concat the base track
const list = f("base.txt");
await writeFile(list, pieces.map((p) => `file '${p.file}'`).join("\n"));
ff(["-f", "concat", "-safe", "0", "-i", list, "-c", "copy", f("base.mp4")]);

// ------------------------------------------------------------------ overlay (captions, cards, terminal, badges)
const items = [];
const T = (piece, t) => piece.start + t;
const cap = (t0, t1, html, extra = {}) => items.push({ type: "caption", t0, t1, html, fin: 0.22, fout: 0.16, ...extra });
const seq = (list) => {
  list.forEach((c, i) => {
    const next = list[i + 1];
    if (next) c.t1 = Math.min(c.t1, next.t0 - 0.05);
  });
  items.push(...list);
};
const mk = (t0, t1, html, extra = {}) => ({ type: "caption", t0, t1, html, fin: 0.22, fout: 0.16, ...extra });

// hook
items.push({ type: "hero", t0: 0, t1: 1.55, html: "Don't like how a website looks?", fin: 0.15, fout: 0.15 });
items.push({ type: "hero", t0: 1.6, t1: HOOK_DUR, html: 'Just <span class="p">describe</span> the change.', fin: 0.2, fout: 0.2 });

// problem
const pr = (src) => T(prob, probClip.toOut(src));
items.push(mk(T(prob, 0.1), T(prob, prob.dur - 0.05), 'Every site is full of clutter <b class="p">you can\'t control</b>'));
const callouts = [
  { src: problem.marks["visit:cookie"] + 0.7, text: "Cookie wall", x: 612, y: 925, dir: "right" },
  { src: problem.marks["visit:popup"] + 0.7, text: "Popup", x: 780, y: 690 },
  { src: problem.marks["visit:banner"] + 0.7, text: "Ad banner", x: 1470, y: 628, dir: "right" },
  { src: problem.marks["visit:shorts"] + 0.7, text: "Shorts shelf", x: 1400, y: 424, dir: "right" },
];
for (const c of callouts) items.push({ type: "callout", t0: pr(c.src), t1: T(prob, prob.dur - 0.05), text: c.text, x: c.x, y: c.y, dir: c.dir, fin: 0.2, fout: 0.2 });

// brand card
items.push({ type: "card", kind: "brand", t0: brand.start - 0.12, t1: brand.start + brand.dur + 0.12, tagline: 'Change any website by <span class="p">describing it</span>.', tagline2: "Saved per site. Undo anytime.", fin: 0.3, fout: 0.3 });

// panel captions
const ppt = (name, d = 0) => T(pan, pt(P[name]) + d);
items.push({ type: "tag", t0: T(pan, 0.3), t1: T(pan, pan.dur - 0.3), text: "Way 1 · In-page chat" });
seq([
  mk(T(pan, 0.15), ppt("A:type-start", -0.1), 'Press <b class="p">Alt+Shift+P</b> on any site'),
  mk(ppt("A:type-start"), ppt("A:send", -0.1), 'Say what you want, <b class="p">in plain words</b>'),
  mk(ppt("A:send"), ppt("A:done", 0.35), 'It reads the page, previews, checks a screenshot… and <b class="p">saves</b>'),
  mk(ppt("A:done", 0.4), ppt("B:start", 0.1), 'Ads, popup and cookie bar gone. Dark theme on. <b class="p">Done.</b>'),
  mk(ppt("B:start", 0.2), ppt("B:picked", 0.3), 'Or point at things: <b class="p">numbered outlines</b>'),
  mk(ppt("B:picked", 0.4), ppt("B:send", 0.0), 'Then just say “<b class="p">these</b>”'),
  mk(ppt("B:send", 0.05), ppt("B:done", 1.7), 'It knows exactly which elements you meant'),
  mk(ppt("C:start", 0.05), ppt("C:send", 0.1), 'Paste a <b class="p">screenshot</b> of what annoys you'),
  mk(ppt("C:send", 0.15), ppt("C:done", 1.5), 'Chat bubble gone. Same panel, same one-line request.'),
  mk(ppt("D:start", 0.08), ppt("D:off", -0.1), 'Every change lives under <b class="p">This page</b>'),
  mk(ppt("D:off", -0.05), ppt("D:on", -0.1), 'One click turns it <b class="p">off</b>…'),
  mk(ppt("D:on", -0.05), ppt("E:start", -0.1), '…and <b class="p">back on</b>'),
  mk(ppt("E:start", 0.05), T(pan, pan.dur - 0.05), 'Reload: <b class="p">still there</b>. Saved per site.'),
]);

// speed badges (honesty): whenever footage plays faster than 1.25x
function badges(piece, clip, x, y) {
  for (const s of clip.map) {
    if (s.speed > 1.25) {
      const label = `⏩ ${Number.isInteger(s.speed) ? s.speed : s.speed.toFixed(1)}×`;
      items.push({ type: "badge", t0: piece.start + s.o0 + 0.02, t1: piece.start + s.o1 - 0.02, text: label, x, y, fin: 0.12, fout: 0.12 });
    }
  }
}
badges(pan, panelClip, FULL.content.x + FULL.content.w - 140, FULL.content.y + 14);
badges(prob, probClip, FULL.content.x + FULL.content.w - 140, FULL.content.y + 14);

// agent piece: terminal replay of the real stream-json transcript
const ev = JSON.parse((await import("node:fs")).readFileSync(join(agent.dir, "events.json"), "utf8"));
const invalid = (why) => {
  console.error(`INVALID TAKE (agent): ${why}. Run scripts/video/capture-agent.mjs again.`);
  process.exit(1);
};
if (ev.valid === false) invalid("the saved run was marked invalid (claude failed or made no tool calls)");
if (!ev.events.some((e) => e.event.type === "assistant" && e.event.message.content.some((c) => c.type === "tool_use"))) invalid("the transcript has no tool calls");
const tOut = (ms) => ag.start + agentClip.toOut((ms - agent.idx.startedAt) / 1000);
const shorten = (s, n) => (s.length > n ? s.slice(0, n - 1).trimEnd() + "…" : s);
const stripPage = (s) => s.replace(/<\/?page_content[^>]*>/g, "").replace(/\s+/g, " ").trim();
const blocks = [];
const cmdStart = ag.start + 0.15;
const cmdText = `claude -p "${ev.prompt}" --model ${ev.model} --mcp-config perso-xxl.json`;
blocks.push({ kind: "cmd", t: cmdStart, text: cmdText, cps: 62 });
const enter = cmdStart + cmdText.length / 62 + 0.25;
let lastT = enter;
const thinkAt = [];
const toolUses = new Map();
for (const { t, event } of ev.events) {
  if (event.type === "assistant") {
    for (const c of event.message.content) {
      if (c.type === "tool_use") {
        const name = c.name.replace("mcp__perso-xxl__", "");
        const input = JSON.stringify(c.input);
        const at = Math.max(tOut(t), enter + 0.1);
        blocks.push({ kind: "tool", t: at, name: `perso-xxl - ${name}`, args: input === "{}" ? "()" : `(${shorten(input, 64)})` });
        toolUses.set(c.id, at);
        thinkAt.push(at);
      } else if (c.type === "text" && c.text.trim()) {
        blocks.push({ kind: "final", t: Math.max(tOut(t), enter + 0.1), text: c.text.trim(), wps: 34 });
      }
    }
  } else if (event.type === "user") {
    for (const c of event.message?.content ?? []) {
      if (c.type !== "tool_result") continue;
      const parts = Array.isArray(c.content) ? c.content : [{ type: "text", text: String(c.content) }];
      const text = parts.find((p) => p.type === "text")?.text;
      const img = parts.find((p) => p.type === "image");
      const at = Math.max(tOut(t) + 0.22, (toolUses.get(c.tool_use_id) ?? 0) + 0.22);
      blocks.push({ kind: "res", t: at, text: img && !text ? "[screenshot of the tab]" : shorten(stripPage(text ?? ""), 78) });
    }
  }
}
// "thinking" spinner between the Enter key and the first tool, and in the longer gaps after a result
const sorted = [...blocks].sort((a, b) => a.t - b.t);
const firstTool = sorted.find((b) => b.kind === "tool");
if (!firstTool) invalid("no tool block could be built from the transcript");
blocks.push({ kind: "think", t: enter, until: firstTool.t, text: "Thinking" });
for (let i = 0; i < sorted.length - 1; i++) {
  const a = sorted[i], b = sorted[i + 1];
  if (a.kind === "res" && b.t - a.t > 1.1) blocks.push({ kind: "think", t: a.t + 0.15, until: b.t, text: "Thinking" });
}
blocks.sort((a, b) => a.t - b.t);
// a think block must sit between the results and the next tool in the DOM order: sorting by time does that
items.push({ type: "terminal", t0: ag.start + 0.05, t1: ag.start + ag.dur - 0.05, title: "claude -p · Claude Code", blocks, fin: 0.3, fout: 0.2 });
items.push({ type: "live", t0: ag.start + 0.2, t1: ag.start + ag.dur - 0.05, text: "Live browser", x: SPLIT.win.x, y: SPLIT.win.y - 52 });
items.push({ type: "tag", t0: ag.start + 0.2, t1: ag.start + ag.dur - 0.2, text: "Way 2 · From your AI agent", x: 60 });
badges(ag, agentClip, SPLIT.win.x + SPLIT.win.w - 118, SPLIT.win.y - 56);
const at = (name, d = 0) => ag.start + agentClip.toOut(A[name] + d);
const firstUse = blocks.find((b) => b.kind === "tool").t;
const saveUse = [...blocks].reverse().find((b) => b.kind === "tool").t;
seq([
  mk(ag.start + 0.15, firstUse - 0.05, 'Or ask your <b class="p">AI agent</b>. Claude Code, Codex, any MCP client'),
  mk(firstUse, saveUse - 0.05, 'It calls Perso XXL’s tools: <b class="p">read</b>, <b class="p">preview</b>, <b class="p">screenshot</b>'),
  mk(saveUse, ag.start + ag.dur - 0.05, '…then <b class="p">saves</b>. The browser updates live.'),
]);

// trust card
items.push({
  type: "card", kind: "trust", t0: trust.start - 0.2, t1: trust.start + trust.dur + 0.15, title: 'You stay <span class="p">in control</span>', step: 0.5, fin: 0.35, fout: 0.25,
  points: [
    { icon: "undo", title: "Undo in one click", sub: "Switch off or delete any change, any time." },
    { icon: "site", title: "Saved per site", sub: "Comes back on every visit, only where you made it." },
    { icon: "shield", title: "Nothing runs without you", sub: "Only when you ask. AI-written JavaScript is off unless you approve a site." },
    { icon: "code", title: "Open source", sub: "MIT licensed. No analytics. Your API key stays in your browser." },
  ],
});
// call to action
items.push({ type: "card", kind: "cta", t0: cta.start - 0.1, t1: cta.start + cta.dur, big: 'Set up Perso XXL from<br><span class="p">github.com/cochon123/Perso-XXL</span>', url: "https://github.com/cochon123/Perso-XXL", small: "Tell your AI agent. Takes two minutes. Free and open source.", fin: 0.35, fout: 0.01 });
// quick dips between footage scenes (cards cover their own edges)
const dip = (t) => items.push({ type: "card", kind: "dip", t0: t - 0.16, t1: t + 0.16, fin: 0.14, fout: 0.14 });
dip(hook.start + hook.dur);
dip(ag.start);

const LOOP_FADE = 0.8;
const loopStart = ppt("A:type-start", -0.4);
const loopEnd = ppt("A:done", 0.9);
const posterAt = ppt("C:done", 1.2);
const spec = { items, total: TOTAL, markers: { loopStart, loopEnd, posterAt } };
await writeFile(join(BUILD, "spec.json"), JSON.stringify({ ...spec, pieces }, null, 1));
await writeFile(join(OUT, "spec.json"), JSON.stringify({ ...spec, pieces }, null, 1));

const overlayDir = join(BUILD, "overlay");
if (!flag("--reuse-overlay") || !existsSync(join(overlayDir, "f00000.png"))) {
  await renderOverlay(spec, { full: FULL, split: SPLIT }, { fps: FPS, duration: TOTAL, outDir: overlayDir });
}

// ------------------------------------------------------------------ final encode
const outFile = join(OUT, "perso-xxl-demo.mp4");
ff(["-i", f("base.mp4"), "-framerate", String(FPS), "-i", join(overlayDir, "f%05d.png"), "-filter_complex", "[0:v][1:v]overlay=0:0:format=auto,scale=out_range=tv:out_color_matrix=bt709,format=yuv420p[v]", "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv", "-map", "[v]", "-t", TOTAL.toFixed(3), "-r", String(FPS), "-c:v", "libx264", "-preset", "slow", "-crf", "21", "-maxrate", "3.2M", "-bufsize", "6M", "-profile:v", "high", "-movflags", "+faststart", outFile]);
console.log("wrote", outFile);

// ------------------------------------------------------------------ loop (crossfaded seam) and poster, cut from the final video
{
  const L = loopEnd - loopStart, F = LOOP_FADE;
  const common = ["-an", "-r", String(FPS)];
  const fc = `[0:v]scale=1280:720:flags=lanczos,split=3[a][b][c];[a]trim=start=0:end=${F},setpts=PTS-STARTPTS[head];[b]trim=start=${L}:end=${L + F},setpts=PTS-STARTPTS[tail];[c]trim=start=${F}:end=${L},setpts=PTS-STARTPTS[body];[tail][head]xfade=transition=fade:duration=${F}:offset=0[x];[x][body]concat=n=2:v=1:a=0,format=yuv420p[v]`;
  const input = ["-ss", loopStart.toFixed(3), "-t", (L + F).toFixed(3), "-i", outFile];
  ff([...input, "-filter_complex", fc, "-map", "[v]", ...common, "-c:v", "libx264", "-preset", "slow", "-crf", "25", "-movflags", "+faststart", join(OUT, "perso-xxl-loop.mp4")]);
  ff([...input, "-filter_complex", fc, "-map", "[v]", ...common, "-c:v", "libvpx-vp9", "-crf", "36", "-b:v", "0", "-row-mt", "1", join(OUT, "perso-xxl-loop.webm")]);
  ff(["-ss", posterAt.toFixed(3), "-i", outFile, "-frames:v", "1", "-q:v", "2", join(OUT, "perso-xxl-demo-poster.jpg")]);
  console.log(`loop ${loopStart.toFixed(2)}-${loopEnd.toFixed(2)} (${L.toFixed(2)} s), poster at ${posterAt.toFixed(2)} s`);
}
