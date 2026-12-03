// Content script entry: wires the engine, saved modifications, content tools and the panel frame together.
// Runs at document_start so saved CSS lands before first paint; anything needing <body> waits.

import { scopeMatches, validateModification } from "../../../shared/modification.js";
import { errorResult, textResult, untrusted } from "../../../shared/tools.js";
import { RPC } from "../common/messages.js";
import { createStoreClient, formatErrors } from "../common/storage.js";
import { createEngine } from "./engine.js";
import { nudgeIfPending } from "./script-retry.js";
import { createPanelHost } from "./panel-host.js";
import { describeReport } from "./report-text.js";
import { describeElement, findElements, readPage } from "./snapshot.js";

const URL_POLL_MS = 1000;

// Injected a second time (tab opened before install, then toggled): keep the first instance.
if (!globalThis.__persoXxl) {
  globalThis.__persoXxl = true;
  start();
}

function start() {
  const store = createStoreClient();
  const engine = createEngine({ document, window });
  const domReady =
    document.readyState === "loading"
      ? new Promise((resolve) => document.addEventListener("DOMContentLoaded", resolve, { once: true }))
      : Promise.resolve();

  nudgeIfPending({ storage: chrome.storage.local, send: () => chrome.runtime.sendMessage({ type: RPC.PAGE_LOADED }) });

  const hostname = location.hostname;
  store.list({ host: hostname }).then((mods) => engine.setModifications(mods));
  store.watch((mods) => engine.setModifications(mods), { host: hostname });

  const panel = createPanelHost();

  // A preview belongs to the page it was made on; a page restored from the back/forward cache must not keep it.
  window.addEventListener("pagehide", () => engine.setPreview(null));

  watchUrlChanges(() => {
    engine.refresh();
    panel.refresh();
  });

  const contentTools = {
    read_page: ({ selector, maxChars }) => textResult(untrusted(readPage(document, { selector, maxChars }))),

    find_elements: ({ text, selector, limit }) => {
      const found = findElements(document, { text, selector, limit });
      return textResult(found.length ? untrusted(JSON.stringify(found, null, 2)) : "No matching elements found.");
    },

    get_user_selection: () => {
      const picked = panel.pickedElements();
      if (!picked.length) {
        return textResult('The user has not picked anything. Ask them to press "Pick" in the Perso XXL panel, or describe the element.');
      }
      return textResult(untrusted(JSON.stringify(picked.map((el) => describeElement(el, document)), null, 2)));
    },

    preview_modification: ({ modification }) => {
      if (modification?.javascript != null) return errorResult("JavaScript needs site approval before it can run.");
      const checked = validateModification(modification ?? {});
      if (!checked.ok) return errorResult(`Invalid modification: ${formatErrors(checked.errors)}`);
      if (!scopeMatches(checked.value.scope, location.href)) {
        return errorResult(`This tab (${location.host}${location.pathname}) is outside the modification's scope, so nothing would apply here.`);
      }
      return textResult(describeReport(engine.setPreview(checked.value), checked.warnings));
    },

    clear_preview: () => {
      engine.setPreview(null);
      return textResult("Preview cleared.");
    },
  };

  async function runContentTool({ name, args }) {
    const tool = contentTools[name];
    if (!tool) return errorResult(`This page cannot run "${name}".`);
    try {
      await domReady;
      return tool(args ?? {});
    } catch (error) {
      return errorResult(`${name} failed: ${error?.message ?? error}`);
    }
  }

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message?.type === RPC.CONTENT_TOOL) {
      runContentTool(message).then(sendResponse);
      return true;
    }
    // Show/hide, and what the panel page asked for through the background (picker, close, ready).
    if (message?.type?.startsWith("pxxl:")) {
      // Answer after handling: the panel waits for changes to the picked elements to have been applied.
      domReady.then(() => {
        panel.handle(message);
        sendResponse({ ok: true });
      });
      return true;
    }
    return false;
  });
}

/**
 * Single-page apps change the URL without a load. Content scripts cannot patch history.pushState
 * (isolated world), so listen to the Navigation API where it exists and poll as a fallback.
 */
function watchUrlChanges(onChange) {
  let last = location.href;
  const check = () => {
    if (location.href === last) return;
    last = location.href;
    onChange();
  };
  window.navigation?.addEventListener("navigatesuccess", check);
  window.addEventListener("popstate", check);
  window.addEventListener("hashchange", check);
  setInterval(check, URL_POLL_MS);
}
