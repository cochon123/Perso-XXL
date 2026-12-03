// Where each browser looks for native messaging host manifests, and what goes in them. Pure functions of a
// context ({platform, env, home}) so every OS can be tested from any OS. See docs/ARCHITECTURE.md ("Install layout").

import { posix, win32 } from "node:path";
import { CHROME_EXTENSION_IDS, FIREFOX_EXTENSION_ID, HOST_NAME } from "../shared/protocol.js";
import { installDir } from "./paths.js";

export const MANIFEST_FILE = `${HOST_NAME}.json`;
const DESCRIPTION = "Perso XXL: lets AI agents on this computer use the Perso XXL browser extension";

/** The manifest object for a browser family. `launcher` must be an absolute path. */
export function hostManifest(family, launcher, { chromeIds = CHROME_EXTENSION_IDS, firefoxId = FIREFOX_EXTENSION_ID } = {}) {
  const base = { name: HOST_NAME, description: DESCRIPTION, path: launcher, type: "stdio" };
  return family === "firefox"
    ? { ...base, allowed_extensions: [firefoxId] }
    : { ...base, allowed_origins: chromeIds.map((id) => `chrome-extension://${id}/`) };
}

/**
 * Chrome-family browsers. `data` is the user-data dir (a path under the home dir on Unix, relative to
 * %LOCALAPPDATA% on Windows); `bins` are executable names that show the browser is installed.
 * `hive` is the registry key (under HKCU\\Software) Windows browsers read.
 */
const CHROME_FAMILY = {
  linux: [
    { id: "chrome", label: "Google Chrome", data: ".config/google-chrome", bins: ["google-chrome", "google-chrome-stable"] },
    { id: "chrome-beta", label: "Google Chrome Beta", data: ".config/google-chrome-beta", bins: ["google-chrome-beta"] },
    { id: "chromium", label: "Chromium", data: ".config/chromium", bins: ["chromium", "chromium-browser"] },
    { id: "brave", label: "Brave", data: ".config/BraveSoftware/Brave-Browser", bins: ["brave-browser", "brave"] },
    { id: "edge", label: "Microsoft Edge", data: ".config/microsoft-edge", bins: ["microsoft-edge", "microsoft-edge-stable"] },
    { id: "vivaldi", label: "Vivaldi", data: ".config/vivaldi", bins: ["vivaldi", "vivaldi-stable"] },
  ],
  darwin: [
    { id: "chrome", label: "Google Chrome", data: "Library/Application Support/Google/Chrome", apps: ["Google Chrome.app"] },
    { id: "chrome-beta", label: "Google Chrome Beta", data: "Library/Application Support/Google/Chrome Beta", apps: ["Google Chrome Beta.app"] },
    { id: "chromium", label: "Chromium", data: "Library/Application Support/Chromium", apps: ["Chromium.app"] },
    { id: "brave", label: "Brave", data: "Library/Application Support/BraveSoftware/Brave-Browser", apps: ["Brave Browser.app"] },
    { id: "edge", label: "Microsoft Edge", data: "Library/Application Support/Microsoft Edge", apps: ["Microsoft Edge.app"] },
    { id: "vivaldi", label: "Vivaldi", data: "Library/Application Support/Vivaldi", apps: ["Vivaldi.app"] },
    { id: "arc", label: "Arc", data: "Library/Application Support/Arc/User Data", apps: ["Arc.app"] },
  ],
  win32: [
    { id: "chrome", label: "Google Chrome", data: "Google\\Chrome\\User Data", hive: "Google\\Chrome" },
    { id: "chromium", label: "Chromium", data: "Chromium\\User Data", hive: "Chromium" },
    { id: "brave", label: "Brave", data: "BraveSoftware\\Brave-Browser\\User Data", hive: "BraveSoftware\\Brave-Browser" },
    { id: "edge", label: "Microsoft Edge", data: "Microsoft\\Edge\\User Data", hive: "Microsoft\\Edge" },
  ],
};

