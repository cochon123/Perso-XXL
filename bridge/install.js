// `setup`, `uninstall` and `doctor`: installing the helper for the current user, with no admin rights.
// Everything with side effects goes through `io`, so tests can run any OS's layout against a fake file system
// or a temp directory. See docs/ARCHITECTURE.md ("Install layout").

import { createHash, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
  accessSync,
  chmodSync,
  constants,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  rmdirSync,
  writeFileSync,
} from "node:fs";
import { delimiter, posix, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import { HOST_NAME, LOCAL_AGENTS } from "../shared/protocol.js";
import { readConfig } from "./config.js";
import { stopHosts } from "./ipc.js";
import { resolveCommand } from "./executables.js";
import { MANIFEST_FILE, browserTargets, hostManifest, registryAdd, registryDelete, registryQuery, windowsManifestPath } from "./native-manifest.js";
import { configDir, configFile, defaultContext, installDir, installedCli, launcherPath, runDir, tokenFile } from "./paths.js";
import { BRIDGE_VERSION } from "./version.js";

export const SERVER_NAME = "perso-xxl";
export const RELEASES_URL = "https://github.com/cochon123/Perso-XXL/releases/tag/v1.2.0";
const VERSIONS_DIR = ".perso-xxl-versions";
const INSTALL_MARKER = ".perso-xxl-installed";
const MARKER_CONTENT = "Perso XXL native messaging\n";
const INSTALLED_ENTRIES = ["bridge", "shared", "package.json"];
/** The directory that holds bridge/, shared/ and package.json (this file lives in bridge/). */
export const SOURCE_ROOT = fileURLToPath(new URL("..", import.meta.url));

// ---------------------------------------------------------------------------------------------- effects

/** The real side effects. Tests pass their own. */
export function createIo() {
  return {
    exists: (path) => existsSync(path),
    isExecutable(path) {
      try {
        accessSync(path, constants.X_OK);
        return true;
      } catch {
        return false;
      }
    },
    mkdir: (path, mode) => mkdirSync(path, { recursive: true, ...(mode && { mode }) }),
    writeFile: (path, content, mode) => writeFileSync(path, content, mode ? { mode } : undefined),
    readFile(path) {
      try {
        return readFileSync(path, "utf8");
      } catch {
        return null;
      }
    },
    chmod: (path, mode) => chmodSync(path, mode),
    rename: (from, to) => renameSync(from, to),
    rm: (path) => rmSync(path, { recursive: true, force: true }),
    rmdirIfEmpty(path) {
      try {
        rmdirSync(path);
      } catch {}
    },
    copyTree: (from, to) => cpSync(from, to, { recursive: true, filter: (src) => !/[\\/](node_modules|\.git)$/.test(src) }),
    list(path) {
      try {
        return readdirSync(path);
      } catch {
        return [];
      }
    },
    realpath(path) {
      try {
        return realpathSync(path);
      } catch {
        return path;
      }
    },
    /** First executable called `name` on PATH (plus `.exe`/`.cmd`/`.bat` on Windows), or null. */
    which(name, ctx) {
      const windows = ctx.platform === "win32";
      for (const dir of (ctx.env.PATH ?? ctx.env.Path ?? "").split(windows ? ";" : delimiter)) {
        if (!dir) continue;
        for (const ext of windows ? [".exe", ".cmd", ".bat"] : [""]) {
          const candidate = (windows ? win32 : posix).join(dir, name + ext);
          try {
            accessSync(candidate, constants.X_OK);
            return candidate;
          } catch {}
        }
      }
      return null;
    },
    /** Runs a program without a shell. */
    run: (command, args, options = {}) => spawnSync(command, args, { encoding: "utf8", windowsHide: true, ...options }),
    /** What `{command, args}` to run for an agent CLI, or null. */
    resolveAgent: (name, env) => resolveCommand(name, env),
  };
}

/** The agent CLI locations setup recorded, read through `io`. */
const recorded = (ctx, io) => readConfig(ctx, (file) => io.readFile(file) ?? "").agents ?? {};

const pathFor = (ctx) => (ctx.platform === "win32" ? win32 : posix);

// ----------------------------------------------------------------------------------------------- launcher

/** Single-quotes a string for /bin/sh. */
export const shQuote = (text) => `'${String(text).replaceAll("'", `'\\''`)}'`;

/** The launcher the browser executes: absolute paths only, since browsers start hosts with a minimal env. */
export function launcherScript(ctx, nodePath, cliPath) {
  if (ctx.platform === "win32") {
    const q = (text) => `"${String(text).replaceAll("%", "%%")}"`;
    return `@echo off\r\n${q(nodePath)} ${q(cliPath)} host %*\r\n`;
  }
  return `#!/bin/sh\nexec ${shQuote(nodePath)} ${shQuote(cliPath)} host "$@"\n`;
}

