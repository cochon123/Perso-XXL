#!/usr/bin/env node
// Take 2: a real Claude Code session (`claude -p`, MCP config pointing at the temp-installed helper, exactly like
// tests/e2e/run.mjs) edits the demo page while the browser is recorded. Every stream-json event is logged with its
// arrival time so the terminal replay can be synchronised with the browser.
//
// The run uses the user's existing Claude login (the credentials in the normal config dir) but nothing else of theirs:
// no user/project/local settings (so no hooks, plugins or permission rules: `--setting-sources ""`), only the temp
// perso-xxl MCP server (`--strict-mcp-config`), no skills, no built-in tools, and a temp working directory.
// A preflight with the same flags runs first; auth that comes from settings (apiKeyHelper) or a managed policy fails there.
// The take is valid only if claude exits 0 (no signal, no timeout), a successful result event exists, it made tool calls,
// and the artifacts were written. Output: $PXXL_VIDEO_WORK/agent/{frames,marks.json,events.json}, written only for a valid take.
import { spawn, spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { sleep } from "./lib/cdp.mjs";
import { onCleanup, runCleanup } from "./lib/isolation.mjs";
import { redact, redactDeep } from "./lib/redact.mjs";
import { createStage } from "./lib/stage.mjs";

export const AGENT_PROMPT = "My Lumeo tab is a mess. Hide the Shorts shelf, every sponsored card and banner, the promo bar, the cookie bar, the newsletter popup and the support chat bubble. Save it.";
const MODEL = "claude-haiku-5-5";
/** Flags shared by the preflight and the real run. */
const BASE_FLAGS = ["--model", MODEL, "--setting-sources", "", "--strict-mcp-config", "--tools", "", "--disable-slash-commands", "--permission-mode", "dontAsk"];

/** The tool inputs the replay shows. Every other field is dropped (a modification is reduced to its title and scope). */
const INPUT_FIELDS = ["tabId", "maxChars", "text", "limit", "selector"];
function slimInput(input = {}) {
  const out = {};
  for (const k of INPUT_FIELDS) if (k in input) out[k] = input[k];
  if (input.modification && typeof input.modification === "object") out.modification = { title: input.modification.title, scope: input.modification.scope };
  return out;
}

/** Only what the terminal replay needs; images and anything key-shaped never reach the saved file. */
function slim(event) {
  if (event.type === "assistant") {
    const content = (event.message?.content ?? [])
      .filter((c) => c.type === "tool_use" || (c.type === "text" && c.text?.trim()))
      .map((c) => (c.type === "tool_use" ? { type: "tool_use", id: c.id, name: c.name, input: slimInput(c.input) } : { type: "text", text: c.text }));
    return content.length ? { type: "assistant", message: { content } } : null;
  }
  if (event.type === "user") {
    const content = (event.message?.content ?? [])
      .filter((c) => c.type === "tool_result")
      .map((c) => {
        const parts = Array.isArray(c.content) ? c.content : [{ type: "text", text: String(c.content ?? "") }];
        const out = parts.map((p) => (p.type === "image" ? { type: "image" } : { type: "text", text: String(p.text ?? "").slice(0, 600) }));
        return { type: "tool_result", tool_use_id: c.tool_use_id, is_error: Boolean(c.is_error), content: out };
      });
    return content.length ? { type: "user", message: { content } } : null;
  }
  if (event.type === "result") return { type: "result", subtype: event.subtype, is_error: Boolean(event.is_error), result: event.result };
  return null;
}

// Preflight, before anything is recorded: can `claude -p` answer with these exact flags and no user settings?
{
  const cwd = await mkdtemp(join(tmpdir(), "pxxl-video-preflight-"));
  const r = spawnSync("claude", ["-p", "ok", ...BASE_FLAGS, "--mcp-config", '{"mcpServers":{}}', "--max-turns", "1"], { cwd, encoding: "utf8", timeout: 90_000 });
  await rm(cwd, { recursive: true, force: true });
  if (r.status !== 0 || !String(r.stdout).trim()) {
    console.error(`PREFLIGHT FAILED: \`claude -p\` did not answer with --setting-sources "" (exit ${r.status ?? r.signal}).`);
    console.error("Likely causes: your login comes from settings (an apiKeyHelper or env in settings.json, which this run deliberately does not load) or from a managed policy; or you are not signed in.");
    console.error("Sign in with the normal `claude` login, or set ANTHROPIC_API_KEY in the environment for this run.");
    console.error(redact(String(r.stderr ?? "")).trim().slice(-300));
    process.exit(1);
  }
}

const stage = await createStage();
const { human, session } = stage;
const events = [];
let failed = null;
let exitCode = null;
let exitSignal = null;
let timedOut = false;
try {
  await stage.init();
  await stage.resetMods();
  await stage.reload();
  await sleep(600);
  await human.teleport(1100, 560);
  await stage.startRec("agent");
  await sleep(1800);

  const cwd = await mkdtemp(join(tmpdir(), "pxxl-video-agent-"));
  onCleanup(`agent cwd ${cwd}`, () => rm(cwd, { recursive: true, force: true }));
  const mcpConfig = JSON.stringify({ mcpServers: { "perso-xxl": { command: process.execPath, args: [session.installedCli, "mcp"], env: session.dirs } } });
  const args = ["-p", AGENT_PROMPT, ...BASE_FLAGS, "--mcp-config", mcpConfig, "--allowedTools", "mcp__perso-xxl__*", "--output-format", "stream-json", "--verbose", "--no-session-persistence"];
  stage.mark("agent:start");
  const child = spawn("claude", args, { cwd, stdio: ["ignore", "pipe", "pipe"] }); // env inherited: the login lives in the normal config dir
  onCleanup("claude process", () => child.kill("SIGKILL"));
  createInterface({ input: child.stdout }).on("line", (line) => {
    try {
      const event = slim(JSON.parse(line));
      if (event) events.push({ t: Date.now(), event });
    } catch {}
  });
  let stderr = "";
  child.stderr.on("data", (d) => (stderr += d));
  const timer = setTimeout(() => ((timedOut = true), child.kill("SIGKILL")), 5 * 60_000);
  [exitCode, exitSignal] = await new Promise((r) => child.on("close", (code, signal) => r([code, signal])));
  clearTimeout(timer);
  stage.mark("agent:end", { code: exitCode, signal: exitSignal });
  if (exitCode !== 0) console.error("claude ended with", exitCode ?? exitSignal, timedOut ? "(timed out)" : "", redact(stderr).slice(-400)); // redact first, then truncate
  await rm(cwd, { recursive: true, force: true });
  await sleep(3500);
  stage.mark("end");
} catch (err) {
  failed = err;
  console.error("CAPTURE FAILED:", redact(String(err.message ?? err)));
} finally {
  const used = events.filter((e) => e.event.type === "assistant").flatMap((e) => e.event.message.content.filter((c) => c.type === "tool_use").map((c) => c.name.replace("mcp__perso-xxl__", "")));
  const result = events.find((e) => e.event.type === "result")?.event;
  if (!failed && timedOut) failed = new Error("claude timed out");
  if (!failed && (exitCode !== 0 || exitSignal)) failed = new Error(`claude exited with ${exitCode ?? exitSignal}`);
  if (!failed && !result) failed = new Error("no result event: invalid take");
  if (!failed && (result.is_error || (result.subtype && result.subtype !== "success"))) failed = new Error(`claude result was not a success (${result.subtype ?? "error"}): invalid take`);
  if (!failed && !used.length) failed = new Error("the agent made no tool calls: invalid take");
  console.log("tool calls:", used.join(", "));
  console.log("result:", redact(String(result?.result ?? "")));
  try {
    await stage.stopRec();
    if (failed) await stage.discardRec();
    else await stage.commitRec({ "events.json": JSON.stringify(redactDeep({ prompt: AGENT_PROMPT, model: MODEL, valid: true, events }), null, 1) });
  } catch (err) {
    failed = failed ?? err;
    console.error("SAVING THE TAKE FAILED:", redact(String(err.message ?? err)));
    await stage.discardRec().catch(() => {});
  }
  try {
    await stage.close();
  } catch (err) {
    failed = failed ?? err;
    console.error("CLEANUP FAILED:", err.message);
  }
}
if (failed) console.error("FAILED:", redact(String(failed.message ?? failed)));
await runCleanup();
process.exit(failed ? 1 : 0);
