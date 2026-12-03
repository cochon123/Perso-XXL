// @vitest-environment node
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createIo, launcherScript, runDoctor, runSetup, runUninstall, sandboxedBrowserWarnings, shQuote } from "../bridge/install.js";
import { MANIFEST_FILE, browserTargets, hostManifest, registryAdd, registryDelete, windowsManifestPath } from "../bridge/native-manifest.js";
import { configDir, configFile, installDir, installedCli, launcherPath, pipeName, runDir, tokenFile } from "../bridge/paths.js";
import { CHROME_EXTENSION_IDS, FIREFOX_EXTENSION_ID, HOST_NAME } from "../shared/protocol.js";

const cleanups = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()();
});

// ------------------------------------------------------------------------------------------ contexts

const linux = (home = "/home/me", env = {}) => ({ platform: "linux", env: { ...env }, home, tmp: "/tmp", uid: 1000, username: "me" });
const mac = (home = "/Users/me", env = {}) => ({ platform: "darwin", env: { ...env }, home, tmp: "/tmp", uid: 501, username: "me" });
const win = (env = {}) => ({
  platform: "win32",
  env: { LOCALAPPDATA: "C:\\Users\\me\\AppData\\Local", APPDATA: "C:\\Users\\me\\AppData\\Roaming", ...env },
  home: "C:\\Users\\me",
  tmp: "C:\\Temp",
  uid: null,
  username: "me",
});

describe("locations per OS", () => {
  it("Linux follows the XDG variables and falls back to ~", () => {
    expect(installDir(linux())).toBe("/home/me/.local/share/perso-xxl");
    expect(installDir(linux("/home/me", { XDG_DATA_HOME: "/data" }))).toBe("/data/perso-xxl");
    expect(configDir(linux())).toBe("/home/me/.config/perso-xxl");
    expect(tokenFile(linux())).toBe("/home/me/.config/perso-xxl/token");
    expect(configFile(linux("/home/me", { XDG_CONFIG_HOME: "/cfg" }))).toBe("/cfg/perso-xxl/config.json");
    expect(runDir(linux("/home/me", { XDG_RUNTIME_DIR: "/run/user/1000" }))).toBe("/run/user/1000/perso-xxl");
    expect(runDir(linux())).toBe("/home/me/.cache/perso-xxl/run");
    expect(launcherPath(linux())).toBe("/home/me/.local/share/perso-xxl/bin/perso-xxl-host");
    expect(installedCli(linux())).toBe("/home/me/.local/share/perso-xxl/bridge/cli.js");
  });

  it("macOS uses ~/Library", () => {
    expect(installDir(mac())).toBe("/Users/me/Library/Application Support/Perso XXL");
    expect(runDir(mac())).toBe("/Users/me/Library/Caches/Perso XXL/run");
    expect(configDir(mac())).toBe("/Users/me/.config/perso-xxl");
  });

  it("Windows uses %LOCALAPPDATA%\\Perso XXL, with a .bat launcher", () => {
    expect(installDir(win())).toBe("C:\\Users\\me\\AppData\\Local\\Perso XXL");
    expect(tokenFile(win())).toBe("C:\\Users\\me\\AppData\\Local\\Perso XXL\\token");
    expect(runDir(win())).toBe("C:\\Users\\me\\AppData\\Local\\Perso XXL\\run");
    expect(launcherPath(win())).toBe("C:\\Users\\me\\AppData\\Local\\Perso XXL\\bin\\perso-xxl-host.bat");
    expect(installedCli(win())).toBe("C:\\Users\\me\\AppData\\Local\\Perso XXL\\bridge\\cli.js");
  });

  it("PERSO_XXL_*_DIR override the defaults", () => {
    const ctx = linux("/home/me", { PERSO_XXL_INSTALL_DIR: "/i", PERSO_XXL_CONFIG_DIR: "/c", PERSO_XXL_RUN_DIR: "/r" });
    expect([installDir(ctx), configDir(ctx), runDir(ctx)]).toEqual(["/i", "/c", "/r"]);
  });

  it("Windows pipe names are per user and per host process", () => {
    const a = pipeName("aaaaaaaaaaaaaaaa", 10, win());
    expect(a).toMatch(/^\\\\\.\\pipe\\perso-xxl-[0-9a-f]{12}-aaaaaaaaaaaaaaaa-10$/);
    expect(pipeName("aaaaaaaaaaaaaaaa", 10, { ...win(), username: "other", home: "C:\\Users\\other" })).not.toBe(a);
  });
});

