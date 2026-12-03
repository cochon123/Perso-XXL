import { parse } from "acorn";
import { isModificationId } from "../../../shared/modification.js";
import { SYNC_KEY, createQueue, scriptSignature } from "../common/script-intent.js";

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
 * Level-triggered reconciliation (see docs/ARCHITECTURE.md):
 * - What the browser should have is computed from storage alone, and compared with `getScripts()` read inside the
 *   queued task. Nothing cached ever decides that things are in sync.
 * - `queue` is the only serialization point: every change to scripts or script settings, and every reconcile, is a task
 *   in it (the store takes the same queue). A reconcile is an idempotent diff: it changes nothing, and writes nothing,
 *   when browser and storage already agree.
 * - Anything that may have changed the desired state (a relevant `storage.onChanged`, startup, the retry alarm, tab
 *   events) just requests a reconcile. Requests are coalesced: at most one running and one queued.
 * - The status record (`javascriptSync`) only tells the UI what the last reconcile found. It is rewritten only when its
 *   content changes, and its absence never means "clean".
 */
export function createSiteScripts({
  browser,
  store,
  area = browser.storage.local,
  queue = createQueue(),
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

  /** A change to the permission settings: written and reconciled in one queue task. */
  const updateSettings = (update) =>
    queue.run(async () => {
      const current = await settings();
      update(current);
      await area.set({ [SETTINGS_KEY]: current });
      await reconcileHeld();
      return current;
    });

  const registrationFor = (mod) => {
    const script = validateScript({ title: mod.title, description: mod.request, javascript: mod.javascript }, mod.scope?.origin);
    if (script.scope.origin !== mod.scope.origin) throw new Error("the saved origin does not match");
    return {
      id: REGISTRATION_PREFIX + mod.id,
      matches: [matchPatternFor(script.scope.origin, { withPort: !browser.runtime.getBrowserInfo })],
      js: [{ code: sourceFor(script) }],
      runAt: "document_idle",
      allFrames: false,
      world: "USER_SCRIPT",
      worldId: WORLD_PREFIX + mod.id,
    };
  };
  const sameRegistration = (actual, wanted) =>
    actual.worldId === wanted.worldId && actual.runAt === wanted.runAt && actual.js?.[0]?.code === wanted.js[0].code &&
    JSON.stringify(actual.matches) === JSON.stringify(wanted.matches);

  /** The registrations storage asks for: one per enabled JavaScript change, none while JavaScript is off. */
  async function desiredScripts() {
    const config = await settings();
    const mods = (await store.list()).filter((mod) => typeof mod.javascript === "string");
    const wanted = new Map();
    for (const mod of config.enabled ? mods : []) {
      if (!mod.enabled || !isModificationId(mod.id)) continue;
      try {
        const registration = registrationFor(mod);
        wanted.set(registration.id, registration);
      } catch (error) {
        console.warn(`Perso XXL will not run "${mod.title}":`, error.message);
      }
    }
    return { wanted, used: config.enabled || mods.length > 0 };
  }

  // The last reconcile's verdict, only a hint for deciding when to look again. Until one has run, we do not know.
  let inSync = false;
  // Evidence that registrations may exist even when they cannot be read: scripts were in use (kept in memory so a
  // storage clear cannot erase it), or the last successful read of the registrations was not empty.
  let everUsed = false;
  let seenRegistrations = false;
  // Bumped whenever the settings or modifications keys are removed from storage (a clear): an approval that started
  // before it must not write its script back.
  let clearGeneration = 0;

  /** Records what the UI should say. Written only when it changes; read from storage, not from memory. */
  async function recordStatus({ pending, unknown = false, message = "" }) {
    const stored = (await area.get(SYNC_KEY))[SYNC_KEY];
    // "Unknown until the browser allows user scripts" is only worth saying where scripts are, or were, in use.
    const show = pending && (!unknown || everUsed);
    const next = { pending: show, unknown: show && unknown, message: show ? message : "", used: everUsed };
    const same = ["pending", "unknown", "message", "used"].every((key) => (stored?.[key] ?? (key === "message" ? "" : false)) === next[key]);
    if (!same) await area.set({ [SYNC_KEY]: next });
  }

  // Look again later while the browser keeps refusing: exponential backoff, capped.
  const RETRY_BASE_MS = 1000;
  const RETRY_CAP_MS = 30_000;
  let failures = 0;
  let notBefore = 0;
  let retryTimer = null;

  /**
   * Diffs the desired scripts against what the browser has and applies the difference. Must run inside a queue task
   * (the store calls it as its `afterWrite`); `sync`, `retry` and `request` are the queued entry points. It never
   * throws. Without usable access (no API, or Chrome's "Allow user scripts" is off and every call rejects) nothing
   * can be diffed: the status says "unknown", and a registration the browser keeps, or restores later, is found by
   * the next reconcile that can read it. Resolves `{ ok, message }`.
   */
  async function reconcileHeld() {
    let desired = 0;
    try {
      const { wanted, used: wantedUsed } = await desiredScripts();
      desired = wanted.size;
      everUsed ||= wantedUsed || (await area.get(SYNC_KEY))[SYNC_KEY]?.used === true;
      const userScripts = api();
      const ours = async () => (await userScripts.getScripts()).filter((script) => script.id?.startsWith(REGISTRATION_PREFIX));
      let actual;
      try {
        if (!userScripts) throw new Error("no userScripts API");
        actual = await ours();
      } catch {
        throw Object.assign(new Error("The browser has not allowed user scripts, so changes cannot be applied yet."), { unknown: true });
      }
      const have = new Map(actual.map((script) => [script.id, script]));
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
      // Removals first: the guarantee that matters is that nothing disabled or deleted starts again.
      const stale = [...have.keys()].filter((id) => !wanted.has(id));
      if (stale.length) await attempt(() => userScripts.unregister({ ids: stale }));
      // Code is only added or changed in a world that is configured (messaging off, restrictive CSP).
      const todo = [...wanted.values()].filter((script) => !have.has(script.id) || !sameRegistration(have.get(script.id), script));
      const configured = new Map(((await userScripts.getWorldConfigurations?.().catch(() => null)) ?? []).map((world) => [world.worldId, world]));
      const ready = [];
      for (const script of todo) {
        const world = configured.get(script.worldId);
        const fine = world && world.messaging === false && world.csp === WORLD_CSP;
        if (fine || await attempt(() => userScripts.configureWorld({ worldId: script.worldId, csp: WORLD_CSP, messaging: false }))) ready.push(script);
      }
      const changed = ready.filter((script) => have.has(script.id));
      const fresh = ready.filter((script) => !have.has(script.id));
      if (changed.length) await attempt(() => userScripts.update(changed));
      if (fresh.length) await attempt(() => userScripts.register(fresh));
      // Verify against what the browser has now. A world is reset only when no registration that really exists uses it.
      const after = stale.length || todo.length ? await ours() : actual;
      const inUse = new Set(after.map((script) => script.worldId));
      for (const worldId of configured.keys()) {
        if (worldId?.startsWith(WORLD_PREFIX) && !inUse.has(worldId)) await userScripts.resetWorldConfiguration?.(worldId).catch(() => {});
      }
      const afterById = new Map(after.map((script) => [script.id, script]));
      const settled = after.every((script) => wanted.has(script.id)) && [...wanted.values()].every((script) => afterById.has(script.id));
      if (!settled && !problems.length) problems.push(new Error("the browser does not have exactly the scripts that should run"));
      if (problems.length) throw new Error(`The browser did not accept the change to user scripts: ${problems[0].message}`);
      inSync = true;
      failures = 0;
      notBefore = 0;
      seenRegistrations = after.length > 0;
      await recordStatus({ pending: false }).catch(() => {});
      return { ok: true };
    } catch (error) {
      const message = error?.message ?? String(error);
      // Unreadable and nothing suggests registrations exist (a fresh install): there is nothing to keep looking for.
      // The next startup, permission change or settings toggle looks again.
      const idle = error?.unknown && !everUsed && !desired && !seenRegistrations;
      inSync = Boolean(idle);
      failures = idle ? 0 : failures + 1;
      notBefore = idle ? 0 : Date.now() + Math.min(RETRY_CAP_MS, RETRY_BASE_MS * 2 ** (failures - 1));
      console.warn("Perso XXL could not update user scripts:", message);
      await recordStatus({ pending: true, unknown: Boolean(error?.unknown), message }).catch(() => {});
      return { ok: false, message };
    }
  }

  // Requests are coalesced: one reconcile running, and at most one more waiting behind it.
  let running = null;
  let waiting = null;
  function request() {
    const start = () => {
      running = queue.run(() => reconcileHeld()).finally(() => { running = null; });
      return running;
    };
    if (!running) return start();
    waiting ??= running.then(() => { waiting = null; return start(); });
    return waiting;
  }

  /** A full reconcile, behind whatever is running. */
  const sync = () => request();

  /**
   * Called on every background wake-up and page load. Looks again only while the last reconcile did not find browser
   * and storage in step (or none has run yet), and, after a failure, not before its backoff has passed.
   */
  function retry() {
    if (inSync) return Promise.resolve({ ok: true });
    const wait = notBefore - Date.now();
    if (wait > 0) {
      retryTimer ??= setTimeout(() => {
        retryTimer = null;
        request();
      }, wait);
      return Promise.resolve({ ok: false, deferred: true });
    }
    return request();
  }

  // Storage changed (our own writes included: a reconcile that finds nothing to do changes and writes nothing).
  // Only changes that can alter the desired scripts are worth a look; CSS-only saves are not.
  browser.storage?.onChanged?.addListener?.((changes, areaName) => {
    if (areaName !== "local") return;
    const mods = changes[MODIFICATIONS_KEY];
    const config = changes[SETTINGS_KEY];
    if ((mods && mods.newValue === undefined) || (config && config.newValue === undefined)) clearGeneration += 1;
    // Our own status writes (SYNC_KEY) are not relevant: they cannot change what should be registered.
    const relevant =
      (mods && scriptSignature(mods.oldValue) !== scriptSignature(mods.newValue)) ||
      (config && (config.oldValue?.enabled === true) !== (config.newValue?.enabled === true));
    if (relevant) {
      notBefore = 0;
      request().catch(() => {});
    }
  });

  // The browser's own permission for user scripts changed (Firefox: granted or revoked; revoking drops the
  // registrations): whatever we believed about them is void.
  const permissionChanged = ({ permissions } = {}) => {
    if (!permissions?.includes("userScripts")) return;
    inSync = false;
    notBefore = 0;
    request().catch(() => {});
  };
  browser.permissions?.onAdded?.addListener?.(permissionChanged);
  browser.permissions?.onRemoved?.addListener?.(permissionChanged);

  /** What the user should be told: whether the browser has applied every change yet. Never syncs. */
  async function syncStatus() {
    try {
      const stored = (await area.get(SYNC_KEY))[SYNC_KEY];
      return stored?.pending ? { pending: true, message: stored.message ?? "" } : { pending: false };
    } catch {
      return { pending: false };
    }
  }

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
    const clearedAt = clearGeneration;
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
      // Commit: one queue task in the store. `precommit` gathers what the final check needs (the last await is the
      // bounded tab lookup) and returns the entries stored in the single write: the site decision for "always on this
      // site". `finalCheck` is synchronous and runs in the very continuation that calls `area.set`, so nothing can
      // interleave between it and the write: that is the point of no return. Residual window: a clear, or a
      // cancellation, whose event arrives after `set()` started is too late to stop it; a clear that reaches us after
      // the write is handled like any other external change (the next reconcile removes what storage no longer asks for).
      const allowed = (latest, reachable) =>
        reachable && latest.enabled && latest.sites[origin] !== "never" && api() &&
        !(policy === "always" && latest.sites[origin] !== "always");
      if (!allowed(await settings(), await accessible())) throw new Error("JavaScript permission changed. Ask again.");
      if (signal?.aborted) throw new Error("JavaScript was not approved.");
      let seen = null;
      const precommit = async () => {
        const latest = await settings();
        const reachable = await accessible();
        let timer;
        const current = await Promise.race([
          browser.tabs.get(tab.id).catch(() => null),
          new Promise((resolve) => { timer = setTimeout(() => resolve(null), TAB_LOOKUP_MS); }),
        ]);
        clearTimeout(timer);
        seen = { latest, reachable, current };
        return decision === "always" && latest.sites[origin] === undefined
          ? { [SETTINGS_KEY]: { ...latest, sites: { ...latest.sites, [origin]: "always" } } }
          : {};
      };
      const finalCheck = () => {
        if (clearGeneration !== clearedAt) throw new Error("Perso XXL's data was cleared while this was being approved. Ask again.");
        if (!allowed(seen.latest, seen.reachable)) throw new Error("JavaScript permission changed. Ask again.");
        if (signal?.aborted) throw new Error("JavaScript was not approved.");
        if (siteOf(seen.current?.url)?.origin !== origin) throw new Error("The tab left this site before approval. Ask again on the correct tab.");
      };
      return await store.saveScript(script, id, { precommit, finalCheck });
    } finally {
      release();
    }
  }

  return { save, sync, retry, reconcileHeld, syncStatus, settingsMessage, approvalMessage };
}
