// Turns a screencast recording (frames + wall-clock times) into a constant-frame-rate clip.
// `segments` is a list of {from, to, speed} in seconds since recording start; the clip is their concatenation
// (speed > 1 compresses a long wait; the editor marks those with a "4x" badge).
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export function renderClip(dir, out, segments, { fps = 30, width = 1600, height = 900, crf = 14 } = {}) {
  const idx = JSON.parse(readFileSync(join(dir, "frames", "index.json"), "utf8"));
  const t0 = idx.startedAt;
  const frames = idx.frames.map((f) => ({ file: join(dir, "frames", f.file), t: f.t - t0 }));
  const end = idx.stoppedAt - t0;
  const lines = [];
  let last = null;
  let total = 0;
  for (const seg of segments) {
    const a = seg.from * 1000;
    const b = Math.min(seg.to * 1000, end);
    const speed = seg.speed ?? 1;
    for (let i = 0; i < frames.length; i++) {
      const s = Math.max(frames[i].t, a);
      const e = Math.min(i + 1 < frames.length ? frames[i + 1].t : end, b);
      if (e <= s) continue;
      lines.push(`file '${frames[i].file}'`, `duration ${((e - s) / 1000 / speed).toFixed(4)}`);
      total += (e - s) / 1000 / speed;
      last = frames[i].file;
    }
    // A segment that starts before the first frame still shows the first frame (nothing else to show).
    if (!lines.length && frames.length) lines.push(`file '${frames[0].file}'`, `duration ${((b - a) / 1000 / speed).toFixed(4)}`);
  }
  if (last) lines.push(`file '${last}'`); // concat demuxer needs the last file repeated
  const list = `${out}.txt`;
  writeFileSync(list, lines.join("\n"));
  execFileSync(
    "ffmpeg",
    ["-y", "-v", "error", "-f", "concat", "-safe", "0", "-i", list, "-vf", `fps=${fps},scale=${width}:${height}:flags=lanczos,format=yuv420p`, "-c:v", "libx264", "-preset", "medium", "-crf", String(crf), "-r", String(fps), "-t", total.toFixed(3), "-movflags", "+faststart", out],
    { stdio: "inherit" },
  );
  return out;
}
