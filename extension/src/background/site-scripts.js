import { parse } from "acorn";
import { isModificationId } from "../../../shared/modification.js";

export const SCRIPT_APPROVAL_PAGE = "scripts/approval.html";
export const SCRIPT_SETTINGS_PAGE = "options/options.html";

const SETTINGS_KEY = "javascriptPermissions";
const APPROVAL_MS = 50_000;
const MAX_SCRIPT_CHARS = 20_000;
const WORLD_PREFIX = "perso-xxl-";
const TAB_LOOKUP_MS = 3000;
const SYNC_KEY = "javascriptSync";
const WORLD_CSP = "default-src 'none'; connect-src 'none'; script-src 'none'";
const REGISTRATION_PREFIX = "pxxl-script-";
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
  // A hashbang is valid at the start of a program but not inside the function the script is wrapped in.
  if (javascript.startsWith("#!")) throw new Error("Invalid JavaScript: remove the leading #! line.");
  const script = { title, request: description, javascript, scope: { host: site.hostname, origin: site.origin } };
  try {
    parse(javascript, { ecmaVersion: "latest", sourceType: "script" });
    // What the browser will actually run must parse too, so nobody approves a script that cannot start.
    parse(sourceFor(script), { ecmaVersion: "latest", sourceType: "script" });
  } catch (error) {
    throw new Error(`Invalid JavaScript: ${error.message}`);
  }
  return script;
}

/**
 * The match pattern for exactly one origin: scheme, host and port, no subdomains. Firefox does not match a URL
 * against a pattern that names a port, so there the pattern stops at the host; the origin check at the top of the
 * injected source (see sourceFor) is what keeps other ports out.
 */
