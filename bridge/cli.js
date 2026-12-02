#!/usr/bin/env node
// Perso XXL local bridge. See `perso-xxl help`.

import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { connect } from "node:net";
import { HOST } from "../shared/protocol.js";
import { BRIDGE_VERSION, Hub, extensionWaitFromEnv, portsFromEnv } from "./hub.js";
import { agentVersion, attachLocalAgents, findOnPath } from "./local-agents.js";
import { serveMcp } from "./mcp.js";

const PACKAGE_SPEC = "github:cochon123/Perso-XXL";
const SERVER_NAME = "perso-xxl";
const DOCTOR_WAIT_MS = 35_000;
// A first `npx` fetch from GitHub can take a while; Codex's default MCP startup timeout is 10 s.
const CODEX_STARTUP_TIMEOUT_SEC = 120;

const USAGE = `Perso XXL bridge ${BRIDGE_VERSION}

Usage: npx -y ${PACKAGE_SPEC} <command>

Commands:
  mcp      MCP server over stdio (what Claude Code, Codex, Cursor, ... launch)
  serve    Bridge for the in-browser chat with your local Claude Code / Codex CLI
  setup    Register Perso XXL as an MCP server in Claude Code and Codex (--yes to skip the prompt)
  doctor   Check Node, agent CLIs, ports and whether the browser extension connects
  help     Show this help
`;

const commands = { mcp, serve, setup, doctor, help };

async function main() {
  const [command = "help", ...args] = process.argv.slice(2);
  if (command === "--version" || command === "-v") return console.log(BRIDGE_VERSION);
  const run = commands[command === "--help" || command === "-h" ? "help" : command];
  if (!run) {
    console.error(`Unknown command "${command}".\n\n${USAGE}`);
    process.exitCode = 2;
    return;
  }
  await run(args);
}

function help() {
  console.log(USAGE);
}

function newHub(role, log) {
  return new Hub({ role, ports: portsFromEnv(), extensionWaitMs: extensionWaitFromEnv(), log });
}

