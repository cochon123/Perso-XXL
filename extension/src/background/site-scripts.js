import { parse } from "acorn";

export const SCRIPT_APPROVAL_PAGE = "scripts/approval.html";
export const SCRIPT_SETTINGS_PAGE = "options/options.html";

const SETTINGS_KEY = "javascriptPermissions";
const APPROVAL_MS = 50_000;
const MAX_SCRIPT_CHARS = 20_000;
const WORLD = "perso-xxl";
const WORLD_CSP = "default-src 'none'; connect-src 'none'; script-src 'none'";
const DECISIONS = new Set(["once", "always", "deny", "never"]);

function siteOf(url) {
  try {
    const parsed = new URL(url);
    if (parsed.protocol === "https:" || parsed.protocol === "http:") return parsed;
  } catch {}
  return null;
}

export function validateScript(input, url) {
  const site = siteOf(url);
  if (!site) throw new Error("Open the website you want to change first.");
  const title = typeof input.title === "string" ? input.title.trim() : "";
  if (!title || title.length > 80) throw new Error("Give the change a title of 1–80 characters.");
  const description = typeof input.description === "string" ? input.description.trim() : "";
  if (!description || description.length > 500) throw new Error("Describe the behavior and what site data it uses in 1–500 characters.");
  const javascript = input.javascript;
  if (typeof javascript !== "string" || !javascript.trim() || javascript.length > MAX_SCRIPT_CHARS) {
    throw new Error(`Provide JavaScript of 1–${MAX_SCRIPT_CHARS} characters.`);
  }
  try {
    parse(javascript, { ecmaVersion: "latest", sourceType: "script" });
  } catch (error) {
    throw new Error(`Invalid JavaScript: ${error.message}`);
  }
  return { title, request: description, javascript, scope: { host: site.hostname, origin: site.origin } };
}

// This function is serialized into the user-script world. Firefox can still allow
// same-origin fetches with the world CSP, so disable common network APIs in that realm too.
function blockDirectNetwork() {
  const deny = () => { throw new Error("Perso XXL user scripts cannot use direct network APIs."); };
  const fetchDenied = () => Promise.reject(new Error("Perso XXL user scripts cannot use fetch."));
  const disable = (object, name, value) => {
    if (name in object && Object.getOwnPropertyDescriptor(object, name)?.configurable !== false) {
      Object.defineProperty(object, name, { value, configurable: false, writable: false });
    }
  };
  const constructors = ["XMLHttpRequest", "WebSocket", "EventSource", "WebTransport", "RTCPeerConnection", "webkitRTCPeerConnection"];
  for (const context of new Set([globalThis, window, document.defaultView])) {
    disable(context, "fetch", fetchDenied);
    for (const name of constructors) disable(context, name, deny);
    disable(context.navigator, "sendBeacon", () => false);
  }
}

function sourceFor(script) {
  // The source was parsed as a complete script, so it cannot close this enclosing function.
  // Keep the origin guard outside the script's lexical scope, including on browsers without document IDs.
  return `if (globalThis.location.origin === ${JSON.stringify(script.scope.origin)}) {
  (${blockDirectNetwork.toString()})();
  (function () {
${script.javascript}
})();
}`;
}

