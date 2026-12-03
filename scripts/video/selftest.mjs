#!/usr/bin/env node
// Cheap dry run of the safety pieces, no model and no recording:
//   - the demo server serves only its allowlist (traversal attempts are 404) and binds to 127.0.0.1
//   - setup and Chromium get a temp HOME/XDG_*, with CHROME_CONFIG_HOME removed (read from /proc for the live browser)
//   - the isolation assertion rejects a target under the real HOME
//   - SIGTERM mid-run still deletes the temp profile and home
//   node scripts/video/selftest.mjs
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { redact, redactDeep } from "./lib/redact.mjs";
import { REAL_HOME, assertIsolated, isolatedEnv } from "./lib/isolation.mjs";
import { createSession, startDemoServer } from "./lib/session.mjs";

const ok = (cond, msg) => {
  console.log(`${cond ? "PASS" : "FAIL"} ${msg}`);
  if (!cond) process.exitCode = 1;
};
// node's fetch/URL would normalise dot segments, so send the raw request line
const raw = (port, path) =>
  new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path, method: "GET", setHost: true }, (res) => (res.resume(), resolve(res.statusCode)));
    req.on("error", reject);
    req.end();
  });

if (process.argv[2] === "--hang") {
  // child used for the SIGTERM test
  const s = await createSession();
  console.log(`ROOT ${s.root}`);
  await new Promise(() => {});
}

// 1. demo server
const demo = await startDemoServer();
ok(demo.server.address().address === "127.0.0.1", `demo server bound to ${demo.server.address().address}`);
for (const path of ["/../.env", "/..%2f..%2f.env", "/%2e%2e/%2e%2e/.env", "/.env", "/lumeo.html/../../../../.env", "//etc/passwd", "/package.json", "/capture-panel.mjs"]) {
  ok((await raw(demo.port, path)) === 404, `GET ${path} -> 404`);
}
ok((await raw(demo.port, "/")) === 200, "GET / -> 200");
await demo.close();

// 2. isolation
process.env.PXXL_VIDEO_PRINT_ENV = "1";
const s = await createSession();
const get = (k) => s.browserEnv[k]; // the exact env object handed to spawn() for Chromium (Chromium rewrites its own /proc environ)
console.log("Chromium env:", JSON.stringify(Object.fromEntries(["HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME", "CHROME_CONFIG_HOME"].map((k) => [k, get(k) ?? null]))));
ok(get("HOME") === join(s.root, "home") && get("HOME") !== REAL_HOME, `Chromium HOME = ${get("HOME")}`);
for (const k of ["XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME"]) ok(get(k)?.startsWith(s.root), `Chromium ${k} = ${get(k)}`);
ok(get("CHROME_CONFIG_HOME") === undefined, "Chromium has no CHROME_CONFIG_HOME");
let refused = false;
try {
  assertIsolated(s.root, isolatedEnv(s.root), [join(REAL_HOME, ".config/google-chrome/NativeMessagingHosts")]);
} catch (err) {
  refused = /real HOME|outside the temp root/.test(err.message);
}
ok(refused, "assertIsolated refuses a manifest target under the real HOME");
const root = s.root;
const [c1, c2] = await Promise.allSettled([s.cleanup(), s.cleanup()]); // concurrent double call: both wait for the same deletion
ok(c1.status === "fulfilled" && c2.status === "fulfilled" && !existsSync(root), "two concurrent cleanup() calls both resolve only after the directory is gone");
await s.cleanup();
ok(!existsSync(root), "cleanup deleted the temp profile and home (a later call is harmless)");

// 3. SIGTERM mid-run
const child = spawn(process.execPath, [new URL(import.meta.url).pathname, "--hang"], { stdio: ["ignore", "pipe", "inherit"] });
let childRoot = null;
await new Promise((resolve) => child.stdout.on("data", (d) => (/ROOT (\S+)/.test(String(d)) && (childRoot = /ROOT (\S+)/.exec(String(d))[1], resolve()))));
ok(existsSync(childRoot), `child session running in ${childRoot.replace(tmpdir(), "<tmp>")}`);
child.kill("SIGTERM");
await new Promise((r) => child.on("exit", r));
ok(!existsSync(childRoot), "SIGTERM mid-run still deleted the temp profile and home");

// 4. redaction
const fakeKey = "sk-or-v1-" + "a1b2c3d4".repeat(6);
for (const [label, text] of [["sk-or key", `error: invalid key ${fakeKey} for model`], ["api_key field", 'apiKey: "abcDEF123456xyz"'], ["bearer", "Authorization: Bearer abcdefghijklmnop12345678"], ["hex token", "tok " + "0123456789abcdef".repeat(3)], ["base64 run", "data " + "QUJD".repeat(20)]]) {
  const out = redact(text);
  ok(out.includes("[redacted]") && !/sk-or|abcDEF|abcdefghijklmnop|0123456789abcdef|QUJDQUJD/.test(out), `redact: ${label}`);
}
ok(redact("task-list and disk-usage") === "task-list and disk-usage", "redact leaves ordinary words alone");
ok(JSON.stringify(redactDeep({ a: [{ b: fakeKey }] })).includes("[redacted]"), "redactDeep walks nested values");

// 5. compose refuses broken takes before launching anything
const scratch = mkdtempSync(join(tmpdir(), "pxxl-selftest-work-"));
mkdirSync(join(scratch, "panel", "frames"), { recursive: true });
writeFileSync(join(scratch, "panel", "frames", "index.json"), JSON.stringify({ startedAt: 0, stoppedAt: 1, frames: [] }));
let out = "";
let status = 0;
try {
  execFileSync(process.execPath, [new URL("./compose.mjs", import.meta.url).pathname, "--out", join(scratch, "out")], { env: { ...process.env, PXXL_VIDEO_WORK: scratch }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
} catch (err) {
  status = err.status;
  out = String(err.stderr);
}
ok(status === 1 && /INVALID TAKE \(problem: no recording/.test(out), `compose on a missing take exits 1: ${out.trim().slice(0, 90)}`);
rmSync(join(scratch, "panel"), { recursive: true });
mkdirSync(join(scratch, "problem", "frames"), { recursive: true });
writeFileSync(join(scratch, "problem", "frames", "index.json"), JSON.stringify({ startedAt: 0, stoppedAt: 1, frames: [] }));
try {
  execFileSync(process.execPath, [new URL("./compose.mjs", import.meta.url).pathname, "--out", join(scratch, "out")], { env: { ...process.env, PXXL_VIDEO_WORK: scratch }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
} catch (err) {
  status = err.status;
  out = String(err.stderr);
}
ok(status === 1 && /INVALID TAKE \(problem: the frame index is empty/.test(out), `compose on an empty take exits 1: ${out.trim().slice(0, 90)}`);
ok(!existsSync(join(scratch, "build")) && !existsSync(join(scratch, "out")), "compose created no build or output directories before validating");
rmSync(scratch, { recursive: true, force: true });
