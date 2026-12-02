// ~/.config/perso-xxl/config.json: what `setup` recorded for the native host, which the browser starts with a
// minimal environment (so `claude` / `codex` may not be on its PATH).

import { readFileSync } from "node:fs";
import { configFile, defaultContext } from "./paths.js";

/** `{ version, node, agents: { claude?: {command, args}, codex?: {...} } }`; a missing or broken file means `{}`. */
export function readConfig(ctx = defaultContext(), readText = (file) => readFileSync(file, "utf8")) {
  try {
    const config = JSON.parse(readText(configFile(ctx)));
    return config && typeof config === "object" ? config : {};
  } catch {
    return {};
  }
}