export function createSiteScripts({ browser, store, area = browser.storage.local, approvalMs = APPROVAL_MS }) {
  let prompt = null;
  let settingsWrites = Promise.resolve();

  function api() {
    try {
      const api = browser.userScripts;
      return typeof api?.execute === "function" && typeof api.configureWorld === "function" ? api : null;
    } catch {
      return null;
    }
  }

  async function settings() {
    const stored = (await area.get(SETTINGS_KEY))[SETTINGS_KEY];
    return { enabled: stored?.enabled === true, sites: stored?.sites ?? {} };
  }

  function updateSettings(update) {
    const write = settingsWrites.then(async () => {
      const current = await settings();
      update(current);
      await area.set({ [SETTINGS_KEY]: current });
      return current;
    });
    settingsWrites = write.catch(() => {});
    return write;
  }

  const belongsToOptions = (sender) =>
    sender.id === browser.runtime.id && sender.url === browser.runtime.getURL(SCRIPT_SETTINGS_PAGE) && sender.frameId === 0;

  async function settingsMessage(message, sender) {
    if (!belongsToOptions(sender)) throw new Error("Open Perso XXL settings to manage script permissions.");
    switch (message.action) {
      case "enable":
        await updateSettings((current) => { current.enabled = message.enabled === true; });
        if (!message.enabled) prompt?.finish("deny");
        break;
      case "forget":
        if (siteOf(message.origin)?.origin !== message.origin) throw new Error("Invalid site.");
        await updateSettings((current) => { delete current.sites[message.origin]; });
        break;
      case "status":
        break;
      default:
        throw new Error("Unknown script setting.");
    }
    return { ...(await settings()), available: Boolean(api()) };
  }

  function ask(script, signal) {
    if (prompt) throw new Error("A JavaScript request is already open in the browser.");
    if (signal?.aborted) return Promise.resolve("deny");
    return new Promise((resolve) => {
      const url = browser.runtime.getURL(`${SCRIPT_APPROVAL_PAGE}?request=${crypto.randomUUID()}`);
      const request = { url, script, windowId: null, finish };
      const abort = () => finish("deny");
      const timeout = setTimeout(abort, approvalMs);
      function closeWindow() {
        if (request.windowId !== null) browser.windows.remove(request.windowId).catch(() => {});
      }
      function finish(decision) {
        if (prompt !== request) return;
        prompt = null;
        signal?.removeEventListener("abort", abort);
        clearTimeout(timeout);
        closeWindow();
        resolve(decision);
      }
      prompt = request;
      signal?.addEventListener("abort", abort, { once: true });
      browser.windows.create({ url, type: "popup", focused: true, width: 580, height: 640 }).then(
        (window) => {
          request.windowId = window.id;
          if (prompt !== request) closeWindow();
        },
        abort,
      );
    });
  }

  function approvalMessage(message, sender) {
    const current = prompt;
    if (!current || sender.id !== browser.runtime.id || sender.url !== current.url || sender.frameId !== 0 ||
        (current.windowId !== null && sender.tab?.windowId !== current.windowId)) {
      throw new Error("This JavaScript request is no longer open.");
    }
    if (message.action === "read") return current.script;
    if (message.action !== "decide" || !DECISIONS.has(message.decision)) throw new Error("Invalid approval option.");
    current.finish(message.decision);
    return true;
  }

  browser.windows.onRemoved.addListener((id) => {
    if (prompt?.windowId === id) prompt.finish("deny");
  });

  async function save({ tab, id, signal, ...input }) {
    if (!(await settings()).enabled) throw new Error("JavaScript is off. Ask the user to enable it in Perso XXL settings.");
    if (!api()) throw new Error("This browser has not allowed user scripts. See JavaScript in Perso XXL settings.");
    const script = validateScript(input, tab.url);
    if (id) {
      const old = await store.get(id);
      if (!old?.javascript || old.scope.origin !== script.scope.origin) throw new Error("No saved JavaScript change with that ID on this site.");
    }
    const origin = script.scope.origin;
    if (signal?.aborted) throw new Error("JavaScript request cancelled.");
    const config = await settings();
    if (!config.enabled) throw new Error("JavaScript was turned off.");
    const policy = config.sites[origin];
    if (policy === "never") throw new Error("The user declined JavaScript for this site.");
    const decision = policy === "always" ? "always" : await ask(script, signal);
    if (decision === "never") {
      await updateSettings((current) => { current.sites[origin] = "never"; });
    }
    if (decision === "never" || decision === "deny" || signal?.aborted) throw new Error("JavaScript was not approved.");
    const current = await browser.tabs.get(tab.id).catch(() => null);
    if (siteOf(current?.url)?.origin !== origin) throw new Error("The tab left this site before approval. Ask again on the correct tab.");
    const latest = await settings();
    if (!latest.enabled || latest.sites[origin] === "never" || signal?.aborted || !api() ||
        (policy === "always" && latest.sites[origin] !== "always")) throw new Error("JavaScript permission changed. Ask again.");
    const saved = await store.saveScript(script, id);
    if (decision === "always" && policy !== "always") {
      await updateSettings((current) => { current.sites[origin] = "always"; });
    }
    return saved;
  }

  async function runForDocument(sender) {
    const site = siteOf(sender.url);
    if (!site || sender.id !== browser.runtime.id || sender.frameId !== 0 || !Number.isInteger(sender.tab?.id)) return;
    if (!(await settings()).enabled) return;
    const apiForPage = api();
    if (!apiForPage) return;
    const mods = await store.list({ host: site.hostname });
    const scripts = mods.filter((mod) => mod.enabled && mod.javascript && mod.scope.origin === site.origin);
    if (!scripts.length) return;
    await apiForPage.configureWorld({ worldId: WORLD, csp: WORLD_CSP, messaging: false });
    const target = { tabId: sender.tab.id, ...(sender.documentId ? { documentIds: [sender.documentId] } : { frameIds: [0] }) };
    for (const mod of scripts) {
      const latest = await store.get(mod.id);
      if (!latest?.enabled || latest.javascript !== mod.javascript || latest.scope.origin !== site.origin || !(await settings()).enabled) continue;
      try {
        const script = validateScript({ title: mod.title, description: mod.request, javascript: mod.javascript }, site.href);
        await apiForPage.execute({ world: "USER_SCRIPT", worldId: WORLD, target, js: [{ code: sourceFor(script) }] });
      } catch (error) {
        console.warn(`Perso XXL could not run "${mod.title}":`, error.message);
      }
    }
  }

  return { save, runForDocument, settingsMessage, approvalMessage };
}