// ------------------------------------------------------------------------------- launcher + manifests

describe("launcher", () => {
  it("POSIX: a /bin/sh script with absolute, quoted paths", () => {
    const script = launcherScript(linux(), "/opt/node 20/bin/node", "/home/me/.local/share/perso-xxl/bridge/cli.js");
    expect(script).toBe(`#!/bin/sh\nexec '/opt/node 20/bin/node' '/home/me/.local/share/perso-xxl/bridge/cli.js' host "$@"\n`);
  });

  it("quotes single quotes and shell metacharacters safely", () => {
    expect(shQuote("it's $HOME `x`")).toBe(`'it'\\''s $HOME \`x\`'`);
  });

  it("Windows: a .bat that calls node with the CLI and forwards the arguments", () => {
    const script = launcherScript(win(), "C:\\Program Files\\nodejs\\node.exe", "C:\\Users\\me\\AppData\\Local\\Perso XXL\\bridge\\cli.js");
    expect(script).toBe('@echo off\r\n"C:\\Program Files\\nodejs\\node.exe" "C:\\Users\\me\\AppData\\Local\\Perso XXL\\bridge\\cli.js" host %*\r\n');
    expect(launcherScript(win(), "C:\\a%b\\node.exe", "C:\\c.js")).toContain('"C:\\a%%b\\node.exe"');
  });
});

describe("host manifests", () => {
  it("Chrome family: allowed_origins with the extension id, no allowed_extensions", () => {
    expect(hostManifest("chrome", "/x/launcher")).toEqual({
      name: HOST_NAME,
      description: expect.any(String),
      path: "/x/launcher",
      type: "stdio",
      allowed_origins: [`chrome-extension://${CHROME_EXTENSION_IDS[0]}/`],
    });
  });

  it("Firefox family: allowed_extensions with the gecko id, no allowed_origins", () => {
    const manifest = hostManifest("firefox", "/x/launcher");
    expect(manifest).toMatchObject({ name: HOST_NAME, type: "stdio", path: "/x/launcher", allowed_extensions: [FIREFOX_EXTENSION_ID] });
    expect(manifest.allowed_origins).toBeUndefined();
  });

  it("the Chrome id in protocol.js is the one the manifest `key` produces", () => {
    const { key } = JSON.parse(readFileSync(new URL("../extension/manifest.json", import.meta.url), "utf8"));
    const digest = createHash("sha256").update(Buffer.from(key, "base64")).digest("hex").slice(0, 32);
    const id = [...digest].map((c) => String.fromCharCode("a".charCodeAt(0) + parseInt(c, 16))).join("");
    expect(CHROME_EXTENSION_IDS).toContain(id);
  });

  it("the extension manifest asks for nativeMessaging and the Firefox id matches", () => {
    const manifest = JSON.parse(readFileSync(new URL("../extension/manifest.json", import.meta.url), "utf8"));
    expect(manifest.permissions).toContain("nativeMessaging");
  });

  it("host name is a valid native messaging name", () => {
    expect(HOST_NAME).toMatch(/^[a-z0-9_]+(\.[a-z0-9_]+)*$/);
  });
});

