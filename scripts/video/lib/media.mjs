// ffmpeg helpers: take loading, source->output time maps, zoom expressions, piece rendering.
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { renderClip } from "./clip.mjs";
import { WORK } from "./stage.mjs";

export const FPS = 30;
/** The recorded page has a 16px gutter right of the chat panel (1152px viewport); zoomed crops stop at the panel edge. */
const GUTTER = (1152 - 16) / 1152;
export const W = 1920;
export const H = 1080;
/** Where the recorded browser sits on the 1920x1080 canvas. */
export const FULL = { win: { x: 192, y: 110, w: 1536, h: 900 }, content: { x: 192, y: 146, w: 1536, h: 864 } };
export const SPLIT = { win: { x: 850, y: 263, w: 1010, h: 604 }, content: { x: 850, y: 299, w: 1010, h: 568 } };

export function ff(args, { quiet = true } = {}) {
  execFileSync("ffmpeg", ["-y", "-v", quiet ? "error" : "info", ...args], { stdio: "inherit" });
}

export function loadTake(name) {
  const dir = join(WORK, name);
  const idx = JSON.parse(readFileSync(join(dir, "frames", "index.json"), "utf8"));
  const marks = JSON.parse(readFileSync(join(dir, "marks.json"), "utf8"));
  const m = {};
  for (const mk of marks) m[mk.name] = (mk.t - idx.startedAt) / 1000;
  return { name, dir, idx, marks: m, duration: (idx.stoppedAt - idx.startedAt) / 1000 };
}

/** Renders segments of a take to a clip and returns the map from source time to output time. */
export function makeClip(take, segments, out, opts) {
  renderClip(take.dir, out, segments, opts);
  let o = 0;
  const map = segments.map((s) => {
    const speed = s.speed ?? 1;
    const seg = { src0: s.from, src1: s.to, o0: o, o1: o + (s.to - s.from) / speed, speed };
    o = seg.o1;
    return seg;
  });
  return { file: out, map, duration: o, toOut(src) { return srcToOut(map, src); } };
}

export function srcToOut(map, src) {
  for (const s of map) if (src >= s.src0 && src <= s.src1) return s.o0 + (src - s.src0) / s.speed;
  if (src < map[0].src0) return map[0].o0;
  return map.at(-1).o1;
}

/** Piecewise smoothstep interpolation of keyframes [{t, v}] as an ffmpeg expression in `t`. */
export function interpExpr(keys, tvar = "t") {
  let expr = String(keys.at(-1).v);
  for (let i = keys.length - 2; i >= 0; i--) {
    const a = keys[i], b = keys[i + 1];
    const x = `clip((${tvar}-${a.t.toFixed(3)})/${Math.max(0.001, b.t - a.t).toFixed(3)},0,1)`;
    const seg = `(${a.v}+(${b.v}-${a.v})*${x}*${x}*(3-2*${x}))`;
    expr = `if(lt(${tvar},${b.t.toFixed(3)}),${seg},${expr})`;
  }
  return expr;
}

/**
 * Places a 1600x900 clip into a backdrop: scaled to `box` with an optional zoom path
 * zoom = [{t, z, cx, cy}] (output seconds, zoom factor, focus point 0..1).
 */
export function composeScene({ bg, clip, box, dur, zoom, out }) {
  const { w, h, x, y } = box;
  let chain;
  if (zoom && zoom.length) {
    // zoompan on a 2x supersampled input (less jitter); `on` is the output frame number
    const tv = `(on/${FPS})`;
    const ks = zoom.map((k) => ({ t: k.t, z: k.z, cx: k.cx ?? 0.5, cy: k.cy ?? 0.5 }));
    const Z = interpExpr(ks.map((k) => ({ t: k.t, v: k.z })), tv);
    const CX = interpExpr(ks.map((k) => ({ t: k.t, v: k.cx })), tv);
    const CY = interpExpr(ks.map((k) => ({ t: k.t, v: k.cy })), tv);
    chain = `[1:v]scale=${w * 2}:${h * 2}:flags=bicubic,zoompan=z='${Z}':x='clip((${CX})*iw-iw/zoom/2,0,max(0,iw*${GUTTER}-iw/zoom))':y='clip((${CY})*ih-ih/zoom/2,0,ih-ih/zoom)':d=1:s=${w}x${h}:fps=${FPS}[c]`;
  } else {
    chain = `[1:v]scale=${w}:${h}:flags=lanczos[c]`;
  }
  const script = `${chain};[0:v][c]overlay=${x}:${y}:shortest=1,format=yuv420p[v]`;
  const file = `${out}.filter`;
  writeFileSync(file, script);
  ff(["-loop", "1", "-framerate", String(FPS), "-i", bg, "-i", clip, "-filter_complex_script", file, "-map", "[v]", "-t", dur.toFixed(3), "-r", String(FPS), "-c:v", "libx264", "-preset", "medium", "-crf", "14", "-pix_fmt", "yuv420p", out]);
  return out;
}

export function stillVideo(png, dur, out) {
  ff(["-loop", "1", "-framerate", String(FPS), "-i", png, "-t", dur.toFixed(3), "-r", String(FPS), "-vf", "format=yuv420p", "-c:v", "libx264", "-preset", "medium", "-crf", "14", out]);
  return out;
}
