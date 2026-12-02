// Runs the user's own `claude` / `codex` CLI for the in-page chat (agent_run).
// We only ever spawn the official binaries: their login state is theirs to manage,
// we never read or copy it. The CLI gets Perso XXL as its only tool provider.

import { spawn, spawnSync } from "node:child_process";
import { accessSync, constants, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { AGENT_INSTRUCTIONS } from "../shared/instructions.js";
import { LOCAL_AGENTS, MSG } from "../shared/protocol.js";

const RUN_TIMEOUT_MS = 5 * 60_000;
const KILL_GRACE_MS = 3_000;
const RESCAN_DELAYS_MS = [0, 1_000, 2_500, 5_000, 10_000];
const STDERR_TAIL_CHARS = 2_000;
const SERVER_NAME = "perso-xxl";
const CLI_PATH = fileURLToPath(new URL("./cli.js", import.meta.url));

export function findOnPath(name, env = process.env) {
  const exts = process.platform === "win32" ? (env.PATHEXT ?? ".EXE;.CMD").split(";") : [""];
  for (const dir of (env.PATH ?? "").split(delimiter)) {
    for (const ext of exts) {
      const candidate = join(dir, name + ext);
      try {
        accessSync(candidate, constants.X_OK);
        return candidate;
      } catch {}
    }
  }
  return null;
}

export function detectAgents() {
  return LOCAL_AGENTS.filter((name) => findOnPath(name));
}

export function agentVersion(name) {
  const bin = findOnPath(name);
  if (!bin) return null;
  const out = spawnSync(bin, ["--version"], { encoding: "utf8", timeout: 10_000 });
  return out.status === 0 ? out.stdout.trim().split("\n")[0] : "unknown version";
}

function buildPrompt(message, tabId) {
  const tab = Number.isInteger(tabId) ? `\n\nThe user is on browser tab ${tabId}; pass tabId to page tools.` : "";
  return `${message}${tab}\n\n${AGENT_INSTRUCTIONS}`;
}

// The agent's only MCP server: a child `perso-xxl mcp` bridge.
const MCP_COMMAND = process.execPath;
const MCP_ARGS = [CLI_PATH, "mcp"];

// Claude Code: no built-in tools (`--tools ""`), only this MCP server, and its tools
// are pre-approved so `-p` never blocks on a permission prompt.
function claudeInvocation() {
  const config = { mcpServers: { [SERVER_NAME]: { command: MCP_COMMAND, args: MCP_ARGS } } };
  return {
    args: [
      "-p",
      "--output-format", "stream-json",
      "--verbose",
      "--no-session-persistence",
      "--disable-slash-commands",
      "--tools", "",
      "--mcp-config", JSON.stringify(config),
      "--strict-mcp-config",
      "--allowedTools", `mcp__${SERVER_NAME}__*`,
      "--permission-mode", "dontAsk",
    ],
    parse: parseClaudeLine,
  };
}

// Codex: ignore the user's config.toml (so none of their other MCP servers load; auth
// still comes from CODEX_HOME), read-only sandbox, Perso XXL as the only MCP server.
function codexInvocation(cwd) {
  const server = `mcp_servers.${SERVER_NAME}`;
  return {
    args: [
      "exec",
      "--json",
      "--skip-git-repo-check",
      "--ephemeral",
      "--ignore-user-config",
      "--sandbox", "read-only",
      "--cd", cwd,
      "-c", `${server}.command=${JSON.stringify(MCP_COMMAND)}`,
      "-c", `${server}.args=${JSON.stringify(MCP_ARGS)}`,
      "-c", `${server}.default_tools_approval_mode="approve"`,
      "-",
    ],
    parse: parseCodexLine,
  };
}

function parseClaudeLine(line, state) {
  const events = [];
  if (line.type === "assistant") {
    for (const block of line.message?.content ?? []) {
      if (block.type === "text" && block.text) {
        state.lastText = block.text;
        events.push({ kind: "text", text: block.text });
      } else if (block.type === "tool_use") {
        events.push({ kind: "tool", name: block.name.replace(`mcp__${SERVER_NAME}__`, "") });
      }
    }
  } else if (line.type === "result") {
    state.final = line.is_error
      ? { kind: "error", message: line.result || line.subtype || "Claude Code failed" }
      : { kind: "done", text: line.result ?? state.lastText ?? "" };
  }
  return events;
}

function parseCodexLine(line, state) {
  const item = line.item;
  if (line.type === "item.completed" && item?.type === "agent_message" && item.text) {
    state.lastText = item.text;
    return [{ kind: "text", text: item.text }];
  }
  if (line.type === "item.started" && item?.type === "mcp_tool_call") {
    return [{ kind: "tool", name: item.tool }];
  }
  if (line.type === "turn.completed") state.final = { kind: "done", text: state.lastText ?? "" };
  if (line.type === "turn.failed") state.final = { kind: "error", message: line.error?.message ?? "Codex failed" };
  return [];
}

const INVOCATIONS = { claude: claudeInvocation, codex: codexInvocation };

/** Handles agent_run / agent_cancel coming from extensions connected to `hub`. */
export function attachLocalAgents(hub) {
  const runs = new Map(); // run id -> { child, ext, cancelled }

  const emit = (ext, id, event) => hub.sendTo(ext, { type: MSG.AGENT_EVENT, id, event });

  function start(msg, ext) {
    const { id, agent, prompt, tabId } = msg;
    const fail = (message) => emit(ext, id, { kind: "error", message });

    if (typeof id !== "string" || !id) return;
    if (runs.has(id)) return fail("A run with this id is already in progress.");
    if (!LOCAL_AGENTS.includes(agent)) return fail(`Unknown agent "${agent}".`);
    if (typeof prompt !== "string" || !prompt.trim()) return fail("Empty prompt.");
    const bin = findOnPath(agent);
    if (!bin) return fail(`"${agent}" was not found on PATH. Install it and sign in, then try again.`);

    const cwd = mkdtempSync(join(tmpdir(), "perso-xxl-agent-"));
    const { args, parse } = INVOCATIONS[agent](cwd);
    const child = spawn(bin, args, { cwd, detached: process.platform !== "win32", stdio: ["pipe", "pipe", "pipe"] });
    const run = { child, ext, cancelled: false };
    runs.set(id, run);

    const state = {};
    let stderrTail = "";
    let finished = false;
    const finish = (event) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      run.rescans.forEach(clearTimeout);
      runs.delete(id);
      rmSync(cwd, { recursive: true, force: true });
      emit(ext, id, event);
    };

    const timer = setTimeout(() => {
      killTree(child);
      finish({ kind: "error", message: `${agent} did not finish within ${RUN_TIMEOUT_MS / 60_000} minutes.` });
    }, RUN_TIMEOUT_MS);

    child.stdin.on("error", () => {});
    child.stdin.end(buildPrompt(prompt, tabId));
    child.stderr.on("data", (chunk) => {
      stderrTail = (stderrTail + chunk).slice(-STDERR_TAIL_CHARS);
    });
    createInterface({ input: child.stdout }).on("line", (raw) => {
      let line;
      try {
        line = JSON.parse(raw);
      } catch {
        return;
      }
      for (const event of parse(line, state)) emit(ext, id, event);
    });
    child.on("error", (err) => finish({ kind: "error", message: `Could not start ${agent}: ${err.message}` }));
    child.on("close", (code) => {
      if (run.cancelled) return finish({ kind: "error", message: "Cancelled." });
      if (state.final) return finish(state.final);
      const detail = stderrTail.trim() || `exit code ${code}`;
      finish({ kind: "error", message: `${agent} stopped without an answer: ${detail}` });
    });

    // The child bridge binds the next free port once the agent has launched it, which
    // takes a moment: nudge the extension to rescan a few times until it is up.
    run.rescans = RESCAN_DELAYS_MS.map((ms) => setTimeout(() => hub.broadcastRescan(), ms));
  }

  function cancel(id) {
    const run = runs.get(id);
    if (!run) return;
    run.cancelled = true;
    killTree(run.child);
  }

  function cancelAll(ext) {
    for (const [id, run] of runs) if (!ext || run.ext === ext) cancel(id);
  }

  hub.on(MSG.AGENT_RUN, start);
  hub.on(MSG.AGENT_CANCEL, (msg) => cancel(msg.id));
  hub.on("disconnect", cancelAll);

  return { cancelAll: () => cancelAll() };
}

function killTree(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/pid", String(child.pid), "/t", "/f"]);
    return;
  }
  const signal = (sig) => {
    try {
      process.kill(-child.pid, sig);
    } catch {}
  };
  signal("SIGTERM");
  setTimeout(() => signal("SIGKILL"), KILL_GRACE_MS).unref();
}