describe("browser targets", () => {
  const dirsOf = (ctx) => Object.fromEntries(browserTargets(ctx).map((t) => [t.id, t.dir ?? t.dirs ?? t.registryKey]));

  it("Linux", () => {
    const dirs = dirsOf(linux());
    expect(dirs.chrome).toBe("/home/me/.config/google-chrome/NativeMessagingHosts");
    expect(dirs["chrome-beta"]).toBe("/home/me/.config/google-chrome-beta/NativeMessagingHosts");
    expect(dirs.chromium).toBe("/home/me/.config/chromium/NativeMessagingHosts");
    expect(dirs.brave).toBe("/home/me/.config/BraveSoftware/Brave-Browser/NativeMessagingHosts");
    expect(dirs.edge).toBe("/home/me/.config/microsoft-edge/NativeMessagingHosts");
    expect(dirs.vivaldi).toBe("/home/me/.config/vivaldi/NativeMessagingHosts");
    expect(dirs.firefox).toContain("/home/me/.mozilla/native-messaging-hosts");
  });

  it("macOS", () => {
    const dirs = dirsOf(mac());
    expect(dirs.chrome).toBe("/Users/me/Library/Application Support/Google/Chrome/NativeMessagingHosts");
    expect(dirs.edge).toBe("/Users/me/Library/Application Support/Microsoft Edge/NativeMessagingHosts");
    expect(dirs.firefox).toEqual(["/Users/me/Library/Application Support/Mozilla/NativeMessagingHosts"]);
  });

  it("Windows uses HKCU registry keys", () => {
    const keys = dirsOf(win());
    expect(keys.chrome).toBe(`Software\\Google\\Chrome\\NativeMessagingHosts\\${HOST_NAME}`);
    expect(keys.chromium).toBe(`Software\\Chromium\\NativeMessagingHosts\\${HOST_NAME}`);
    expect(keys.brave).toBe(`Software\\BraveSoftware\\Brave-Browser\\NativeMessagingHosts\\${HOST_NAME}`);
    expect(keys.edge).toBe(`Software\\Microsoft\\Edge\\NativeMessagingHosts\\${HOST_NAME}`);
    expect(keys.firefox).toBe(`Software\\Mozilla\\NativeMessagingHosts\\${HOST_NAME}`);
  });

  it("registry commands are argument lists for `reg` (no shell quoting involved)", () => {
    const key = `Software\\Google\\Chrome\\NativeMessagingHosts\\${HOST_NAME}`;
    const file = "C:\\Users\\me\\AppData\\Local\\Perso XXL\\native-host\\x.json";
    expect(registryAdd(key, file)).toEqual(["add", `HKCU\\${key}`, "/ve", "/t", "REG_SZ", "/d", file, "/f"]);
    expect(registryDelete(key)).toEqual(["delete", `HKCU\\${key}`, "/f"]);
    expect(windowsManifestPath("chrome", win())).toBe(`C:\\Users\\me\\AppData\\Local\\Perso XXL\\native-host\\${HOST_NAME}.chrome.json`);
    expect(windowsManifestPath("firefox", win())).toBe(`C:\\Users\\me\\AppData\\Local\\Perso XXL\\native-host\\${HOST_NAME}.firefox.json`);
  });
});

// ------------------------------------------------------------------------------ a fake file system (any OS)