// -------------------------------------------------------------------------------------------- install steps

function writeAtomic(io, file, content, mode) {
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    io.writeFile(temp, content, mode);
    io.rename(temp, file);
  } finally {
    io.rm(temp);
  }
}

function snapshotId(io, p, root) {
  const hash = createHash("sha256");
  const visit = (entry) => {
    const file = p.join(root, entry);
    const contents = io.readFile(file);
    if (contents !== null) hash.update(JSON.stringify([entry, contents]));
    else for (const name of io.list(file).sort()) visit(p.join(entry, name));
  };
  for (const name of INSTALLED_ENTRIES) visit(name);
  return hash.digest("hex");
}

/** Stage all imports together, then publish the stable entry point with one atomic rename. */
export function installBridge(ctx, io, sourceRoot = SOURCE_ROOT) {
  const p = pathFor(ctx);
  const dir = installDir(ctx);
  const versions = p.join(dir, VERSIONS_DIR);
  const marker = p.join(dir, INSTALL_MARKER);
  const fingerprint = snapshotId(io, p, sourceRoot);
  const target = p.join(versions, fingerprint);
  const cli = installedCli(ctx);
  if (ctx.env.PERSO_XXL_INSTALL_DIR && io.readFile(marker) !== MARKER_CONTENT) {
    const existingPackage = io.readFile(p.join(dir, "package.json"));
    const existingEntry = io.readFile(cli);
    const legacyInstall = existingPackage && existingEntry?.includes("// Perso XXL helper") &&
      JSON.parse(existingPackage).name === SERVER_NAME;
    const managedPaths = [versions, cli, launcherPath(ctx), p.join(dir, "extension"), p.join(dir, "native-host")];
    if (!legacyInstall && managedPaths.some((path) => io.exists(path))) {
      throw new Error(`A different install uses ${dir}. Choose another PERSO_XXL_INSTALL_DIR.`);
    }
  }
  io.mkdir(dir, 0o700);
  if (io.readFile(marker) !== MARKER_CONTENT) writeAtomic(io, marker, MARKER_CONTENT, 0o600);
  io.mkdir(versions, 0o700);
  if (!io.exists(target)) {
    const fresh = p.join(versions, randomUUID());
    try {
      io.mkdir(fresh, 0o700);
      for (const name of INSTALLED_ENTRIES) io.copyTree(p.join(sourceRoot, name), p.join(fresh, name));
      try {
        io.rename(fresh, target);
      } catch (error) {
        if (!io.exists(target)) throw error;
      }
    } finally {
      io.rm(fresh);
    }
  }
  io.mkdir(p.dirname(cli), 0o700);
  const entry = `// Perso XXL helper entry point.
import("../${VERSIONS_DIR}/${fingerprint}/bridge/cli.js").catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
`;
  if (io.readFile(cli) !== entry) writeAtomic(io, cli, entry, 0o600);
  return dir;
}

/** Copies a built extension (dist/chrome, dist/firefox) next to the bridge when this checkout has one. */
export function installExtensions(ctx, io, sourceRoot = SOURCE_ROOT) {
  const p = pathFor(ctx);
  const done = [];
  for (const target of ["chrome", "firefox"]) {
    const from = p.join(sourceRoot, "dist", target);
    if (!io.exists(p.join(from, "manifest.json"))) continue;
    const to = p.join(installDir(ctx), "extension", target);
    io.rm(to);
    io.mkdir(p.join(installDir(ctx), "extension"));
    io.copyTree(from, to);
    done.push(to);
  }
  return done;
}

export function writeLauncher(ctx, io, nodePath = process.execPath) {
  const file = launcherPath(ctx);
  io.mkdir(pathFor(ctx).dirname(file));
  if (ctx.platform === "win32" && /[%!]/.test(file)) throw new Error("The Windows launcher path cannot contain % or !. Choose a different PERSO_XXL_INSTALL_DIR.");
  writeAtomic(io, file, launcherScript(ctx, nodePath, installedCli(ctx)), 0o755);
  if (ctx.platform !== "win32") io.chmod(file, 0o755);
  return file;
}

