// Bundles the extension into dist/chrome and dist/firefox. `--zip` also writes store zips.

import { build } from "esbuild";
import { execFileSync } from "node:child_process";
import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const src = path.join(root, "extension");
const dist = path.join(root, "dist");
const wantZip = process.argv.includes("--zip");

const readJson = async (file) => JSON.parse(await readFile(file, "utf8"));
const { version } = await readJson(path.join(root, "package.json"));

const FIREFOX_ID = "perso-xxl@cochon123.github.io";

/** Derive each browser's manifest from the Chrome-flavoured base. */
function manifestFor(target, base) {
  const manifest = { ...base, version };
  if (target === "firefox") {
    delete manifest.minimum_chrome_version;
    manifest.optional_permissions = ["userScripts"];
    manifest.background = { scripts: [base.background.service_worker] };
    // `key` pins Chrome's extension id; Firefox's id is browser_specific_settings below.
    delete manifest.key;
    manifest.browser_specific_settings = {
      gecko: {
        id: FIREFOX_ID,
        strict_min_version: "140.0",
        // The extension itself collects nothing. In API-key mode the user's chosen provider receives page
        // text, screenshots and tab addresses, so those are declared as optional (asked for in settings).
        data_collection_permissions: { required: ["none"], optional: ["websiteContent", "browsingActivity"] },
      },
    };
  } else {
    manifest.permissions = [...base.permissions, "userScripts"];
  }
  return manifest;
}

async function buildTarget(target, base) {
  const out = path.join(dist, target);
  await rm(out, { recursive: true, force: true });
  await mkdir(path.join(out, "options"), { recursive: true });
  await mkdir(path.join(out, "panel"), { recursive: true });

  await build({
    entryPoints: {
      background: path.join(src, "src/background/index.js"),
      content: path.join(src, "src/content/index.js"),
      "options/options": path.join(src, "src/options/options.js"),
      "panel/panel": path.join(src, "src/panel/panel.js"),
      "scripts/approval": path.join(src, "src/scripts/approval.js"),
    },
    outdir: out,
    bundle: true,
    format: "iife",
    target: target === "firefox" ? "firefox128" : "chrome120",
    loader: { ".css": "text" },
    legalComments: "none",
    logLevel: "warning",
  });

  await cp(path.join(src, "assets"), path.join(out, "assets"), { recursive: true });
  for (const file of ["options.html", "options.css"]) {
    await cp(path.join(src, "src/options", file), path.join(out, "options", file));
  }
  for (const file of ["panel.html", "panel.css"]) {
    await cp(path.join(src, "src/panel", file), path.join(out, "panel", file));
  }
  await cp(path.join(src, "src/scripts/approval.html"), path.join(out, "scripts/approval.html"));
  await writeFile(path.join(out, "manifest.json"), `${JSON.stringify(manifestFor(target, base), null, 2)}\n`);
  return out;
}

function zipDirectory(dir, zipPath) {
  try {
    execFileSync("zip", ["-r", "-X", "-q", zipPath, "."], { cwd: dir });
  } catch (error) {
    throw new Error(`Could not create ${zipPath}: ${error.code === "ENOENT" ? "the `zip` command is not installed" : error.message}`);
  }
}

const base = await readJson(path.join(src, "manifest.json"));
await mkdir(dist, { recursive: true });
for (const target of ["chrome", "firefox"]) {
  const out = await buildTarget(target, base);
  console.log(`built ${path.relative(root, out)}`);
  if (wantZip) {
    const zipPath = path.join(dist, `perso-xxl-${target}-${version}.zip`);
    await rm(zipPath, { force: true });
    zipDirectory(out, zipPath);
    console.log(`zipped ${path.relative(root, zipPath)}`);
  }
}
