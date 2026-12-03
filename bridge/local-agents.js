// Runs the user's own `claude` / `codex` CLI for the in-page chat (agent_run).
// We only ever spawn the official binaries: their login state is theirs to manage,
// we never read or copy it. The CLI gets Perso XXL as its only tool provider.

import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { delimiter, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { IMAGE_TYPES, sanitizeImages } from "../shared/images.js";
import { AGENT_INSTRUCTIONS } from "../shared/instructions.js";
import { LOCAL_AGENTS, MSG } from "../shared/protocol.js";
import { readConfig } from "./config.js";
import { resolveAgent, runCommand } from "./executables.js";
import { configDir, runDir } from "./paths.js";

const RUN_TIMEOUT_MS = 5 * 60_000;
const KILL_GRACE_MS = 3_000;
const STDERR_TAIL_CHARS = 2_000;
const SERVER_NAME = "perso-xxl";
const CLI_PATH = fileURLToPath(new URL("./cli.js", import.meta.url));

// The browser starts the helper with a minimal PATH: also look where `setup` found the CLIs.
const resolveCommand = (name) => resolveAgent(name, readConfig().agents);

export const detectAgents = () => LOCAL_AGENTS.filter((name) => resolveCommand(name));

export function agentVersion(name) {
  const resolved = resolveCommand(name);
  if (!resolved) return null;
  const out = runCommand(resolved, ["--version"], { timeout: 10_000 });
  return out.status === 0 ? out.stdout.trim().split("\n")[0] : "unknown version";
}

// What a CLI run keeps from our environment: enough to find itself, log in (config dirs, API keys,
// cloud credentials), reach the network and show text. Everything else is dropped.
const COMMON_ENV = [
  /^(PATH|Path|PATHEXT|HOME|USER|USERNAME|LOGNAME|SHELL|LANG|LANGUAGE|TERM|TMPDIR|TEMP|TMP|TZ)$/,
  /^LC_/,
  /^XDG_/,
  /^(APPDATA|LOCALAPPDATA|USERPROFILE|HOMEDRIVE|HOMEPATH|SystemRoot|SYSTEMROOT|ComSpec|COMSPEC|WINDIR|ProgramData|ProgramFiles)$/,
  /^(HTTPS?_PROXY|ALL_PROXY|NO_PROXY)$/i,
  /^(SSL_CERT_FILE|SSL_CERT_DIR|NODE_EXTRA_CA_CERTS|REQUESTS_CA_BUNDLE)$/,
];
const AGENT_ENV = {
  claude: [/^ANTHROPIC_/, /^CLAUDE_CONFIG_/, /^CLAUDE_CODE_(OAUTH|USE_)/, /^AWS_/, /^GOOGLE_/, /^VERTEX_/, /^CLOUD_ML_/],
  codex: [/^CODEX_(HOME|SQLITE_HOME)$/, /^OPENAI_/, /^AZURE_/],
};

export function agentEnv(agent, env = process.env) {
  const allowed = [...COMMON_ENV, ...AGENT_ENV[agent]];
  return Object.fromEntries(Object.entries(env).filter(([key]) => allowed.some((pattern) => pattern.test(key))));
}

export function buildPrompt(message, tabId) {
  const tab = Number.isInteger(tabId) ? `\n\nThe user is on browser tab ${tabId}; pass tabId to page tools.` : "";
  return `${message}${tab}\n\n${AGENT_INSTRUCTIONS}`;
}

/**
 * The agent's only MCP server: a child `perso-xxl mcp` that talks to the browser the run came
 * from (`--browser`) and only to the tab the chat is on (`--lock-tab`).
 */
function mcpServerFor({ installId, instanceId, tabId }) {
  return {
    command: process.execPath,
    args: [CLI_PATH, "mcp", "--browser", installId, "--instance", instanceId, ...(Number.isInteger(tabId) ? ["--lock-tab", String(tabId)] : [])],
    // Agents pass only a few variables on to MCP servers: say where the token and the host sockets are.
    env: { PERSO_XXL_CONFIG_DIR: configDir(), PERSO_XXL_RUN_DIR: runDir() },
  };
}

/** Images attached by the user go into the run's temp dir (for the CLIs that read files). Returns the file paths. */
export function writeImages(dir, images) {
  return images.map((image, index) => {
    const file = join(dir, `attachment-${index + 1}.${IMAGE_TYPES[image.mimeType]}`);
    writeFileSync(file, Buffer.from(image.data, "base64"), { mode: 0o600 });
    return file;
  });
}

// An invocation is `{args, parse, input(promptText)}`: the CLI's arguments, how to read its output lines and what
// to write to its stdin.

// Claude Code: no built-in tools (`--tools ""`), no hooks (the user's would otherwise run commands),
// only this MCP server, and its tools are pre-approved so `-p` never blocks on a permission prompt.
// `-p` takes images only as content blocks of a stream-json user message (`--input-format stream-json`); there
// is no flag that attaches a file.
function claudeInvocation(mcp, { images = [] } = {}) {
  const streamInput = images.length > 0;
  return {
    args: [
      "-p",
      ...(streamInput ? ["--input-format", "stream-json"] : []),
      "--output-format", "stream-json",
      "--verbose",
      "--no-session-persistence",
      "--disable-slash-commands",
      "--tools", "",
      "--settings", JSON.stringify({ disableAllHooks: true }),
      "--mcp-config", JSON.stringify({ mcpServers: { [SERVER_NAME]: mcp } }),
      "--strict-mcp-config",
      "--allowedTools", `mcp__${SERVER_NAME}__*`,
      "--permission-mode", "dontAsk",
    ],
    parse: parseClaudeLine,
    input: (text) =>
      streamInput
        ? `${JSON.stringify({
            type: "user",
            message: {
              role: "user",
              content: [
                { type: "text", text },
                ...images.map((image) => ({ type: "image", source: { type: "base64", media_type: image.mimeType, data: image.data } })),
              ],
            },
          })}\n`
        : text,
  };
}

// Codex has no "no tools" switch, so each tool family that could touch the computer or the network is
// disabled by name (checked against codex-cli 0.172: `exec_command`, `write_stdin`, web search,
// connectors/apps and the rest are gone). Code mode stays on because Codex calls MCP tools through it;
// its JavaScript runtime has no filesystem or process access. `--ignore-user-config` drops the user's other
// MCP servers and hooks (auth still comes from CODEX_HOME); the read-only sandbox stays as a second layer.
const CODEX_DISABLED_FEATURES = [
  "shell_tool", "unified_exec", "apps", "plugins", "multi_agent", "goals", "image_generation",
  "view_image", "sleep_tool", "skill_search", "tool_suggest", "browser_use", "browser_use_external",
  "computer_use", "remote_plugin", "hooks",
];

// Images are files in the run's temp dir, passed with `--image <file>`. The option takes several values, so each
// one is followed by another option, never by the `-` that stands for the prompt on stdin.
function codexInvocation(mcp, { cwd, imageFiles = [] }) {
  const server = `mcp_servers.${SERVER_NAME}`;
  const env = Object.entries(mcp.env).map(([key, value]) => `${key}=${JSON.stringify(value)}`).join(", ");
  return {
    args: [
      "exec",
      "--json",
      "--skip-git-repo-check",
      "--ephemeral",
      ...imageFiles.flatMap((file) => ["--image", file]),
      "--ignore-user-config",
      "--sandbox", "read-only",
      "--cd", cwd,
      ...CODEX_DISABLED_FEATURES.flatMap((feature) => ["--disable", feature]),
      "-c", 'web_search="disabled"',
      "-c", `${server}.command=${JSON.stringify(mcp.command)}`,
      "-c", `${server}.args=${JSON.stringify(mcp.args)}`,
      "-c", `${server}.env={${env}}`,
      "-c", `${server}.default_tools_approval_mode="approve"`,
      "-",
    ],
    parse: parseCodexLine,
    input: (text) => text,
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

export const INVOCATIONS = { claude: claudeInvocation, codex: codexInvocation };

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
    const { images, error: imageError } = sanitizeImages(msg.images);
    if (imageError) return fail(imageError);
    const resolved = resolveCommand(agent);
    if (!resolved) return fail(`"${agent}" was not found on this computer. Install it and sign in, then try again (or run "npx -y github:cochon123/Perso-XXL setup" again).`);

    const cwd = mkdtempSync(join(tmpdir(), "perso-xxl-agent-"));
    let invocation;
    try {
      const imageFiles = agent === "codex" ? writeImages(cwd, images) : [];
      invocation = INVOCATIONS[agent](mcpServerFor({ ...ext, tabId }), { cwd, images, imageFiles });
    } catch (error) {
      rmSync(cwd, { recursive: true, force: true });
      return fail(`Could not prepare ${agent}: ${error.message}`);
    }
    const { args, parse, input } = invocation;
    const env = agentEnv(agent);
    // The browser's PATH is minimal: let a CLI find node and its siblings.
    const pathKey = Object.keys(env).find((key) => key.toLowerCase() === "path") ?? "PATH";
    env[pathKey] = [dirname(resolved.command), dirname(process.execPath), env[pathKey]].filter(Boolean).join(delimiter);
    const child = spawn(resolved.command, [...resolved.args, ...args], {
      cwd,
      env,
      detached: process.platform !== "win32",
      stdio: ["pipe", "pipe", "pipe"],
    });
    const run = { child, ext, cancelled: false };
    runs.set(id, run);

    const state = {};
    let stderrTail = "";
    let finished = false;
    const finish = (event) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      runs.delete(id);
      rmSync(cwd, { recursive: true, force: true });
      emit(ext, id, event);
    };

    const timer = setTimeout(() => {
      killTree(child);
      finish({ kind: "error", message: `${agent} did not finish within ${RUN_TIMEOUT_MS / 60_000} minutes.` });
    }, RUN_TIMEOUT_MS);

    child.stdin.on("error", () => {});
    child.stdin.end(input(buildPrompt(prompt, tabId)));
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