/** Records where `claude` / `codex` are, so the host (started by the browser with a minimal PATH) can find them. */
export function recordAgents(ctx, io, nodePath = process.execPath) {
  const agents = {};
  for (const name of LOCAL_AGENTS) {
    const resolved = io.resolveAgent(name, ctx.env);
    if (resolved) agents[name] = resolved;
  }
  io.mkdir(configDir(ctx), 0o700);
  writeAtomic(io, configFile(ctx), `${JSON.stringify({ version: 1, bridgeVersion: BRIDGE_VERSION, node: nodePath, agents }, null, 2)}\n`, 0o600);
  return agents;
}

/** Whether `target` looks installed for this user. */
function isDetected(target, ctx, io) {
  if (target.explicit || target.detect.some((path) => io.exists(path))) return true;
  if (target.bins.some((bin) => io.which(bin, ctx))) return true;
  const apps = [...(target.apps ?? [])].flatMap((app) => ["/Applications", pathFor(ctx).join(ctx.home, "Applications")].map((dir) => pathFor(ctx).join(dir, app)));
  return apps.some((app) => io.exists(app));
}

/** Snap and Flatpak browsers run in a sandbox that cannot start our helper. Returns warning strings. */
export function sandboxedBrowserWarnings(ctx, io) {
  if (ctx.platform !== "linux") return [];
  const warnings = [];
  const note = (label, kind) =>
    warnings.push(`${label} is installed as a ${kind} package, which cannot start the Perso XXL helper. Use the browser's regular download from its website (or a .deb/.rpm) instead.`);
  const snaps = [["firefox", "Firefox"], ["chromium", "Chromium"], ["brave", "Brave"], ["opera", "Opera"]];
  for (const [bin, label] of snaps) {
    const found = io.which(bin, ctx);
    const real = found ? io.realpath(found) : "";
    // Ubuntu's /usr/bin/firefox is a wrapper around /snap/bin/firefox, itself a link to /usr/bin/snap.
    const isSnap = real.startsWith("/snap/") || real === "/usr/bin/snap" || io.exists(posix.join(ctx.snapBin ?? "/snap/bin", bin));
    if (isSnap) note(label, "Snap");
  }
  const flatpaks = { "org.mozilla.firefox": "Firefox", "org.chromium.Chromium": "Chromium", "com.google.Chrome": "Google Chrome", "com.brave.Browser": "Brave", "com.microsoft.Edge": "Microsoft Edge", "app.zen_browser.zen": "Zen" };
  for (const [id, label] of Object.entries(flatpaks)) if (io.exists(posix.join(ctx.home, ".var", "app", id))) note(label, "Flatpak");
  return warnings;
}

/**
 * Writes the native host manifests for every browser found (Chrome: manifest directories; Windows: a manifest
 * file plus HKCU registry keys). With nothing detected, Chrome and Firefox defaults are written anyway.
 * Returns `{ written: [{label, where}], fellBack, registryFailures }`.
 */
export function writeManifests(ctx, io, launcher, manifestOptions) {
  const targets = browserTargets(ctx);
  let chosen = ctx.platform === "win32" ? targets : targets.filter((t) => isDetected(t, ctx, io));
  const fellBack = chosen.length === 0;
  if (fellBack) chosen = targets.filter((t) => t.id === "chrome" || t.id === "firefox");
  const written = [];
  const registryFailures = [];
  const writtenFiles = new Set();
  const writeOnce = (file, family) => {
    if (writtenFiles.has(file)) return;
    writtenFiles.add(file);
    io.mkdir(pathFor(ctx).dirname(file));
    writeAtomic(io, file, `${JSON.stringify(hostManifest(family, launcher, manifestOptions), null, 2)}\n`, 0o644);
  };
  for (const target of chosen) {
    if (ctx.platform === "win32") {
      const file = windowsManifestPath(target.family, ctx);
      writeOnce(file, target.family);
      const result = io.run("reg", registryAdd(target.registryKey, file));
      if (result.status === 0) written.push({ label: target.label, where: `HKCU\\${target.registryKey}` });
      else registryFailures.push({ label: target.label, message: (result.stderr || result.error?.message || "").trim() });
      continue;
    }
    for (const dir of target.dir ? [target.dir] : target.dirs) {
      const file = posix.join(dir, MANIFEST_FILE);
      writeOnce(file, target.family);
      written.push({ label: target.label, where: file });
    }
  }
  return { written, fellBack, registryFailures };
}

// ------------------------------------------------------------------------------------------- MCP registration

