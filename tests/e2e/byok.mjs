#!/usr/bin/env node
// Smoke test of the "bring your own key" agent loop against a real model, without a browser:
// the page tools run on tests/e2e/fixture.html inside happy-dom with the real engine and snapshot.
//
//   OPENROUTER_API_KEY=sk-or-... node tests/e2e/byok.mjs [model] ["prompt"]
//
// Exit code 0 when the agent saved a modification that hides the Shorts shelf and the MrBeast cards.

import { readFile } from "node:fs/promises";
import { Window } from "happy-dom";
import { validateModification } from "../../shared/modification.js";
import { errorResult, textResult, untrusted } from "../../shared/tools.js";
import { runOpenAiAgent } from "../../extension/src/background/agent-openai.js";
import { resolveEndpoint } from "../../extension/src/common/providers.js";
import { createEngine } from "../../extension/src/content/engine.js";
import { findElements, readPage } from "../../extension/src/content/snapshot.js";

const apiKey = process.env.OPENROUTER_API_KEY;
if (!apiKey) {
  console.error("Set OPENROUTER_API_KEY.");
  process.exit(2);
}
const model = process.argv[2] ?? "openai/gpt-6-luna";
const prompt = process.argv[3] ?? "Hide the Shorts shelf and every video from MrBeast.";

const window = new Window({ url: "https://www.youtube.com/" });
const { document } = window;
document.write(await readFile(new URL("./fixture.html", import.meta.url), "utf8"));
const engine = createEngine({ document, window });
const saved = [];

const tools = {
  list_tabs: () => textResult(JSON.stringify([{ id: 1, title: document.title, url: window.location.href, active: true }])),
  read_page: (a) => textResult(untrusted(readPage(document, a))),
  find_elements: (a) => textResult(untrusted(JSON.stringify(findElements(document, a), null, 1))),
  get_user_selection: () => textResult("The user has not picked any elements."),
  screenshot: () => errorResult("Screenshots are not available in this test."),
  preview_modification: (a) => textResult(JSON.stringify(engine.setPreview(a.modification))),
  clear_preview: () => (engine.setPreview(null), textResult("Preview cleared.")),
  save_modification: (a) => {
    const checked = validateModification(a.modification);
    if (!checked.ok) return errorResult(checked.errors.join("\n"));
    saved.push({ ...checked.value, id: `mod_${saved.length}`, enabled: true });
    engine.setPreview(null);
    engine.setModifications(saved);
    return textResult(`Saved as mod_${saved.length - 1}. ${JSON.stringify(engine.report(`mod_${saved.length - 1}`))}`);
  },
  list_modifications: () => textResult(JSON.stringify(saved)),
  set_modification_enabled: () => textResult("ok"),
  delete_modification: () => textResult("ok"),
};

const calls = [];
const started = Date.now();
const answer = await runOpenAiAgent({
  endpoint: resolveEndpoint({ provider: "openrouter", apiKey, model }),
  userText: prompt,
  context: `The user is on ${window.location.href}`,
  callTool: async (name, args) => {
    calls.push(name);
    try {
      return (await tools[name]?.(args ?? {})) ?? errorResult(`Unknown tool ${name}`);
    } catch (err) {
      return errorResult(String(err?.message ?? err));
    }
  },
  emit: () => {},
});

await new Promise((r) => setTimeout(r, 400)); // let the engine's mutation pass settle
const hidden = (el) => el.style.getPropertyValue("display") === "none" || window.getComputedStyle(el).display === "none";
const cards = [...document.querySelectorAll(".video-card")];
const isMrBeast = (card) => card.querySelector(".channel")?.textContent.trim() === "MrBeast";
const shelfHidden = hidden(document.querySelector("#shorts-shelf"));
const beastHidden = cards.filter(isMrBeast).every(hidden);
const othersVisible = cards.filter((c) => !isMrBeast(c)).every((c) => !hidden(c));

console.log(JSON.stringify({ model, seconds: (Date.now() - started) / 1000, calls, saved: saved.map((m) => m.title), answer }, null, 1));
console.log({ shelfHidden, beastHidden, othersVisible });
process.exit(shelfHidden && beastHidden && othersVisible ? 0 : 1);