function matchPatternFor(origin, { withPort = true } = {}) {
  const { protocol, hostname, port } = new URL(origin);
  return `${protocol}//${hostname}${withPort && port ? `:${port}` : ""}/*`;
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

export function sourceFor(script) {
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
  // Policy changes and the commit of an approved script share this one queue, so they cannot interleave.
  let serial = Promise.resolve();
  const exclusive = (task) => {
    const run = serial.then(task);
    serial = run.catch(() => {});
    return run;
  };
  // Registrations in the browser follow storage through `sync`, one change at a time.
  let syncing = Promise.resolve();

  function api() {
    try {
      const api = browser.userScripts;
      const needed = ["register", "update", "unregister", "getScripts", "configureWorld"];
      return needed.every((name) => typeof api?.[name] === "function") ? api : null;
    } catch {
      return null;
    }
  }

  async function settings() {
    const stored = (await area.get(SETTINGS_KEY))[SETTINGS_KEY];
    return { enabled: stored?.enabled === true, sites: stored?.sites ?? {} };
  }

  async function writeSettings(update) {
    const current = await settings();
    update(current);
    await area.set({ [SETTINGS_KEY]: current });
    return current;
  }

  /** Queued settings change; the registrations are brought in line before it reports success. */
  const updateSettings = (update) =>
    exclusive(async () => {
      await markDirty();
      const current = await writeSettings(update);
      await sync();
      return current;
    });

  // "Dirty" means the browser's registrations may differ from storage: registration intent changed (save, enable,
  // disable, delete, global toggle, site policy) and no reconcile against the real registrations has succeeded since.
  // It is persisted before the change is made, so a restarted background, or one that cannot reach the API at all,
  // still knows revocations are owed. Only a successful reconcile clears it.
  let state; // { dirty, message }
  let generation = 0;
  async function load() {
    if (state === undefined) {
      const stored = (await area.get(SYNC_KEY))[SYNC_KEY];
      state = { dirty: Boolean(stored?.dirty ?? stored?.pending), message: stored?.message ?? "" };
    }
    return state;
  }
  async function saveState(next) {
    state = next;
    await area.set({ [SYNC_KEY]: { dirty: next.dirty, pending: next.dirty, message: next.message } });
  }
  async function markDirty() {
    generation += 1;
    const current = await load();
    if (!current.dirty) await saveState({ dirty: true, message: current.message });
  }

  // Retries are coalesced into one, and back off exponentially (capped) while the browser keeps refusing.
  const RETRY_BASE_MS = 1000;
  const RETRY_CAP_MS = 30_000;
  let failures = 0;
  let notBefore = 0;
  let retryTimer = null;
  let retrying = null;

  /**
   * Makes the browser's registered user scripts match storage: one registration per enabled JavaScript change
   * (only while JavaScript is on), each in a world of its own, none for anything else. Store writes that change
   * the scripts await it, so "disabled" or "deleted" is true in the browser before they report success.
   *
   * It never rejects: when the browser refuses (for example Chrome's "Allow user scripts" is off, which rejects
   * `getScripts`) or offers no API at all, the state stays dirty, is shown to the user and is retried by `retry()`.
   * A registration that could not be removed stays live until then. Resolves `{ ok, message }`.
   * With `onlyIfDirty`, the dirty check happens at the front of the queue.
   */
  function sync({ onlyIfDirty = false } = {}) {
    const run = syncing.then(async () => {
      if (onlyIfDirty && !(await load()).dirty) return { ok: true };
      const started = generation;
      try {
        if (!api()) {
          // Without the API there is nothing to reconcile, unless a revocation is still owed: then say so.
          if (!(await load()).dirty) return { ok: true };
          throw new Error("The browser has not allowed user scripts, so changes cannot be applied yet.");
        }
        await reconcile();
        failures = 0;
        notBefore = 0;
        // A change made while this ran is reconciled by its own queued sync, so it stays dirty until then.
        if (generation === started) await saveState({ dirty: false, message: "" });
        return { ok: true };
      } catch (error) {
        const message = error?.message ?? String(error);
        console.warn("Perso XXL could not update user scripts:", message);
        failures += 1;
        notBefore = Date.now() + Math.min(RETRY_CAP_MS, RETRY_BASE_MS * 2 ** (failures - 1));
        await saveState({ dirty: true, message }).catch(() => {});
        return { ok: false, message };
      }
    });
    syncing = run;
    return run;
  }

  /**
   * Called on every background wake-up and page load. Does nothing unless a reconcile is owed; at most one retry
   * runs or waits at a time, and a retry that comes too soon is deferred to the end of the backoff.
   */
  function retry() {
    if (retrying) return retrying;
    const wait = notBefore - Date.now();
    if (wait > 0) {
      if (!retryTimer) {
        retryTimer = setTimeout(() => {
          retryTimer = null;
          retry();
        }, wait);
      }
      return Promise.resolve({ ok: false, deferred: true });
    }
    retrying = sync({ onlyIfDirty: true }).finally(() => { retrying = null; });
    return retrying;
  }

  /** What the user should be told: whether the browser has applied every change yet. Never syncs. */
  async function syncStatus() {
    const current = await load();
    return current.dirty ? { pending: true, message: current.message } : { pending: false };
  }

  async function reconcile() {
    const userScripts = api();
    const config = await settings();
    const wanted = new Map();
    if (config.enabled) {
      for (const mod of await store.list()) {
        if (!mod.enabled || typeof mod.javascript !== "string" || !isModificationId(mod.id)) continue;
        try {
          const script = validateScript({ title: mod.title, description: mod.request, javascript: mod.javascript }, mod.scope?.origin);
          if (script.scope.origin !== mod.scope.origin) continue;
          wanted.set(REGISTRATION_PREFIX + mod.id, {
            id: REGISTRATION_PREFIX + mod.id,
            matches: [matchPatternFor(script.scope.origin, { withPort: !browser.runtime.getBrowserInfo })],
            js: [{ code: sourceFor(script) }],
            runAt: "document_idle",
            allFrames: false,
            world: "USER_SCRIPT",
            worldId: WORLD_PREFIX + mod.id,
          });
        } catch (error) {
          console.warn(`Perso XXL will not run "${mod.title}":`, error.message);
        }
      }
    }
    const ours = async () => (await userScripts.getScripts()).filter((script) => script.id?.startsWith(REGISTRATION_PREFIX));
    const existing = new Set((await ours()).map((script) => script.id));
    const stale = [...existing].filter((id) => !wanted.has(id));
    const problems = [];
    const attempt = async (task) => {
      try {
        await task();
        return true;
      } catch (error) {
        problems.push(error);
        return false;
      }
    };
    // Removals first: the guarantee that matters is that nothing disabled or deleted starts again. They never
    // wait for, or depend on, anything that adds code.
    if (stale.length) await attempt(() => userScripts.unregister({ ids: stale }));
    // Code is only added or changed in a world that was configured successfully (messaging off, restrictive CSP).
    const ready = [];
    for (const script of wanted.values()) {
      if (await attempt(() => userScripts.configureWorld({ worldId: script.worldId, csp: WORLD_CSP, messaging: false }))) ready.push(script);
    }
    const changed = ready.filter((script) => existing.has(script.id));
    const fresh = ready.filter((script) => !existing.has(script.id));
    if (changed.length) await attempt(() => userScripts.update(changed));
    if (fresh.length) await attempt(() => userScripts.register(fresh));
    // Worlds are only reset when no registration that really exists uses them: a removal that failed leaves its
    // script live, and that script must keep its restrictive CSP and messaging-off configuration.
    let after = null;
    try {
      after = await ours();
      const inUse = new Set(after.map((script) => script.worldId));
      for (const { worldId } of (await userScripts.getWorldConfigurations?.()) ?? []) {
        if (worldId?.startsWith(WORLD_PREFIX) && !inUse.has(worldId)) await userScripts.resetWorldConfiguration(worldId);
      }
    } catch (error) {
      // If the registrations cannot be read, nothing is reset and the state stays dirty.
      if (!after) problems.push(error);
    }
    // What is actually registered must now be exactly what is wanted; anything else is not repaired yet.
    if (after?.some((script) => !wanted.has(script.id)) && !problems.length) problems.push(new Error("a script that should be removed is still registered"));
    if (problems.length) throw new Error(`The browser did not accept the change to user scripts: ${problems[0].message}`);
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
      case "retry":
        // The browser's own switch for user scripts may have changed since the last write.
        await retry();
        break;
      default:
        throw new Error("Unknown script setting.");
    }
    return { ...(await settings()), available: Boolean(api()), sync: await syncStatus() };
  }

  /**
   * Opens the approval window. Resolves `{ decision, release }` and keeps holding the one prompt slot until
   * `release()`, so no second prompt can record a decision while this one is still being committed.
   */
  function ask(script, signal) {
    if (prompt) throw new Error("A JavaScript request is already open in the browser.");
    const request = { url: null, script, windowId: null, decided: false, finish: () => {} };
    const release = () => {
      if (prompt === request) prompt = null;
    };
    prompt = request;
    if (signal?.aborted) {
      request.decided = true;
      return Promise.resolve({ decision: "deny", release });
    }
    return new Promise((resolve) => {
      request.url = browser.runtime.getURL(`${SCRIPT_APPROVAL_PAGE}?request=${crypto.randomUUID()}`);
      const abort = () => finish("deny");
      const timeout = setTimeout(abort, approvalMs);
      function closeWindow() {
        if (request.windowId !== null) browser.windows.remove(request.windowId).catch(() => {});
      }
      function finish(decision) {
        if (prompt !== request || request.decided) return;
        request.decided = true;
        signal?.removeEventListener("abort", abort);
        clearTimeout(timeout);
        closeWindow();
        resolve({ decision, release });
      }
      request.finish = finish;
      signal?.addEventListener("abort", abort, { once: true });
      browser.windows.create({ url: request.url, type: "popup", focused: true, width: 580, height: 640 }).then(
        (window) => {
          request.windowId = window.id;
          if (request.decided) closeWindow();
        },
        abort,
      );
    });
  }

  function approvalMessage(message, sender) {
    const current = prompt;
    if (!current || current.decided || sender.id !== browser.runtime.id || sender.url !== current.url || sender.frameId !== 0 ||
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
    const origin = script.scope.origin;
    // A new script has no id. Anything else must be a real id of a JavaScript change of this site (storage checks again).
    if (id !== undefined) {
      if (!isModificationId(id)) throw new Error("That is not a valid modification ID.");
      const old = await store.get(id);
      if (!old?.javascript || old.scope?.origin !== origin) throw new Error("No saved JavaScript change with that ID on this site.");
    }
    if (signal?.aborted) throw new Error("JavaScript request cancelled.");
    const config = await settings();
    if (!config.enabled) throw new Error("JavaScript was turned off.");
    const policy = config.sites[origin];
    if (policy === "never") throw new Error("The user declined JavaScript for this site.");
    let release = () => {};
    try {
      let decision = "always";
      if (policy !== "always") {
        ({ decision, release } = await ask(script, signal));
        if (decision === "never") await updateSettings((current) => { current.sites[origin] = "never"; });
      }
      if (decision === "never" || decision === "deny" || signal?.aborted) throw new Error("JavaScript was not approved.");
      // Commit in the queue that serializes policy changes: recheck everything, write the script, then the policy.
      return await exclusive(async () => {
        const stillAllowed = (latest) =>
          latest.enabled && latest.sites[origin] !== "never" && !signal?.aborted && api() &&
          !(policy === "always" && latest.sites[origin] !== "always");
        if (!stillAllowed(await settings())) throw new Error("JavaScript permission changed. Ask again.");
        // Runs inside the storage write, right before it. Everything it awaits comes first and everything it
        // checks is synchronous at the end, so nothing can interleave between its last check and the write
        // starting: that is the point of no return. A cancellation arriving later cannot stop the save.
        const precommit = async () => {
          const latest = await settings();
          // The tab lookup is the last await, and bounded: the checks after it are synchronous.
          let timer;
          const current = await Promise.race([
            browser.tabs.get(tab.id).catch(() => null),
            new Promise((resolve) => { timer = setTimeout(() => resolve(null), TAB_LOOKUP_MS); }),
          ]);
          clearTimeout(timer);
          if (!stillAllowed(latest)) throw new Error("JavaScript permission changed. Ask again.");
          if (signal?.aborted) throw new Error("JavaScript was not approved.");
          if (siteOf(current?.url)?.origin !== origin) throw new Error("The tab left this site before approval. Ask again on the correct tab.");
        };
        const saved = await store.saveScript(script, id, { precommit });
        if (decision === "always") {
          await writeSettings((stored) => { if (stored.sites[origin] === undefined) stored.sites[origin] = "always"; });
        }
        return saved;
      });
    } finally {
      release();
    }
  }

  return { save, sync, retry, markDirty, syncStatus, settingsMessage, approvalMessage };
}