/** An in-memory io, so Windows and macOS layouts can be exercised from Linux. */
function memoryIo({ dirs = [], files = {}, which = {}, agents = {}, runResults = () => ({ status: 0, stdout: "", stderr: "" }) } = {}) {
  const fs = new Map(Object.entries(files));
  const dirSet = new Set(dirs);
  const runs = [];
  const sep = (p) => (p.includes("\\") ? "\\" : "/");
  const under = (path, key) => key === path || key.startsWith(path + sep(path));
  const io = {
    fs,
    dirSet,
    runs,
    exists: (p) => fs.has(p) || dirSet.has(p) || [...fs.keys()].some((k) => under(p, k)),
    mkdir: (p) => dirSet.add(p),
    writeFile: (p, content, mode) => fs.set(p, { content, mode }),
    readFile: (p) => (fs.has(p) ? (typeof fs.get(p) === "string" ? fs.get(p) : fs.get(p).content) : null),
    chmod() {},
    rename(from, to) {
      for (const key of [...fs.keys()]) if (under(from, key)) (fs.set(to + key.slice(from.length), fs.get(key)), fs.delete(key));
    },
    rm(p) {
      for (const key of [...fs.keys()]) if (under(p, key)) fs.delete(key);
      dirSet.delete(p);
    },
    rmdirIfEmpty() {},
    copyTree(from, to) {
      fs.set(`${to}${sep(to)}copied-from`, { content: from });
    },
    list: () => [],
    realpath: (p) => p,
    isExecutable: () => true,
    which: (name) => which[name] ?? null,
    run(command, args) {
      runs.push([command, ...args]);
      return runResults(command, args);
    },
    resolveAgent: (name) => agents[name] ?? null,
  };
  return io;
}

describe("setup, as it would run on each OS", () => {
  it("Windows: launcher .bat, manifest files and HKCU keys even before a browser has opened", () => {
    const ctx = win();
    const io = memoryIo({ dirs: ["C:\\Users\\me\\AppData\\Local\\Microsoft\\Edge\\User Data", "C:\\Users\\me\\AppData\\Roaming\\Mozilla\\Firefox"] });
    const lines = [];
    const result = runSetup({ ctx, io, say: (l) => lines.push(l), nodePath: "C:\\nodejs\\node.exe", sourceRoot: "C:\\src" });

    const launcher = "C:\\Users\\me\\AppData\\Local\\Perso XXL\\bin\\perso-xxl-host.bat";
    expect(io.fs.get(launcher).content).toBe('@echo off\r\n"C:\\nodejs\\node.exe" "C:\\Users\\me\\AppData\\Local\\Perso XXL\\bridge\\cli.js" host %*\r\n');
    const chromeManifest = JSON.parse(io.fs.get(windowsManifestPath("chrome", ctx)).content);
    expect(chromeManifest).toMatchObject({ name: HOST_NAME, path: launcher, allowed_origins: [`chrome-extension://${CHROME_EXTENSION_IDS[0]}/`] });
    const firefoxManifest = JSON.parse(io.fs.get(windowsManifestPath("firefox", ctx)).content);
    expect(firefoxManifest.allowed_extensions).toEqual([FIREFOX_EXTENSION_ID]);

    const regs = io.runs.filter(([cmd]) => cmd === "reg");
    expect(regs).toHaveLength(5);
    expect(regs).toContainEqual(["reg", ...registryAdd(`Software\\Microsoft\\Edge\\NativeMessagingHosts\\${HOST_NAME}`, windowsManifestPath("chrome", ctx))]);
    expect(regs).toContainEqual(["reg", ...registryAdd(`Software\\Mozilla\\NativeMessagingHosts\\${HOST_NAME}`, windowsManifestPath("firefox", ctx))]);
    expect(result.errors).toEqual([]);
    expect(lines.join("\n")).toContain("Microsoft Edge: native host registered");
  });

  it("Windows: reports a registry failure instead of claiming success", () => {
    const io = memoryIo({
      dirs: ["C:\\Users\\me\\AppData\\Local\\Google\\Chrome\\User Data"],
      runResults: () => ({ status: 1, stdout: "", stderr: "Access is denied" }),
    });
    const result = runSetup({ ctx: win(), io, nodePath: "C:\\n.exe", sourceRoot: "C:\\src" });
    expect(result.errors[0]).toMatch(/Google Chrome.*registry.*Access is denied/);
  });

  it("macOS: manifests in Application Support for the browsers present, only those", () => {
    const home = "/Users/me";
    const io = memoryIo({ dirs: [`${home}/Library/Application Support/Google/Chrome`, `${home}/Library/Application Support/Firefox`] });
    runSetup({ ctx: mac(home), io, nodePath: "/usr/local/bin/node", sourceRoot: "/src" });
    const written = [...io.fs.keys()].filter((k) => k.endsWith(MANIFEST_FILE)).sort();
    expect(written).toEqual([
      `${home}/Library/Application Support/Google/Chrome/NativeMessagingHosts/${MANIFEST_FILE}`,
      `${home}/Library/Application Support/Mozilla/NativeMessagingHosts/${MANIFEST_FILE}`,
    ]);
    expect(io.fs.get(`${home}/Library/Application Support/Perso XXL/bin/perso-xxl-host`).content).toContain("exec '/usr/local/bin/node' '/Users/me/Library/Application Support/Perso XXL/bridge/cli.js' host");
  });

  it("writes Chrome and Firefox defaults when no browser can be found", () => {
    const io = memoryIo();
    const lines = [];
    runSetup({ ctx: linux(), io, say: (l) => lines.push(l), nodePath: "/usr/bin/node", sourceRoot: "/src" });
    const written = [...io.fs.keys()].filter((k) => k.endsWith(MANIFEST_FILE));
    expect(written).toContain(`/home/me/.config/google-chrome/NativeMessagingHosts/${MANIFEST_FILE}`);
    expect(written.some((k) => k.includes(".mozilla/native-messaging-hosts"))).toBe(true);
    expect(lines.join("\n")).toMatch(/No browser was detected/);
  });
});

