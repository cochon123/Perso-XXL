#!/usr/bin/env node
// Take 2: a real Claude Code session (`claude -p`, MCP config pointing at the temp-installed helper, exactly like
// tests/e2e/run.mjs) edits the demo page while the browser is recorded. Every stream-json event is logged with its
// arrival time so the terminal replay can be synchronised with the browser.
// Output: $PXXL_VIDEO_WORK/agent/{frames,marks.json,events.json}
import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { sleep } from "./lib/cdp.mjs";
import { createStage } from "./lib/stage.mjs";

export const AGENT_PROMPT = "My Lumeo tab is a mess. Hide the Shorts shelf, every sponsored card and banner, the promo bar, the cookie bar, the newsletter popup and the support chat bubble. Save it.";
const MODEL = "claude-haiku-5-5";

const stage = await createStage();
const { human, session } = stage;
const events = [];
let failed = null;
try {
  await stage.init();
  await stage.resetMods();
  await stage.reload();
  await sleep(600);
  await human.teleport(1100, 560);
  await stage.startRec("agent");
  await sleep(1800);

  const cwd = await mkdtemp(join(tmpdir(), "pxxl-video-agent-"));
  const mcpConfig = JSON.stringify({ mcpServers: { "perso-xxl": { command: process.execPath, args: [session.installedCli, "mcp"], env: session.dirs } } });
  const args = [
    "-p", AGENT_PROMPT,
    "--model", MODEL,
    "--mcp-config", mcpConfig,
    "--strict-mcp-config",
    "--allowedTools", "mcp__perso-xxl__*",
    "--tools", "",
    "--permission-mode", "dontAsk",
    "--output-format", "stream-json",
    "--verbose",
    "--no-session-persistence",
  ];
  stage.mark("agent:start");
  const child = spawn("claude", args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
  createInterface({ input: child.stdout }).on("line", (line) => {
    try {
      events.push({ t: Date.now(), event: JSON.parse(line) });
    } catch {}
  });
  let stderr = "";
  child.stderr.on("data", (d) => (stderr += d));
  const timer = setTimeout(() => child.kill("SIGKILL"), 5 * 60_000);
  const code = await new Promise((r) => child.on("close", r));
  clearTimeout(timer);
  stage.mark("agent:end", { code });
  if (code !== 0) console.error("claude exit", code, stderr.slice(-500));
  await rm(cwd, { recursive: true, force: true });
  await sleep(3500);
  stage.mark("end");
} catch (err) {
  failed = err;
  console.error("CAPTURE FAILED:", err.stack ?? err);
} finally {
  await stage.stopRec().catch((e) => console.error(e));
  await writeFile(join(stage.recDir ?? "/tmp", "events.json"), JSON.stringify({ prompt: AGENT_PROMPT, model: MODEL, events }, null, 1)).catch(() => {});
  const used = events.filter((e) => e.event.type === "assistant").flatMap((e) => e.event.message.content.filter((c) => c.type === "tool_use").map((c) => c.name.replace("mcp__perso-xxl__", "")));
  console.log("tool calls:", used.join(", "));
  const result = events.find((e) => e.event.type === "result");
  console.log("result:", result?.event?.result);
  await stage.close();
}
process.exit(failed ? 1 : 0);
