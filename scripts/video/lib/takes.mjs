// Validates recorded takes before compose.mjs launches Chromium or FFmpeg.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { WORK } from "./stage.mjs";

const REQUIRED_MARKS = {
  problem: ["rec:start", "visit:cookie", "visit:popup", "visit:banner", "visit:shorts", "scroll", "end"],
  panel: ["rec:start", "open:keys", "open:panel", "A:type-start", "A:typed", "A:send", "A:done", "B:start", "B:type-start", "B:picked", "B:send", "B:done", "C:start", "C:send", "C:done", "D:start", "D:off", "D:on", "E:start", "E:reloaded", "end"],
  agent: ["rec:start", "agent:start", "agent:end", "end"],
};

const readJson = (file) => JSON.parse(readFileSync(file, "utf8"));

/** Returns a reason string if the take is unusable, else null. */
export function takeProblem(name, work = WORK) {
  const dir = join(work, name);
  if (!existsSync(dir)) return `no recording at ${dir}`;
  let index;
  try {
    index = readJson(join(dir, "frames", "index.json"));
  } catch {
    return "frames/index.json is missing or unreadable";
  }
  if (!Array.isArray(index.frames) || !index.frames.length) return "the frame index is empty";
  if (!index.frames.every((f) => existsSync(join(dir, "frames", f.file)))) return "some frames listed in the index are missing";
  let marks;
  try {
    marks = readJson(join(dir, "marks.json"));
  } catch {
    return "marks.json is missing or unreadable";
  }
  const have = new Set(marks.map((m) => m.name));
  const missing = REQUIRED_MARKS[name].filter((m) => !have.has(m));
  if (missing.length) return `missing marks: ${missing.join(", ")} (the take did not finish)`;
  if (name === "panel") {
    if (!existsSync(join(dir, "transcripts.json"))) return "transcripts.json is missing";
    if (readJson(join(dir, "transcripts.json")).failed === true) return "the take is flagged as failed";
  }
  if (name === "agent") {
    if (!existsSync(join(dir, "events.json"))) return "events.json is missing";
    const ev = readJson(join(dir, "events.json"));
    if (ev.valid === false) return "the run was marked invalid (claude failed or made no tool calls)";
    if (!ev.events?.some((e) => e.event?.type === "assistant" && e.event.message.content.some((c) => c.type === "tool_use"))) return "the transcript has no tool calls";
  }
  return null;
}

/** Exits 1 with `INVALID TAKE (<name>: reason)` on the first bad take. */
export function validateTakes(names = Object.keys(REQUIRED_MARKS), work = WORK) {
  for (const name of names) {
    const problem = takeProblem(name, work);
    if (problem) {
      console.error(`INVALID TAKE (${name}: ${problem}). Record it again with scripts/video/capture-${name}.mjs.`);
      process.exit(1);
    }
  }
}