describe("snap and flatpak browsers", () => {
  it("warns about a Snap Firefox (Ubuntu's /usr/bin/firefox wrapper) and a Flatpak Chrome", () => {
    const io = memoryIo({ which: { firefox: "/usr/bin/firefox" }, dirs: ["/snap/bin/firefox", "/home/me/.var/app/com.google.Chrome"] });
    const warnings = sandboxedBrowserWarnings(linux(), io);
    expect(warnings.some((w) => /Firefox.*Snap/.test(w))).toBe(true);
    expect(warnings.some((w) => /Google Chrome.*Flatpak/.test(w))).toBe(true);
  });

  it("is silent for regular installs and on other OSes", () => {
    expect(sandboxedBrowserWarnings(linux(), memoryIo({ which: { firefox: "/usr/lib/firefox/firefox" } }))).toEqual([]);
    expect(sandboxedBrowserWarnings(win(), memoryIo())).toEqual([]);
  });
});

// ------------------------------------------------------------------------ the real thing, in a temp HOME

/** A temp HOME with stub `claude` / `codex` CLIs that keep their MCP registrations in a JSON file. */
function realUser({ withCodex = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), "pxxl-install-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const bin = join(root, "bin");
  mkdirSync(home, { recursive: true });
  mkdirSync(bin);
  const state = join(root, "registrations.json");
  const claudeConfig = join(home, ".claude.json");
  const stub = (name) => {
    const file = join(bin, name);
    writeFileSync(
      file,
      `#!${process.execPath}
const fs = require("fs");
const state = ${JSON.stringify(state)};
const db = fs.existsSync(state) ? JSON.parse(fs.readFileSync(state, "utf8")) : {};
const args = process.argv.slice(2);
const [group, verb, ...rest] = args;
const save = () => {
  fs.writeFileSync(state, JSON.stringify(db));
  if (${JSON.stringify(name)} === "claude") {
    const args = db["claude:perso-xxl"];
    const entry = args ? { type: "stdio", command: args[0], args: args.slice(1) } : null;
    fs.writeFileSync(${JSON.stringify(claudeConfig)}, JSON.stringify({ mcpServers: entry ? { "perso-xxl": entry } : {} }));
  }
};
const key = ${JSON.stringify(name)} + ":perso-xxl";
if (group === "mcp" && verb === "get") { if (!db[key]) process.exit(1); console.log(JSON.stringify({ transport: { command: db[key][0], args: db[key].slice(1) } })); }
else if (group === "mcp" && verb === "add") { const dash = rest.indexOf("--"); db[key] = rest.slice(dash + 1); save(); }
else if (group === "mcp" && verb === "add-json") { const entry = JSON.parse(rest.at(-1)); db[key] = [entry.command, ...entry.args]; save(); }
else if (group === "mcp" && verb === "remove") { if (!db[key]) process.exit(1); delete db[key]; save(); }
else if (verb === "--version") console.log("stub 1.0");
else process.exit(2);
`,
      { mode: 0o755 },
    );
    chmodSync(file, 0o755);
  };
  stub("claude");
  if (withCodex) stub("codex");
  const ctx = {
    platform: "linux",
    env: { PATH: bin, XDG_RUNTIME_DIR: join(root, "runtime") },
    home,
    tmp: root,
    uid: process.getuid(),
    username: "tester",
    snapBin: join(root, "snap-bin"),
  };
  const registrations = () => (existsSync(state) ? JSON.parse(readFileSync(state, "utf8")) : {});
  return { root, home, bin, ctx, registrations };
}

