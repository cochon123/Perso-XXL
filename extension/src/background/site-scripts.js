import { parse } from "acorn";
import { isModificationId } from "../../../shared/modification.js";
import { createIntentState, createQueue } from "../common/script-intent.js";

export const SCRIPT_APPROVAL_PAGE = "scripts/approval.html";
export const SCRIPT_SETTINGS_PAGE = "options/options.html";

const SETTINGS_KEY = "javascriptPermissions";
const APPROVAL_MS = 50_000;
const MAX_SCRIPT_CHARS = 20_000;
const WORLD_PREFIX = "perso-xxl-";
const TAB_LOOKUP_MS = 3000;
const MODIFICATIONS_KEY = "modifications";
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

/**
 * Concurrency model (see docs/ARCHITECTURE.md):
 * - `queue` is the only serialization point. Everything that changes registration intent (a script save, enable,
 *   disable, delete, the global toggle, a site policy change) and every reconcile (startup, retry, alarms, tab
 *   events, the one that follows each intent change) runs as a task in it. The store takes the same queue.
 * - `intent` holds a revision and a dirty marker. An intent change is written in the same `storage.local.set` as the
 *   marker; a reconcile clears dirty only if the revision it started from is still the stored one.
 * - The in-memory copy of the marker is replaced only after storage acknowledged the write, and dropped when it fails.
 * - Tasks in the queue never throw out of a reconcile: failures stay dirty and are retried with backoff.
 */
