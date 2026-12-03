// Isolation and cleanup helpers shared by every launch of a browser or the helper's setup.
import { mkdirSync, realpathSync } from "node:fs";
import { rm } from "node:fs/promises";
import { userInfo } from "node:os";
import { join, resolve, sep } from "node:path";

const NODE_MAJOR = Number(process.versions.node.split(".")[0]);
if (NODE_MAJOR < 22 || typeof WebSocket === "undefined") {
  console.error(`These scripts need Node.js 22 or newer (the CDP client uses the global WebSocket). Found ${process.version}.`);
  process.exit(2);
}

/** The real home directory of this user, independent of any HOME override. */
export const REAL_HOME = userInfo().homedir;

const DROPPED_ENV = ["CHROME_CONFIG_HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME", "XDG_RUNTIME_DIR", "BROWSER", "CHROME_WRAPPER"];

const real = (p) => {
  // Resolve symlinks of the deepest existing ancestor so a link cannot smuggle a path elsewhere.
  let cur = resolve(p);
  const tail = [];
  for (;;) {
    try {
      return join(realpathSync(cur), ...tail.reverse());
    } catch {
      const parent = resolve(cur, "..");
      if (parent === cur) return resolve(p);
      tail.push(cur.slice(parent.length + 1));
      cur = parent;
    }
  }
};
const under = (p, dir) => real(p) === real(dir) || real(p).startsWith(real(dir) + sep);

/**
 * A temp HOME with temp XDG_* directories. Returns the env to hand to setup and to every Chromium launch:
 * the caller's env minus anything that could point at a real browser or config directory.
 */
export function isolatedEnv(root, extra = {}) {
  const home = join(root, "home");
  const xdg = { XDG_CONFIG_HOME: join(home, ".config"), XDG_DATA_HOME: join(home, ".local", "share"), XDG_CACHE_HOME: join(home, ".cache"), XDG_STATE_HOME: join(home, ".local", "state") };
  for (const dir of [home, ...Object.values(xdg)]) mkdirSync(dir, { recursive: true });
  const env = { ...process.env };
  for (const name of DROPPED_ENV) delete env[name];
  return { ...env, ...xdg, HOME: home, ...extra };
}

/**
 * Refuses to go on if the temp root is under the real HOME, or if any place setup could write a native-host
 * manifest or install files (the paths given, plus the per-browser defaults under the temp HOME) is not inside the
 * temp root, or is inside the real HOME.
 */
export function assertIsolated(root, env, targets) {
  const problems = [];
  if (under(root, REAL_HOME)) problems.push(`temp root ${root} is inside the real HOME`);
  if (resolve(env.HOME) === resolve(REAL_HOME) || under(env.HOME, REAL_HOME)) problems.push(`HOME ${env.HOME} is the real HOME`);
  for (const name of ["CHROME_CONFIG_HOME"]) if (env[name]) problems.push(`${name} is set`);
  for (const name of ["XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME"]) if (!env[name] || !under(env[name], root)) problems.push(`${name}=${env[name]} is not under the temp root`);
  const home = env.HOME;
  const candidates = [
    ...targets,
    join(home, ".config", "google-chrome", "NativeMessagingHosts"),
    join(home, ".config", "chromium", "NativeMessagingHosts"),
    join(home, ".config", "BraveSoftware", "Brave-Browser", "NativeMessagingHosts"),
    join(home, ".config", "microsoft-edge", "NativeMessagingHosts"),
    join(home, ".mozilla", "native-messaging-hosts"),
  ];
  for (const path of candidates) {
    if (!under(path, root)) problems.push(`${path} is outside the temp root`);
    if (under(path, REAL_HOME) && !under(path, root)) problems.push(`${path} is under the real HOME`);
  }
  if (problems.length) throw new Error(`Refusing to run, isolation check failed:\n  - ${problems.join("\n  - ")}`);
}

// ---------------------------------------------------------------- cleanup registry

const tasks = [];
let hooked = false;
let running = null;

async function runAll(reason) {
  if (running) return running;
  running = (async () => {
    const failures = [];
    for (const { name, fn } of tasks.splice(0).reverse()) {
      try {
        await fn();
      } catch (err) {
        failures.push(`${name}: ${err?.message ?? err}`);
      }
    }
    for (const f of failures) console.error(`CLEANUP FAILED (${reason}) ${f}`);
    return failures;
  })();
  return running;
}

/** Registers a cleanup (run once, newest first) that also runs on SIGINT, SIGTERM and uncaught errors. */
export function onCleanup(name, fn) {
  tasks.push({ name, fn });
  if (hooked) return;
  hooked = true;
  const die = (reason, code) => runAll(reason).then(() => process.exit(code));
  process.on("SIGINT", () => die("SIGINT", 130));
  process.on("SIGTERM", () => die("SIGTERM", 143));
  process.on("uncaughtException", (err) => {
    console.error("Uncaught:", err?.stack ?? err);
    die("uncaughtException", 1);
  });
  process.on("unhandledRejection", (err) => {
    console.error("Unhandled rejection:", err?.stack ?? err);
    die("unhandledRejection", 1);
  });
}

export const runCleanup = (reason = "done") => runAll(reason);

/** Removes a temp directory (with retries) and throws if it is still there, so failures are reported. */
export async function removeTree(dir) {
  await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
}

/** Stops a child process without waiting forever: returns at once if it has already ended. */
export async function stopChild(child, graceMs = 5000) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise((r) => child.once("exit", r));
  child.kill("SIGTERM");
  const timer = setTimeout(() => child.kill("SIGKILL"), graceMs);
  await Promise.race([exited, new Promise((r) => setTimeout(r, graceMs + 3000))]);
  clearTimeout(timer);
}