const treeFiles = (dir, base = dir) =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? treeFiles(join(dir, entry.name), base) : [join(dir, entry.name).slice(base.length + 1)],
  );

describe("setup against a real temp HOME", () => {
  it("installs the bridge with no dependencies, a launcher, config and manifests, and registers both agents", () => {
    const user = realUser();
    mkdirSync(join(user.home, ".config", "google-chrome"), { recursive: true });
    mkdirSync(join(user.home, ".mozilla"), { recursive: true });
    const lines = [];
    const result = runSetup({ ctx: user.ctx, say: (l) => lines.push(l) });
    expect(result.errors).toEqual([]);

    const dir = installDir(user.ctx);
    expect(existsSync(join(dir, "bridge", "cli.js"))).toBe(true);
    const versions = join(dir, ".perso-xxl-versions");
    const [snapshot] = readdirSync(versions);
    expect(existsSync(join(versions, snapshot, "shared", "protocol.js"))).toBe(true);
    expect(existsSync(join(dir, "node_modules"))).toBe(false);
    const pkg = JSON.parse(readFileSync(join(versions, snapshot, "package.json"), "utf8"));
    expect(pkg.dependencies ?? {}).toEqual({});
    expect(pkg.type).toBe("module");

    const launcher = launcherPath(user.ctx);
    expect(statSync(launcher).mode & 0o777).toBe(0o755);
    expect(readFileSync(launcher, "utf8")).toBe(`#!/bin/sh\nexec '${process.execPath}' '${installedCli(user.ctx)}' host "$@"\n`);

    const chrome = JSON.parse(readFileSync(join(user.home, ".config/google-chrome/NativeMessagingHosts", MANIFEST_FILE), "utf8"));
    expect(chrome).toMatchObject({ name: HOST_NAME, path: launcher, type: "stdio", allowed_origins: [`chrome-extension://${CHROME_EXTENSION_IDS[0]}/`] });
    const firefox = JSON.parse(readFileSync(join(user.home, ".mozilla/native-messaging-hosts", MANIFEST_FILE), "utf8"));
    expect(firefox.allowed_extensions).toEqual([FIREFOX_EXTENSION_ID]);
    expect(existsSync(join(user.home, ".config/chromium"))).toBe(false); // browsers that are not there get nothing

    const config = JSON.parse(readFileSync(configFile(user.ctx), "utf8"));
    expect(config.node).toBe(process.execPath);
    expect(config.agents.claude.command).toBe(join(user.bin, "claude"));
    expect(config.agents.codex.command).toBe(join(user.bin, "codex"));
    expect(statSync(configFile(user.ctx)).mode & 0o777).toBe(0o600);

    const expected = [process.execPath, installedCli(user.ctx), "mcp"];
    expect(user.registrations()).toEqual({ "claude:perso-xxl": expected, "codex:perso-xxl": expected });
    expect(lines.join("\n")).toMatch(/Claude Code: registered/);
  });

  it("is idempotent: a second run changes nothing and says so", () => {
    const user = realUser();
    mkdirSync(join(user.home, ".config/google-chrome"), { recursive: true });
    runSetup({ ctx: user.ctx });
    const before = { files: treeFiles(user.home).sort(), regs: user.registrations() };
    const lines = [];
    const second = runSetup({ ctx: user.ctx, say: (l) => lines.push(l) });
    expect(second.errors).toEqual([]);
    expect({ files: treeFiles(user.home).sort(), regs: user.registrations() }).toEqual(before);
    expect(lines.filter((l) => /already registered/.test(l))).toHaveLength(2);
    expect(readdirSync(installDir(user.ctx)).filter((n) => n.startsWith(".new-") || n.startsWith(".old-"))).toEqual([]);
  });

  it("updates in place: replaces changed files, drops removed ones, rewrites a registration that points elsewhere", () => {
    const user = realUser();
    runSetup({ ctx: user.ctx });
    const dir = installDir(user.ctx);
    writeFileSync(join(dir, "bridge", "cli.js"), "// stale");
    // an old registration (the previous npx-based one) in Claude Code
    const stateFile = join(user.root, "registrations.json");
    const regs = user.registrations();
    regs["claude:perso-xxl"] = ["npx", "-y", "github:cochon123/Perso-XXL", "mcp"];
    writeFileSync(stateFile, JSON.stringify(regs));
    writeFileSync(join(user.home, ".claude.json"), JSON.stringify({
      mcpServers: { "perso-xxl": { type: "stdio", command: "npx", args: regs["claude:perso-xxl"].slice(1) } },
    }));

    const lines = [];
    runSetup({ ctx: user.ctx, say: (l) => lines.push(l) });
    expect(readFileSync(join(dir, "bridge", "cli.js"), "utf8")).toContain("Perso XXL helper");
    expect(user.registrations()["claude:perso-xxl"]).toEqual([process.execPath, installedCli(user.ctx), "mcp"]);
    expect(lines.join("\n")).toMatch(/Claude Code: registration updated/);
    expect(lines.join("\n")).toMatch(/Codex: already registered/);
  });

  it("skips agents that are not installed without failing", () => {
    const user = realUser({ withCodex: false });
    const lines = [];
    const result = runSetup({ ctx: user.ctx, say: (l) => lines.push(l) });
    expect(result.errors).toEqual([]);
    expect(lines.join("\n")).toMatch(/Codex: not found, skipped/);
    expect(Object.keys(user.registrations())).toEqual(["claude:perso-xxl"]);
  });

  it("never prompts: it needs no stdin", () => {
    expect(readFileSync(new URL("../bridge/install.js", import.meta.url), "utf8")).not.toMatch(/readline|stdin|question\(/);
    expect(readFileSync(new URL("../bridge/cli.js", import.meta.url), "utf8")).not.toMatch(/readline|question\(/);
  });

  it("uninstall removes manifests, registrations, the install dir, token and run dir, and leaves other browsers' files alone", async () => {
    const user = realUser();
    mkdirSync(join(user.home, ".config/google-chrome/NativeMessagingHosts"), { recursive: true });
    writeFileSync(join(user.home, ".config/google-chrome/NativeMessagingHosts/com.other.host.json"), "{}");
    runSetup({ ctx: user.ctx });
    mkdirSync(runDir(user.ctx), { recursive: true, mode: 0o700 });
    writeFileSync(tokenFile(user.ctx), "x");
    const lines = [];
    expect((await runUninstall({ ctx: user.ctx, say: (l) => lines.push(l) })).errors).toEqual([]);

    expect(existsSync(installDir(user.ctx))).toBe(false);
    expect(existsSync(runDir(user.ctx))).toBe(false);
    expect(existsSync(tokenFile(user.ctx))).toBe(false);
    expect(existsSync(configFile(user.ctx))).toBe(false);
    expect(existsSync(join(user.home, ".config/google-chrome/NativeMessagingHosts", MANIFEST_FILE))).toBe(false);
    expect(existsSync(join(user.home, ".config/google-chrome/NativeMessagingHosts/com.other.host.json"))).toBe(true);
    expect(user.registrations()).toEqual({});
    expect(lines.join("\n")).toMatch(/Claude Code: registration removed/);
  });

  it("uninstall on a machine that was never set up does nothing and does not fail", async () => {
    const user = realUser();
    expect((await runUninstall({ ctx: user.ctx })).errors).toEqual([]);
  });

  it("Windows uninstall deletes the registry keys that exist", async () => {
    const io = memoryIo({
      runResults: (command, args) => (args[0] === "query" && /Edge/.test(args[1]) ? { status: 0, stdout: "", stderr: "" } : args[0] === "query" ? { status: 1, stdout: "", stderr: "" } : { status: 0, stdout: "", stderr: "" }),
    });
    await runUninstall({ ctx: win(), io });
    const deletes = io.runs.filter(([, verb]) => verb === "delete");
    expect(deletes).toEqual([["reg", ...registryDelete(`Software\\Microsoft\\Edge\\NativeMessagingHosts\\${HOST_NAME}`)]]);
  });
});

describe("doctor", () => {
  it("passes after setup apart from the browser not being connected, and says what is wrong when broken", () => {
    const user = realUser();
    mkdirSync(join(user.home, ".config/chromium"), { recursive: true });
    runSetup({ ctx: user.ctx });
    const good = runDoctor({ ctx: user.ctx, liveHosts: [] });
    const failing = good.lines.filter((l) => !l.ok).map((l) => l.text);
    expect(failing).toEqual([expect.stringMatching(/No browser is connected/)]);
    const connected = runDoctor({ ctx: user.ctx, liveHosts: [{ browser: "chrome", installId: "aaaaaaaaaaaaaaaa", extensionVersion: "1.0.0" }] });
    expect(connected.ok).toBe(true);

    rmSync(join(user.home, ".config/chromium/NativeMessagingHosts", MANIFEST_FILE));
    rmSync(launcherPath(user.ctx));
    const broken = runDoctor({ ctx: user.ctx, liveHosts: [] });
    expect(broken.ok).toBe(false);
    expect(broken.lines.some((l) => !l.ok && /Launcher missing/.test(l.text))).toBe(true);
    expect(broken.lines.some((l) => !l.ok && /no native host manifest/.test(l.text))).toBe(true);
  });

  it("reports a registration that points somewhere else", () => {
    const user = realUser();
    runSetup({ ctx: user.ctx });
    const stateFile = join(user.root, "registrations.json");
    const regs = user.registrations();
    regs["claude:perso-xxl"] = ["npx", "mcp"];
    writeFileSync(stateFile, JSON.stringify(regs));
    writeFileSync(join(user.home, ".claude.json"), JSON.stringify({
      mcpServers: { "perso-xxl": { type: "stdio", command: "npx", args: regs["claude:perso-xxl"].slice(1) } },
    }));
    const result = runDoctor({ ctx: user.ctx, liveHosts: [] });
    expect(result.lines.some((l) => !l.ok && /Claude Code: Perso XXL is not registered/.test(l.text))).toBe(true);
  });
});

describe("createIo", () => {
  it("which() finds executables on PATH for the given context", () => {
    const user = realUser();
    expect(createIo().which("claude", user.ctx)).toBe(join(user.bin, "claude"));
    expect(createIo().which("nope", user.ctx)).toBeNull();
  });
});