/** Firefox-family browsers, with every directory that browser version may read. */
const FIREFOX_FAMILY = {
  linux: [
    { id: "firefox", label: "Firefox", data: [".mozilla", ".config/mozilla"], bins: ["firefox", "firefox-esr", "firefox-developer-edition"], manifestDirs: [".mozilla/native-messaging-hosts"] },
    { id: "zen", label: "Zen", data: [".zen", ".config/zen"], bins: ["zen", "zen-browser"], manifestDirs: [".mozilla/native-messaging-hosts"] },
    { id: "librewolf", label: "LibreWolf", data: [".librewolf"], bins: ["librewolf"], manifestDirs: [".librewolf/native-messaging-hosts", ".mozilla/native-messaging-hosts"] },
  ],
  darwin: [
    { id: "firefox", label: "Firefox", data: ["Library/Application Support/Firefox"], apps: ["Firefox.app", "Firefox Developer Edition.app"], manifestDirs: ["Library/Application Support/Mozilla/NativeMessagingHosts"] },
    { id: "zen", label: "Zen", data: ["Library/Application Support/zen"], apps: ["Zen.app"], manifestDirs: ["Library/Application Support/Mozilla/NativeMessagingHosts"] },
  ],
  win32: [{ id: "firefox", label: "Firefox / Zen", data: ["..\\..\\Roaming\\Mozilla\\Firefox"], hive: "Mozilla", manifestDirs: [] }],
};

const joinFor = (platform) => (platform === "win32" ? win32.join : posix.join);

/**
 * Everything setup could write for a platform: `[{ id, label, family, dir | registryKey, detect: [paths], bins, apps }]`.
 * `dir` is the manifest directory (Unix); `registryKey` is the key under HKCU (Windows).
 */
export function browserTargets(ctx) {
  const join = joinFor(ctx.platform);
  const base = ctx.platform === "win32" ? ctx.env.LOCALAPPDATA || win32.join(ctx.home, "AppData", "Local") : ctx.home;
  const targets = [];
  for (const b of CHROME_FAMILY[ctx.platform] ?? []) {
    const configHome = ctx.env.CHROME_CONFIG_HOME || ctx.env.XDG_CONFIG_HOME || join(ctx.home, ".config");
    const data = ctx.platform === "linux" ? join(configHome, b.data.slice(".config/".length)) : join(base, b.data);
    targets.push({
      id: b.id,
      label: b.label,
      family: "chrome",
      ...(ctx.platform === "win32"
        ? { registryKey: `Software\\${b.hive}\\NativeMessagingHosts\\${HOST_NAME}` }
        : { dir: join(data, "NativeMessagingHosts") }),
      detect: [data],
      bins: b.bins ?? [],
      apps: b.apps ?? [],
    });
  }
  if (ctx.platform !== "win32" && ctx.env.PERSO_XXL_CHROME_USER_DATA_DIR) {
    const data = ctx.env.PERSO_XXL_CHROME_USER_DATA_DIR;
    if (!posix.isAbsolute(data)) throw new Error("PERSO_XXL_CHROME_USER_DATA_DIR must be an absolute path.");
    targets.push({ id: "custom-chrome", label: "Custom Chromium profile", family: "chrome", dir: join(data, "NativeMessagingHosts"), detect: [data], bins: [], explicit: true });
  }
  for (const b of FIREFOX_FAMILY[ctx.platform] ?? []) {
    const roaming = ctx.env.APPDATA || win32.join(ctx.home, "AppData", "Roaming");
    targets.push({
      id: b.id,
      label: b.label,
      family: "firefox",
      ...(ctx.platform === "win32"
        ? { registryKey: `Software\\${b.hive}\\NativeMessagingHosts\\${HOST_NAME}` }
        : { dirs: b.manifestDirs.map((dir) => join(ctx.home, dir)) }),
      detect: ctx.platform === "win32" ? [win32.join(roaming, "Mozilla", "Firefox")] : b.data.map((dir) => join(ctx.home, dir)),
      bins: b.bins ?? [],
      apps: b.apps ?? [],
    });
  }
  return targets;
}

/** Where the Windows manifests live (the registry points at them). */
export const windowsManifestPath = (family, ctx) =>
  win32.join(installDir(ctx), "native-host", family === "firefox" ? `${HOST_NAME}.firefox.json` : `${HOST_NAME}.chrome.json`);

/** `reg` argument lists that register / unregister a manifest file for a target. */
export const registryAdd = (registryKey, manifestPath) => ["add", `HKCU\\${registryKey}`, "/ve", "/t", "REG_SZ", "/d", manifestPath, "/f"];
export const registryDelete = (registryKey) => ["delete", `HKCU\\${registryKey}`, "/f"];
export const registryQuery = (registryKey) => ["query", `HKCU\\${registryKey}`, "/ve"];