const AGENT_TARGETS = {
  claude: {
    label: "Claude Code",
    add: (node, cli) => ["mcp", "add", "--scope", "user", SERVER_NAME, "--", node, cli, "mcp"],
    restore: (entry) => ["mcp", "add-json", "--scope", "user", SERVER_NAME, JSON.stringify(entry)],
    remove: ["mcp", "remove", "--scope", "user", SERVER_NAME],
  },
  codex: {
    label: "Codex",
    add: (node, cli) => ["mcp", "add", SERVER_NAME, "--", node, cli, "mcp"],
    remove: ["mcp", "remove", SERVER_NAME],
  },
};

function readMcp(name, ctx, io, run) {
  if (name === "claude") {
    // Claude's CLI get resolves local/project entries first. Read only its global entry for setup/rollback.
    const file = pathFor(ctx).join(ctx.env.CLAUDE_CONFIG_DIR || ctx.home, ".claude.json");
    const config = io.readFile(file);
    return config === null ? null : JSON.parse(config).mcpServers?.[SERVER_NAME] ?? null;
  }
  const result = run(["mcp", "get", SERVER_NAME, "--json"]);
  if (result.status !== 0) return null;
  return JSON.parse(result.stdout).transport ?? null;
}

function agentCommand(name, ctx, io) {
  const resolved = io.resolveAgent(name, ctx.env) ?? recorded(ctx, io)[name];
  return resolved && ((args) => io.run(resolved.command, [...(resolved.args ?? []), ...args], { env: ctx.env }));
}

function matchesMcp(entry, node, cli) {
  return entry?.command === node && JSON.stringify(entry.args) === JSON.stringify([cli, "mcp"]);
}

const commandError = (result) => (result.stderr || result.stdout || result.error?.message || `exit ${result.status}`).trim();

/** Installs the global registration, leaving any local or project registration alone. */
export function registerMcp(name, ctx, io, nodePath = process.execPath) {
  const target = AGENT_TARGETS[name];
  const run = agentCommand(name, ctx, io);
  if (!run) return { label: target.label, state: "skipped", detail: "not found" };
  const failure = (detail) => ({ label: target.label, state: "failed", detail });
  let current;
  try {
    current = readMcp(name, ctx, io, run);
  } catch (error) {
    return failure(`Could not read the user registration: ${error.message}`);
  }
  const cli = installedCli(ctx);
  if (matchesMcp(current, nodePath, cli)) return { label: target.label, state: "unchanged" };
  if (current && name === "claude") {
    const removed = run(target.remove);
    if (removed.status !== 0) return failure(commandError(removed));
  }
  const added = run(target.add(nodePath, cli));
  if (added.status !== 0) {
    const restored = current && name === "claude" ? run(target.restore(current)) : null;
    return failure(commandError(added) + (restored && restored.status !== 0 ? ` (previous registration could not be restored: ${commandError(restored)})` : ""));
  }
  return { label: target.label, state: current ? "replaced" : "added" };
}

export function unregisterMcp(name, ctx, io) {
  const target = AGENT_TARGETS[name];
  const run = agentCommand(name, ctx, io);
  if (!run) return { label: target.label, state: "skipped" };
  try {
    if (!readMcp(name, ctx, io, run)) return { label: target.label, state: "none" };
    const removed = run(target.remove);
    return { label: target.label, state: removed.status === 0 ? "removed" : "failed" };
  } catch {
    return { label: target.label, state: "failed" };
  }
}

// -------------------------------------------------------------------------------------------------- setup

/**
 * The whole install. `say(line)` receives progress lines. Returns what was done (for tests and the final summary).
 */