/** Closes `hub` (and anything extra) on SIGINT/SIGTERM, then exits. */
function exitOnSignals(hub, extra = () => {}) {
  const shutdown = async () => {
    extra();
    await hub.close();
    process.exit(0);
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
  return shutdown;
}

// ---------------------------------------------------------------- mcp / serve

async function mcp() {
  const log = (line) => console.error(`[perso-xxl] ${line}`);
  const hub = newHub("mcp", log);
  // An agent-launched bridge can also serve the in-browser chat, so the user needn't run `serve` too.
  const agents = attachLocalAgents(hub);
  const shutdown = exitOnSignals(hub, agents.cancelAll);
  let startError = null;
  try {
    log(`listening on ws://${HOST}:${await hub.start()}`);
  } catch (err) {
    startError = err;
    log(`could not start the browser hub: ${err.message}`);
  }
  await serveMcp({
    callTool: (name, args) => {
      if (startError) throw new Error(`Perso XXL bridge could not start: ${startError.message}`);
      return hub.call(name, args);
    },
  });
  await shutdown();
}

async function serve() {
  const log = (line) => console.log(`[perso-xxl] ${line}`);
  const hub = newHub("serve", log);
  const agents = attachLocalAgents(hub);
  exitOnSignals(hub, agents.cancelAll);
  try {
    const port = await hub.start();
    log(`ready on ws://${HOST}:${port}. Leave this running and use the chat in your browser (Ctrl+C to stop).`);
  } catch (err) {
    console.error(`Could not start: ${err.message}`);
    process.exit(1);
  }
}

// ---------------------------------------------------------------------- setup

function run(command, args, options = {}) {
  return spawnSync(command, args, { encoding: "utf8", ...options });
}

function codexConfigPath() {
  return join(process.env.CODEX_HOME || join(homedir(), ".codex"), "config.toml");
}

// `codex mcp add` has no timeout option, so add `startup_timeout_sec` to the table it wrote.
function raiseCodexStartupTimeout() {
  const file = codexConfigPath();
  const header = `[mcp_servers.${SERVER_NAME}]`;
  try {
    const text = readFileSync(file, "utf8");
    if (!text.includes(header)) return false;
    writeFileSync(file, text.replace(header, `${header}\nstartup_timeout_sec = ${CODEX_STARTUP_TIMEOUT_SEC}`));
    return true;
  } catch {
    return false;
  }
}

const SETUP_TARGETS = [
  {
    name: "claude",
    label: "Claude Code",
    add: ["mcp", "add", "--scope", "user", SERVER_NAME, "--", "npx", "-y", PACKAGE_SPEC, "mcp"],
  },
  {
    name: "codex",
    label: "Codex",
    add: ["mcp", "add", SERVER_NAME, "--", "npx", "-y", PACKAGE_SPEC, "mcp"],
    after: raiseCodexStartupTimeout,
    note: `(then sets startup_timeout_sec = ${CODEX_STARTUP_TIMEOUT_SEC} in ${codexConfigPath()} for the first npx download)`,
  },
];

async function setup(args) {
  const yes = args.includes("--yes") || args.includes("-y");
  const rl = yes ? null : createInterface({ input: process.stdin, output: process.stdout });

  let found = 0;
  for (const target of SETUP_TARGETS) {
    const bin = findOnPath(target.name);
    if (!bin) {
      console.log(`- ${target.label}: not found on PATH, skipping.`);
      continue;
    }
    found++;
    if (run(bin, ["mcp", "get", SERVER_NAME]).status === 0) {
      console.log(`- ${target.label}: Perso XXL is already registered, skipping.`);
      continue;
    }
    console.log(`- ${target.label}: will run\n    ${[target.name, ...target.add].join(" ")}${target.note ? `\n    ${target.note}` : ""}`);
    if (rl && !/^y(es)?$/i.test((await rl.question("  Proceed? [y/N] ")).trim())) {
      console.log("  Skipped.");
      continue;
    }
    const result = run(bin, target.add, { stdio: "inherit" });
    if (result.status !== 0) {
      console.log(`  Failed (exit ${result.status}).`);
      process.exitCode = 1;
      continue;
    }
    target.after?.();
    console.log("  Done. Restart the agent to pick it up.");
  }
  rl?.close();

  if (!found) console.log("\nNo supported agent CLI found.");
  console.log(`\nOther MCP clients (Cursor, ...): add this to their MCP server config:\n
${JSON.stringify({ mcpServers: { [SERVER_NAME]: { command: "npx", args: ["-y", PACKAGE_SPEC, "mcp"] } } }, null, 2)}`);
}

// --------------------------------------------------------------------- doctor

function portIsBusy(port) {
  return new Promise((resolve) => {
    const socket = connect({ port, host: HOST });
    socket.setTimeout(500);
    socket.once("connect", () => (socket.destroy(), resolve(true)));
    socket.once("timeout", () => (socket.destroy(), resolve(false)));
    socket.once("error", () => resolve(false));
  });
}

async function doctor() {
  const major = Number(process.versions.node.split(".")[0]);
  console.log(`Node ${process.versions.node} ${major >= 20 ? "ok" : "(too old: Node 20 or newer is required)"}`);
  console.log(`Bridge ${BRIDGE_VERSION}`);

  for (const name of ["claude", "codex"]) {
    console.log(`${name}: ${findOnPath(name) ? agentVersion(name) : "not found on PATH"}`);
  }

  const ports = portsFromEnv();
  const busy = (await Promise.all(ports.map(async (p) => ((await portIsBusy(p)) ? p : null)))).filter(Boolean);
  console.log(`Ports ${ports[0]}-${ports.at(-1)}: ${busy.length ? `busy: ${busy.join(", ")}` : "all free"}`);

  const hub = newHub("serve", () => {});
  let port;
  try {
    port = await hub.start();
  } catch (err) {
    console.log(`Could not start a test hub: ${err.message}`);
    process.exitCode = 1;
    return;
  }
  console.log(`Waiting up to ${DOCTOR_WAIT_MS / 1000}s for the browser extension on port ${port} (open your browser)...`);
  const ext = await new Promise((resolve) => {
    hub.once("extension", resolve);
    setTimeout(() => resolve(null), DOCTOR_WAIT_MS).unref();
  });
  await hub.close();
  if (ext) {
    console.log(`Extension connected (${ext.info.browser ?? "unknown browser"}, v${ext.info.extensionVersion ?? "?"}). All good.`);
  } else {
    console.log("No extension connected. Check that Perso XXL is installed and enabled, and that the browser is open.");
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(err.stack ?? err);
  process.exit(1);
});
