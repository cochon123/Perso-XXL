#!/usr/bin/env node
// Perso XXL helper. See `perso-xxl help`.

import { BRIDGE_VERSION } from "./version.js";
import { NativeHost, isTrustedCaller } from "./host.js";
import { RELEASES_URL, humanSteps, runDoctor, runSetup, runUninstall } from "./install.js";
import { detectAgents, attachLocalAgents } from "./local-agents.js";
import { serveMcp } from "./mcp.js";
import { defaultContext } from "./paths.js";
import { BrowserRouter, extensionWaitFromEnv } from "./router.js";
import { readOrCreateToken } from "./token.js";

const PACKAGE_SPEC = "github:cochon123/Perso-XXL";

const USAGE = `Perso XXL helper ${BRIDGE_VERSION}

Usage: npx -y ${PACKAGE_SPEC} <command>

Commands:
  setup      Install the helper for this user and register Perso XXL in Claude Code and Codex.
             Safe to run again to update. Never asks questions. (--no-wait: do not wait for the browser)
  uninstall  Remove everything setup installed
  doctor     Check the installation and whether a browser is connected
  mcp        MCP server over stdio (what Claude Code, Codex, Cursor, ... launch)
             (--browser <install id> to use one browser, --lock-tab <id> to confine it to one tab)
  host       The browser starts this itself (native messaging). Not for you to run.
  help       Show this help
`;

const commands = { setup, uninstall, doctor, mcp, host, help };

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

// ------------------------------------------------------------------------------------------------ host

// Started by the browser: stdin/stdout carry native messaging frames, so stdout is never used for anything else.
async function host(args) {
  if (!isTrustedCaller(args)) {
    console.error('This command is started by your browser, not by you. To install Perso XXL run: npx -y github:cochon123/Perso-XXL setup');
    process.exitCode = 2;
    return;
  }
  const log = (line) => console.error(`[perso-xxl host] ${line}`);
  const nativeHost = new NativeHost({ input: process.stdin, output: process.stdout, token: readOrCreateToken(), detectAgents, log });
  const agents = attachLocalAgents(nativeHost);
  nativeHost.on("close", () => {
    agents.cancelAll();
    // Give killed agent processes a moment to be signalled before exiting.
    setTimeout(() => process.exit(0), 100);
  });
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.once(signal, () => nativeHost.close());
  nativeHost.start();
}

// ------------------------------------------------------------------------------------------------- mcp

// `--browser` / `--lock-tab` are set by the helper itself when it launches an agent for a panel chat:
// that agent may only use the browser (and tab) the chat came from.
async function mcp(args) {
  const log = (line) => console.error(`[perso-xxl] ${line}`);
  const pinInstallId = flagValue(args, "--browser") ?? null;
  const pinInstanceId = flagValue(args, "--instance") ?? null;
  const lockTab = flagValue(args, "--lock-tab");
  const lockTabId = lockTab === undefined ? null : Number(lockTab);
  if (lockTabId !== null && !Number.isInteger(lockTabId)) {
    console.error(`--lock-tab needs a tab id, got "${lockTab}".`);
    process.exitCode = 2;
    return;
  }
  const router = new BrowserRouter({ pinInstallId, pinInstanceId, lockTabId, extensionWaitMs: extensionWaitFromEnv(), log });
  const stop = () => {
    router.close();
    process.exit(0);
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  await serveMcp({ callTool: (name, toolArgs, options) => router.call(name, toolArgs, options) });
  router.close();
}

// ----------------------------------------------------------------------------------------- setup etc.

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Connected browsers right now, as `[{ browser, installId, extensionVersion }]`. */
async function liveBrowsers(ctx, waitMs = 0) {
  const router = new BrowserRouter({ ctx, extensionWaitMs: 0, log: () => {} });
  try {
    const deadline = Date.now() + waitMs;
    for (;;) {
      await router.refresh();
      if (router.hosts.size || Date.now() >= deadline) break;
      await sleep(500);
    }
    return [...router.hosts.values()].map((h) => ({ browser: h.welcome.browser, installId: h.installId, extensionVersion: h.welcome.extensionVersion }));
  } finally {
    router.close();
  }
}

async function setup(args) {
  const ctx = defaultContext();
  const say = (line) => console.log(line);
  let result;
  try {
    result = runSetup({ ctx, say });
  } catch (err) {
    console.error(`Setup failed: ${err.message}`);
    process.exitCode = 1;
    return;
  }
  if (result.errors.length) process.exitCode = 1;

  const envWait = process.env.PERSO_XXL_SETUP_WAIT_MS;
  const waitMs = args.includes("--no-wait") ? 0 : envWait !== undefined ? Number(envWait) : 8000;
  const hosts = await liveBrowsers(ctx, waitMs);
  if (hosts.length) {
    console.log(`\nAll set. The browser extension is connected (${hosts.map((h) => h.browser ?? "browser").join(", ")}). Start a new agent chat to use Perso XXL.`);
    return;
  }
  console.log(
    `\nThe helper is installed. One step is left for the human (the browser cannot be automated):\n${humanSteps(result.extensions).join("\n")}\n` +
      "Then start a new agent chat (the tools only show up in new chats). Run the doctor command to check: " +
      `npx -y ${PACKAGE_SPEC} doctor\n(Extension download: ${RELEASES_URL})`,
  );
}

async function uninstall() {
  const { errors } = await runUninstall({ say: (line) => console.log(line) });
  if (errors.length) {
    for (const error of errors) console.error(error);
    process.exitCode = 1;
    return;
  }
  console.log("Perso XXL helper removed. You can remove the browser extension from its extensions page.");
}

async function doctor(args) {
  const ctx = defaultContext();
  const waitMs = flagValue(args, "--wait") ? Number(flagValue(args, "--wait")) * 1000 : 3000;
  const { lines, ok } = runDoctor({ ctx, liveHosts: await liveBrowsers(ctx, waitMs) });
  for (const { ok: good, text } of lines) console.log(`${good ? "ok  " : /optional\)$/.test(text) ? "note" : "FAIL"} ${text}`);
  console.log(ok ? "\nEverything looks good." : "\nSomething needs attention (see FAIL above).");
  if (!ok) process.exitCode = 1;
}

main().catch((err) => {
  console.error(err.stack ?? err);
  process.exit(1);
});