export function runSetup({ ctx = defaultContext(), io = createIo(), say = () => {}, sourceRoot = SOURCE_ROOT, nodePath = process.execPath, manifestOptions } = {}) {
  const result = { errors: [] };

  const major = Number(process.versions.node.split(".")[0]);
  if (major < 20) throw new Error(`Node 20 or newer is required (this is ${process.versions.node}).`);

  result.dir = installBridge(ctx, io, sourceRoot);
  say(`- Installed the helper (v${BRIDGE_VERSION}) to ${result.dir}`);
  result.extensions = installExtensions(ctx, io, sourceRoot);
  for (const dir of result.extensions) say(`- Extension build available at ${dir}`);

  result.launcher = writeLauncher(ctx, io, nodePath);
  result.agents = recordAgents(ctx, io, nodePath);
  say(`- Agent CLIs found: ${Object.keys(result.agents).join(", ") || "none"}`);

  result.manifests = writeManifests(ctx, io, result.launcher, manifestOptions);
  if (result.manifests.fellBack) say("- No browser was detected; wrote the manifests for Chrome and Firefox anyway.");
  for (const { label, where } of result.manifests.written) say(`- ${label}: native host registered (${where})`);
  for (const { label, message } of result.manifests.registryFailures) {
    result.errors.push(`${label}: could not write the registry key (${message})`);
    say(`- ${label}: could not write the registry key: ${message}`);
  }
  result.warnings = sandboxedBrowserWarnings(ctx, io);
  for (const warning of result.warnings) say(`- Warning: ${warning}`);

  result.mcp = {};
  for (const name of LOCAL_AGENTS) {
    const outcome = registerMcp(name, ctx, io, nodePath);
    result.mcp[name] = outcome;
    const text = { added: "registered", replaced: "registration updated", unchanged: "already registered", skipped: "not found, skipped", failed: `could not register (${outcome.detail})` }[outcome.state];
    say(`- ${outcome.label}: ${text}`);
    if (outcome.state === "failed") result.errors.push(`${outcome.label}: ${outcome.detail}`);
  }
  return result;
}

// ----------------------------------------------------------------------------------------------- uninstall

export async function runUninstall({ ctx = defaultContext(), io = createIo(), say = () => {} } = {}) {
  const result = { manifests: [], registry: [], mcp: {}, errors: [] };
  for (const name of LOCAL_AGENTS) {
    const outcome = unregisterMcp(name, ctx, io);
    result.mcp[name] = outcome;
    if (outcome.state === "failed") result.errors.push(`Could not remove the ${outcome.label} registration`);
    say(`- ${outcome.label}: ${{ removed: "registration removed", none: "was not registered", skipped: "not found, skipped", failed: "could not remove the registration" }[outcome.state]}`);
  }
  for (const target of browserTargets(ctx)) {
    if (ctx.platform === "win32") {
      const queried = io.run("reg", registryQuery(target.registryKey));
      if (queried.status === 0 && io.run("reg", registryDelete(target.registryKey)).status === 0) {
        result.registry.push(target.registryKey);
        say(`- Removed registry key HKCU\\${target.registryKey}`);
      } else if (queried.status === 0) {
        result.errors.push(`Could not remove HKCU\\${target.registryKey}`);
      }
      continue;
    }
    for (const dir of target.dir ? [target.dir] : target.dirs) {
      const file = posix.join(dir, MANIFEST_FILE);
      if (!io.exists(file)) continue;
      try {
        io.rm(file);
        result.manifests.push(file);
        say(`- Removed ${file}`);
      } catch (error) {
        result.errors.push(`Could not remove ${file}: ${error.message}`);
      }
    }
  }
  const p = pathFor(ctx);
  const dir = installDir(ctx);
  const marker = p.join(dir, INSTALL_MARKER);
  try {
    result.errors.push(...await stopHosts(ctx));
  } catch (error) {
    result.errors.push(`Could not stop the browser helper: ${error.message}`);
  }
  if (result.errors.length) return result;
  if (io.readFile(marker) === MARKER_CONTENT) {
    for (const name of [VERSIONS_DIR, "extension/chrome", "extension/firefox"]) io.rm(p.join(dir, name));
    for (const file of [installedCli(ctx), launcherPath(ctx), marker]) io.rm(file);
    if (ctx.platform === "win32") {
      for (const family of ["chrome", "firefox"]) io.rm(windowsManifestPath(family, ctx));
      io.rmdirIfEmpty(p.join(dir, "native-host"));
    }
    for (const folder of ["bridge", "bin", "extension"]) io.rmdirIfEmpty(p.join(dir, folder));
    for (const file of [tokenFile(ctx), configFile(ctx)]) io.rm(file);
    if (!ctx.env.PERSO_XXL_RUN_DIR) io.rmdirIfEmpty(runDir(ctx));
    if (!ctx.env.PERSO_XXL_CONFIG_DIR) io.rmdirIfEmpty(configDir(ctx));
    if (!ctx.env.PERSO_XXL_INSTALL_DIR) io.rmdirIfEmpty(dir);
    say(`- Removed the helper and its files from ${dir}`);
  }
  return result;
}

// -------------------------------------------------------------------------------------------------- doctor

/**
 * Checks the install. `liveHosts` is `[{browser, installId, extensionVersion}]` from a discovery pass.
 * Returns `{ lines: [{ok, text}], ok }`.
 */
