// Finding the user's agent CLIs (`claude`, `codex`) and turning them into something `spawn` can run.
// On Windows an npm-installed CLI is a `.cmd` shim, which spawn cannot start without a shell:
// we run the JavaScript file the shim points to with node instead.

import { spawnSync } from "node:child_process";
import { accessSync, constants, readFileSync } from "node:fs";
import { delimiter, join, win32 } from "node:path";

// npm's cmd-shim ends with: "%_prog%"  "%dp0%\node_modules\pkg\bin\tool.js" %*
const SHIM_ENTRY = /"%_prog%"\s+"%dp0%[\\/]([^"]+)"/i;

/** The JS entry point an npm `.cmd` shim launches, as an absolute Windows path, or null. */
export function parseNpmShim(text, shimPath) {
  const relative = SHIM_ENTRY.exec(text)?.[1];
  return relative ? win32.join(win32.dirname(shimPath), relative) : null;
}

const isFile = (path) => {
  try {
    accessSync(path, constants.R_OK);
    return true;
  } catch {
    return false;
  }
};

function windowsCommand(candidate) {
  if (candidate.toLowerCase().endsWith(".exe")) return { command: candidate, args: [] };
  const entry = parseNpmShim(readFileSync(candidate, "utf8"), candidate);
  return entry && isFile(entry) ? { command: process.execPath, args: [entry] } : null;
}

/**
 * What to spawn for the CLI called `name`: `{ command, args }` (`args` go before your own), or null.
 * A native `.exe` is preferred over an npm shim.
 */
export function resolveCommand(name, env = process.env, platform = process.platform) {
  const windows = platform === "win32";
  for (const dir of (env.PATH ?? env.Path ?? "").split(delimiter)) {
    for (const ext of windows ? [".exe", ".cmd"] : [""]) {
      const candidate = join(dir, name + ext);
      try {
        accessSync(candidate, constants.X_OK);
        const resolved = windows ? windowsCommand(candidate) : { command: candidate, args: [] };
        if (resolved) return resolved;
      } catch {}
    }
  }
  return null;
}

/**
 * Like resolveCommand, then falls back to what `setup` recorded in config.json (`recorded[name]` is
 * `{ command, args }`): a browser starts the helper with a PATH that often lacks the user's CLIs.
 */
export function resolveAgent(name, recorded = {}, env = process.env, platform = process.platform) {
  const found = resolveCommand(name, env, platform);
  if (found) return found;
  const entry = recorded?.[name];
  if (typeof entry?.command !== "string" || !isFile(entry.command)) return null;
  return { command: entry.command, args: Array.isArray(entry.args) ? entry.args.map(String) : [] };
}

/** Runs the resolved CLI synchronously with extra arguments. */
export function runCommand(resolved, args, options = {}) {
  return spawnSync(resolved.command, [...resolved.args, ...args], { encoding: "utf8", ...options });
}
