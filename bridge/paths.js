// Where Perso XXL keeps things on each OS. Every function takes an optional context so tests can pass a fake
// platform/environment. PERSO_XXL_INSTALL_DIR / _CONFIG_DIR / _RUN_DIR override the defaults (tests, odd setups).

import { createHash } from "node:crypto";
import { homedir, tmpdir, userInfo } from "node:os";
import { posix, win32 } from "node:path";

export function defaultContext() {
  let username = "user";
  try {
    username = userInfo().username;
  } catch {}
  return {
    platform: process.platform,
    env: process.env,
    home: homedir(),
    tmp: tmpdir(),
    uid: typeof process.getuid === "function" ? process.getuid() : null,
    username,
  };
}

const pathFor = (platform) => (platform === "win32" ? win32 : posix);

function localAppData(ctx) {
  return ctx.env.LOCALAPPDATA || win32.join(ctx.home, "AppData", "Local");
}

/** Where the bridge is copied to by `setup`, and where the launcher lives. */
export function installDir(ctx = defaultContext()) {
  if (ctx.env.PERSO_XXL_INSTALL_DIR) return ctx.env.PERSO_XXL_INSTALL_DIR;
  if (ctx.platform === "win32") return win32.join(localAppData(ctx), "Perso XXL");
  if (ctx.platform === "darwin") return posix.join(ctx.home, "Library", "Application Support", "Perso XXL");
  return posix.join(ctx.env.XDG_DATA_HOME || posix.join(ctx.home, ".local", "share"), "perso-xxl");
}

/** The per-user token (0600) and `config.json`. */
export function configDir(ctx = defaultContext()) {
  if (ctx.env.PERSO_XXL_CONFIG_DIR) return ctx.env.PERSO_XXL_CONFIG_DIR;
  if (ctx.platform === "win32") return win32.join(localAppData(ctx), "Perso XXL");
  return posix.join(ctx.env.XDG_CONFIG_HOME || posix.join(ctx.home, ".config"), "perso-xxl");
}

export const tokenFile = (ctx) => pathFor(ctx?.platform ?? process.platform).join(configDir(ctx), "token");
export const configFile = (ctx) => pathFor(ctx?.platform ?? process.platform).join(configDir(ctx), "config.json");

/** Where each running host announces itself (a socket per host on Unix, an info file per host on Windows). */
export function runDir(ctx = defaultContext()) {
  if (ctx.env.PERSO_XXL_RUN_DIR) return ctx.env.PERSO_XXL_RUN_DIR;
  if (ctx.platform === "win32") return win32.join(localAppData(ctx), "Perso XXL", "run");
  if (ctx.platform === "darwin") return posix.join(ctx.home, "Library", "Caches", "Perso XXL", "run");
  if (ctx.env.XDG_RUNTIME_DIR) return posix.join(ctx.env.XDG_RUNTIME_DIR, "perso-xxl");
  return posix.join(ctx.home, ".cache", "perso-xxl", "run");
}

export const launcherPath = (ctx = defaultContext()) =>
  ctx.platform === "win32" ? win32.join(installDir(ctx), "bin", "perso-xxl-host.bat") : posix.join(installDir(ctx), "bin", "perso-xxl-host");

export const installedCli = (ctx = defaultContext()) => pathFor(ctx.platform).join(installDir(ctx), "bridge", "cli.js");

/** Short, stable per-user value for pipe names (Windows pipes live in one machine-wide namespace). */
export function userHash(ctx = defaultContext()) {
  return createHash("sha256").update(`${ctx.username}\0${ctx.home}`).digest("hex").slice(0, 12);
}

export const pipeName = (installId, pid, ctx = defaultContext()) => `\\\\.\\pipe\\perso-xxl-${userHash(ctx)}-${installId}-${pid}`;

/** Listening endpoint of a host process, plus where it is announced (`file`). */
export function endpointFor(installId, pid, ctx = defaultContext()) {
  const dir = runDir(ctx);
  if (ctx.platform === "win32") return { path: pipeName(installId, pid, ctx), file: win32.join(dir, `${installId}-${pid}.json`) };
  const file = posix.join(dir, `${installId}-${pid}.sock`);
  return { path: file, file };
}

export const INSTALL_ID_PATTERN = /^[0-9a-f]{16}$/;