export function runDoctor({ ctx = defaultContext(), io = createIo(), liveHosts = [] } = {}) {
  const lines = [];
  const check = (ok, text) => lines.push({ ok, text });
  const major = Number(process.versions.node.split(".")[0]);
  check(major >= 20, `Node ${process.versions.node}${major >= 20 ? "" : " (Node 20 or newer is required)"}`);

  const cli = installedCli(ctx);
  check(io.exists(cli), io.exists(cli) ? `Helper installed at ${installDir(ctx)} (v${BRIDGE_VERSION} running this check)` : `Helper not installed (${cli} is missing). Run: npx -y github:cochon123/Perso-XXL setup`);

  const launcher = launcherPath(ctx);
  const script = io.readFile(launcher);
  if (script === null) check(false, `Launcher missing (${launcher})`);
  else {
    const config = readConfig(ctx, (file) => io.readFile(file) ?? "");
    const nodeOk = typeof config.node === "string" && io.exists(config.node);
    check(nodeOk, nodeOk ? `Launcher ${launcher} -> ${config.node}` : `Launcher points to a Node that no longer exists (${config.node ?? "unknown"}). Run setup again.`);
  }

  const config = readConfig(ctx, (file) => io.readFile(file) ?? "");
  for (const name of LOCAL_AGENTS) {
    const found = io.resolveAgent(name, ctx.env) ?? recorded(ctx, io)[name];
    check(Boolean(found), found ? `${name}: ${found.command}` : `${name}: not found (optional)`);
  }

  let anyManifest = false;
  for (const target of browserTargets(ctx)) {
    const detected = isDetected(target, ctx, io);
    if (ctx.platform === "win32") {
      const queried = io.run("reg", registryQuery(target.registryKey));
      if (queried.status === 0) {
        anyManifest = true;
        check(true, `${target.label}: registry key HKCU\\${target.registryKey}`);
      } else if (detected) check(false, `${target.label}: installed but no native host registry key. Run setup again.`);
      continue;
    }
    for (const dir of target.dir ? [target.dir] : target.dirs) {
      const file = posix.join(dir, MANIFEST_FILE);
      const text = io.readFile(file);
      if (text === null) {
        if (detected && dir === (target.dir ?? target.dirs[0])) check(false, `${target.label}: found, but no native host manifest at ${file}. Run setup again.`);
        continue;
      }
      let manifest = null;
      try {
        manifest = JSON.parse(text);
      } catch {}
      const good = manifest?.name === HOST_NAME && manifest.path === launcher && io.exists(manifest.path);
      anyManifest ||= good;
      check(good, `${target.label}: ${file}${good ? "" : " is stale or broken. Run setup again."}`);
    }
  }
  if (!anyManifest) check(false, "No native host manifest found for any browser. Run setup.");

  for (const name of LOCAL_AGENTS) {
    const run = agentCommand(name, ctx, io);
    if (!run) continue;
    let ok = false;
    try {
      ok = readMcp(name, ctx, io, run)?.args?.includes(cli) ?? false;
    } catch {}
    check(ok, `${AGENT_TARGETS[name].label}: Perso XXL is ${ok ? "registered" : "not registered (or points elsewhere). Run setup."}`);
  }

  for (const warning of sandboxedBrowserWarnings(ctx, io)) check(false, `${warning} (optional)`);

  if (liveHosts.length) for (const host of liveHosts) check(true, `Browser connected: ${host.browser ?? "unknown"} ${host.extensionVersion ?? ""} (install ${host.installId})`.replace("  ", " "));
  else check(false, `No browser is connected. Open your browser with the Perso XXL extension installed (${RELEASES_URL}).`);

  return { lines, ok: lines.every((line) => line.ok || /optional\)$/.test(line.text)) };
}

// ----------------------------------------------------------------------------------------------- guidance

/** What the human still has to do, per browser. */
export function humanSteps(extensionsDir) {
  return [
    `1. Download the extension from ${RELEASES_URL}`,
    "   Chrome / Edge / Brave / Arc: unzip perso-xxl-chrome-*.zip, open chrome://extensions, switch on Developer mode, click Load unpacked and pick the folder.",
    "   Firefox / Zen: install the signed .xpi if available. Otherwise unzip the Firefox zip and load manifest.json through about:debugging → This Firefox → Load Temporary Add-on.",
    ...(extensionsDir.length ? [`   (A built copy was also unpacked at: ${extensionsDir.join(", ")})`] : []),
    "2. Open the Perso XXL settings once and click \"Allow Perso XXL on all websites\" (Firefox asks for this separately).",
  ];
}
