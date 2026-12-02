#!/usr/bin/env node
// Perso XXL local bridge. See `perso-xxl help`.

import { readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { connect } from "node:net";
import { HOST } from "../shared/protocol.js";
import { BRIDGE_VERSION, Hub, extensionWaitFromEnv, portsFromEnv } from "./hub.js";
import { resolveCommand, runCommand } from "./executables.js";
import { agentVersion, attachLocalAgents } from "./local-agents.js";
import { serveMcp } from "./mcp.js";
import { addPairing, pairingFilePath, readPairings } from "./pairing.js";

const PACKAGE_SPEC = "github:cochon123/Perso-XXL";
const SERVER_NAME = "perso-xxl";
const DOCTOR_WAIT_MS = 35_000;
// A first `npx` fetch from GitHub can take a while; Codex's default MCP startup timeout is 10 s.
const CODEX_STARTUP_TIMEOUT_SEC = 120;

const USAGE = `Perso XXL bridge ${BRIDGE_VERSION}

Usage: npx -y ${PACKAGE_SPEC} <command>

Commands:
  setup    Pair with your browser and register Perso XXL in Claude Code and Codex
           (--pair <code> from the extension settings; --yes to skip the prompts)
  pair     Pair with a browser: pair <code from the extension settings> [--label name]
  mcp      MCP server over stdio (what Claude Code, Codex, Cursor, ... launch)
  serve    Bridge for the in-browser chat with your local Claude Code / Codex CLI
  doctor   Check Node, agent CLIs, pairing, ports and whether the browser extension connects
  help     Show this help
`;

const commands = { mcp, serve, setup, pair, doctor, help };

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

/** The value after `--name` or in `--name=value`, or undefined. */
function flagValue(args, name) {
  const index = args.findIndex((arg) => arg === name || arg.startsWith(`${name}=`));
  if (index < 0) return undefined;
  return args[index].includes("=") ? args[index].slice(name.length + 1) : args[index + 1];
}

function newHub(role, log, options = {}) {
  return new Hub({ role, ports: portsFromEnv(), extensionWaitMs: extensionWaitFromEnv(), log, ...options });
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

// `--pin-key` / `--lock-tab` are set by the bridge itself when it launches an agent for a panel chat:
// that agent may only use the browser (and tab) the chat came from.
async function mcp(args) {
  const log = (line) => console.error(`[perso-xxl] ${line}`);
  const pinKeyId = flagValue(args, "--pin-key") ?? null;
  const lockTab = flagValue(args, "--lock-tab");
  const lockTabId = lockTab === undefined ? null : Number(lockTab);
  if (lockTabId !== null && !Number.isInteger(lockTabId)) {
    console.error(`--lock-tab needs a tab id, got "${lockTab}".`);
    process.exitCode = 2;
    return;
  }
  const hub = newHub("mcp", log, { pinKeyId, lockTabId });
  // An agent-launched bridge can also serve the in-browser chat, so the user needn't run `serve` too.
  // A tab-locked one belongs to a single chat and never launches agents itself.
  const agents = lockTabId === null ? attachLocalAgents(hub) : { cancelAll() {} };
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

const PAIR_HINT = `npx -y ${PACKAGE_SPEC} pair <code>`;

async function pair(args) {
  const code = args.find((arg) => !arg.startsWith("--") && arg !== flagValue(args, "--label"));
  if (!code) {
    console.error(`Usage: ${PAIR_HINT} [--label name]\nThe code is in the browser: Perso XXL settings, "Use from your AI agent".`);
    process.exitCode = 2;
    return;
  }
  try {
    const { keyId, label, file } = await addPairing(code, { label: flagValue(args, "--label") });
    console.log(`Paired with "${label}" (key ${keyId}). The secret is stored in ${file}.\nThe extension connects within about 30 seconds; open your browser if it is closed.`);
  } catch (err) {
    console.error(err.message);
    process.exitCode = 1;
  }
}

/** Pairing as part of setup. Returns false when the user gave a code that cannot be used. */
async function setupPairing(args, rl) {
  let code = flagValue(args, "--pair");
  if (code === undefined) {
    const paired = Object.keys(readPairings()).length;
    if (paired) {
      console.log(`- Pairing: already paired with ${paired} browser${paired === 1 ? "" : "s"}. To add another, run ${PAIR_HINT}`);
      return true;
    }
    if (!rl) {
      console.log(`- Pairing: not paired with a browser yet. Run ${PAIR_HINT}`);
      return true;
    }
    code = (await rl.question('- Pairing: paste the pairing code from the extension settings ("Use from your AI agent"), or press Enter to skip: ')).trim();
    if (!code) {
      console.log(`  Skipped. Pair later with: ${PAIR_HINT}`);
      return true;
    }
  }
  try {
    const { keyId, label } = await addPairing(code);
    console.log(`- Pairing: paired with "${label}" (key ${keyId}).`);
    return true;
  } catch (err) {
    console.log(`- Pairing failed. ${err.message}`);
    process.exitCode = 1;
    return false;
  }
}

async function setup(args) {
  const yes = args.includes("--yes") || args.includes("-y");
  const rl = yes ? null : createInterface({ input: process.stdin, output: process.stdout });

  if (!(await setupPairing(args, rl))) return rl?.close();

  let found = 0;
  for (const target of SETUP_TARGETS) {
    const agent = resolveCommand(target.name);
    if (!agent) {
      console.log(`- ${target.label}: not found on PATH, skipping.`);
      continue;
    }
    found++;
    if (runCommand(agent, ["mcp", "get", SERVER_NAME]).status === 0) {
      console.log(`- ${target.label}: Perso XXL is already registered, skipping.`);
      continue;
    }
    console.log(`- ${target.label}: will run\n    ${[target.name, ...target.add].join(" ")}${target.note ? `\n    ${target.note}` : ""}`);
    if (rl && !/^y(es)?$/i.test((await rl.question("  Proceed? [y/N] ")).trim())) {
      console.log("  Skipped.");
      continue;
    }
    const result = runCommand(agent, target.add, { stdio: "inherit" });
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
    console.log(`${name}: ${resolveCommand(name) ? agentVersion(name) : "not found on PATH"}`);
  }

  const pairings = Object.entries(readPairings());
  console.log(
    pairings.length
      ? `Pairing: ${pairings.map(([keyId, { label }]) => `"${label}" (key ${keyId})`).join(", ")} in ${pairingFilePath()}`
      : `Pairing: not paired with any browser yet. Run ${PAIR_HINT} (code: extension settings, "Use from your AI agent")`,
  );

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
  const outcome = await new Promise((resolve) => {
    hub.once("extension", (ext) => resolve({ ext }));
    hub.once("unpaired", () => resolve({ unpaired: true }));
    setTimeout(() => resolve({}), DOCTOR_WAIT_MS).unref();
  });
  await hub.close();
  if (outcome.ext) {
    const { info } = outcome.ext;
    console.log(`Extension connected and paired (${info.browser ?? "unknown browser"}, v${info.extensionVersion ?? "?"}). All good.`);
  } else if (outcome.unpaired) {
    console.log(`An extension found this helper but is not paired with it. In the browser: Perso XXL settings, "Use from your AI agent", copy the command and run it.`);
    process.exitCode = 1;
  } else {
    console.log("No extension connected. Check that Perso XXL is installed and enabled, and that the browser is open.");
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(err.stack ?? err);
  process.exit(1);
});