export function createSiteScripts({
  browser,
  store,
  area = browser.storage.local,
  queue = createQueue(),
  intent = createIntentState({ area }),
  approvalMs = APPROVAL_MS,
}) {
  let prompt = null;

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

  /**
   * A change to the permission settings. It is an intent change like a script write: one storage write that also
   * carries the marker, then a reconcile, all in one queue task.
   */
  const updateSettings = (update) =>
    queue.run(async () => {
      const current = await settings();
      update(current);
      const marker = await intent.next();
      await intent.write({ [SETTINGS_KEY]: current }, marker);
      await reconcileHeld();
      return current;
    });

  // Retries are coalesced into one, and back off exponentially (capped) while the browser keeps refusing.
  const RETRY_BASE_MS = 1000;
  const RETRY_CAP_MS = 30_000;
  let failures = 0;
  let notBefore = 0;
  let retryTimer = null;
  let retrying = null;
  // A full reconcile is owed until one has succeeded: at startup, after any failure (including a failed read of the
  // marker, which leaves no revision to record it against) and after a change we did not make ourselves.
  let fullOwed = true;

  /**
   * Reconciles the browser's registrations with storage. Must run inside a queue task (the store calls it as its
   * `afterWrite`); `sync` and `retry` are the queued entry points. It never throws: when the browser refuses (for
   * example Chrome's "Allow user scripts" is off and `getScripts` rejects) or offers no API, the marker stays dirty,
   * the message says why, and `retry` tries again later. A registration that could not be removed stays live until
   * then. Resolves `{ ok, message }`. With `onlyIfDirty`, nothing happens when nothing is owed.
   */
  async function reconcileHeld({ onlyIfDirty = false } = {}) {
    let revision = null;
    try {
      const owed = await intent.read();
      if (onlyIfDirty && !owed.dirty && !fullOwed) return { ok: true };
      revision = owed.revision;
      if (!api()) {
        // Without the API there is nothing to reconcile, and a missing marker (or a full reconcile still owed) is
        // not something to tell the user about: it stays owed, in memory and in storage, until the API is back.
        if (!owed.dirty || owed.missing) return { ok: true };
        throw new Error("The browser has not allowed user scripts, so changes cannot be applied yet.");
      }
      await reconcile();
      failures = 0;
      notBefore = 0;
      await intent.settle(revision, { dirty: false });
      fullOwed = false;
      return { ok: true };
    } catch (error) {
      const message = error?.message ?? String(error);
      console.warn("Perso XXL could not update user scripts:", message);
      // Whatever went wrong, even if nothing could be recorded, a full reconcile is still owed.
      fullOwed = true;
      failures += 1;
      notBefore = Date.now() + Math.min(RETRY_CAP_MS, RETRY_BASE_MS * 2 ** (failures - 1));
      if (revision !== null) await intent.settle(revision, { dirty: true, message }).catch(() => {});
      return { ok: false, message };
    }
  }

  // Storage changed under us (`storage.local.clear()`, another context): the cached marker and what the browser
  // registered can no longer be trusted. Drop the cache and queue a full reconcile. Our own writes are ignored.
  browser.storage?.onChanged?.addListener?.((changes, areaName) => {
    if (areaName !== "local" || ![MODIFICATIONS_KEY, SETTINGS_KEY, "javascriptSync"].some((key) => key in changes)) return;
    if (intent.isEcho(changes)) return;
    intent.invalidate();
    fullOwed = true;
    notBefore = 0;
    queue.run(() => reconcileHeld()).catch(() => {});
  });

  /**
   * Whether the browser really lets us use user scripts right now. Chrome keeps the methods when its "Allow user
   * scripts" switch is off but rejects every call, so the methods existing proves nothing: make a cheap call.
   */
  async function accessible() {
    try {
      await api()?.getScripts();
      return Boolean(api());
    } catch {
      return false;
    }
  }

  /** A full reconcile, queued behind whatever is running. */
  const sync = () => queue.run(() => reconcileHeld());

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
    // The dirty check happens inside the queue task, so it sees every intent change queued before it.
    retrying = queue.run(() => reconcileHeld({ onlyIfDirty: true })).finally(() => { retrying = null; });
    return retrying;
  }

  /** What the user should be told: whether the browser has applied every change yet. Never syncs. */
  async function syncStatus() {
    try {
      const current = await intent.read();
      return current.dirty && !current.missing ? { pending: true, message: current.message } : { pending: false };
    } catch {
      return { pending: false };
    }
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
    if (!(await accessible())) throw new Error("This browser has not allowed user scripts. See JavaScript in Perso XXL settings.");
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
      // Commit: one queue task in the store. `precommit` rechecks everything and is the last thing awaited before the
      // single write, which stores the script, its marker and (for "always on this site") the site decision together.
      const allowed = (latest, reachable) =>
        reachable && latest.enabled && latest.sites[origin] !== "never" && api() &&
        !(policy === "always" && latest.sites[origin] !== "always");
      if (!allowed(await settings(), await accessible())) throw new Error("JavaScript permission changed. Ask again.");
      if (signal?.aborted) throw new Error("JavaScript was not approved.");
      // Everything precommit awaits comes first and everything it checks is synchronous at the end, so nothing can
      // interleave between its last check and the write: that is the point of no return. A cancellation arriving
      // later cannot stop the save. What it returns is stored in that same write.
      const precommit = async () => {
        const latest = await settings();
        const reachable = await accessible();
        // The tab lookup is the last await, and bounded.
        let timer;
        const current = await Promise.race([
          browser.tabs.get(tab.id).catch(() => null),
          new Promise((resolve) => { timer = setTimeout(() => resolve(null), TAB_LOOKUP_MS); }),
        ]);
        clearTimeout(timer);
        if (!allowed(latest, reachable)) throw new Error("JavaScript permission changed. Ask again.");
        if (signal?.aborted) throw new Error("JavaScript was not approved.");
        if (siteOf(current?.url)?.origin !== origin) throw new Error("The tab left this site before approval. Ask again on the correct tab.");
        return decision === "always" && latest.sites[origin] === undefined
          ? { [SETTINGS_KEY]: { ...latest, sites: { ...latest.sites, [origin]: "always" } } }
          : {};
      };
      return await store.saveScript(script, id, { precommit });
    } finally {
      release();
    }
  }

  return { save, sync, retry, reconcileHeld, syncStatus, settingsMessage, approvalMessage };
}
