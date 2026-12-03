// Settings and modifications in chrome.storage.local (see docs/ARCHITECTURE.md "Storage").
// The area is injected so the logic can be tested without a browser.

import { hostMatches, isModificationId, newModificationId, validateModification } from "../../../shared/modification.js";
import { RPC } from "./messages.js";
import { createQueue, scriptSignature } from "./script-intent.js";

const MODIFICATIONS = "modifications";
const SETTINGS = "settings";
/** Fields owned by storage; whatever the caller sends for them is ignored. */
const MANAGED_FIELDS = ["id", "enabled", "createdAt", "updatedAt"];

/** What a fresh install shows and uses until the user picks something else. */
export const DEFAULT_PROVIDER = "openrouter";
export const DEFAULT_SETTINGS = Object.freeze({ provider: DEFAULT_PROVIDER, baseUrl: "", apiKey: "", model: "" });

/** The one place that turns stored settings into effective ones, so every context agrees on the provider. */
const withDefaults = (stored) => {
  const settings = { ...DEFAULT_SETTINGS, ...stored };
  if (!settings.provider) settings.provider = DEFAULT_PROVIDER;
  return settings;
};

/** Store methods that write. Only the background runs them (see createStoreClient). */
export const WRITE_METHODS = Object.freeze(["saveSettings", "setEnabled", "remove", "importAll"]);

export function formatErrors(errors) {
  return errors.map((e) => (typeof e === "string" ? e : (e?.message ?? JSON.stringify(e)))).join("; ");
}

export function createStore({
  area = globalThis.chrome?.storage?.local,
  onChanged = globalThis.chrome?.storage?.onChanged,
  now = Date.now,
  // The background shares one queue with the scripts subsystem (see script-intent.js), so writes that change
  // registered scripts and reconciles never interleave. Without it the store runs alone.
  queue = createQueue(),
  afterWrite,
} = {}) {
  // Read-modify-write cycles on the modifications object must not interleave.
  const exclusive = (task) => queue.run(task);
  const signatures = new WeakMap();
  const readAll = async () => {
    const all = (await area.get(MODIFICATIONS))[MODIFICATIONS] ?? {};
    signatures.set(all, scriptSignature(all));
    return all;
  };
  // A write that changes which scripts should be registered runs `afterWrite` (the reconcile) inside the same queue
  // task. Other writes, such as a CSS save, never wait for or fail because of the scripts. `precommit`, when given,
  // is the last thing awaited before the write: nothing else runs between its last check and the `area.set` call.
  // What it returns (storage entries) is written in that same single write.
  // `finalCheck` is synchronous and runs in the same continuation that calls `area.set`, with no await between them.
  // Returns what `afterWrite` returned (the reconcile's verdict), so callers can report what really happened.
  // `verify` asks for a fresh verdict even when the desired scripts did not change (a repeated turn-off of a script),
  // so a dashboard never mistakes a no-op for an unverified removal.
  const writeAll = async (all, { precommit, finalCheck, verify = false } = {}) => {
    const touchesScripts = verify || scriptSignature(all) !== signatures.get(all);
    const extra = (await precommit?.()) ?? {};
    finalCheck?.();
    await area.set({ [MODIFICATIONS]: all, ...extra });
    return touchesScripts ? await afterWrite?.() : undefined;
  };
  /** Attaches the reconcile verdict to a returned modification without making it part of the data. */
  const withApplied = (value, applied) => (value ? Object.defineProperty(value, "applied", { value: applied, enumerable: false }) : value);

  /** Validate and write one modification; `all` is mutated. Returns `{ok, value, warnings}` or `{ok:false, errors}`. */
  function put(all, input, id) {
    if (Object.hasOwn(input, "javascript") || all[id]?.javascript) {
      return { ok: false, errors: ["JavaScript must be proposed and approved on its website."] };
    }
    const raw = { ...input };
    for (const field of MANAGED_FIELDS) delete raw[field];
    const checked = validateModification(raw);
    if (!checked.ok) return checked;
    const previous = all[id];
    const value = {
      ...checked.value,
      id,
      enabled: true,
      createdAt: previous?.createdAt ?? now(),
      updatedAt: now(),
    };
    all[id] = value;
    return { ok: true, value, warnings: checked.warnings ?? [] };
  }

  return {
    async getSettings() {
      return withDefaults((await area.get(SETTINGS))[SETTINGS]);
    },

    /** Merge `patch` into the stored settings. */
    saveSettings(patch) {
      return exclusive(async () => {
        const settings = { ...withDefaults((await area.get(SETTINGS))[SETTINGS]), ...patch };
        await area.set({ [SETTINGS]: settings });
        return settings;
      });
    },

    /** Saved modifications, oldest first; `host` keeps those whose scope matches that hostname. */
    async list({ host } = {}) {
      const all = Object.values(await readAll()).sort((a, b) => a.createdAt - b.createdAt);
      return host ? all.filter((m) => hostMatches(m.scope.host, host)) : all;
    },

    async get(id) {
      return (await readAll())[id] ?? null;
    },

    /** Create a modification, or replace the one with `id`. */
    save(input, id) {
      return exclusive(async () => {
        const all = await readAll();
        if (id && !all[id]) return { ok: false, errors: [`No saved modification has id "${id}".`] };
        const result = put(all, input, id ?? newModificationId());
        if (result.ok) await writeAll(all);
        return result;
      });
    },

    /**
     * Called by the background only after validating the site and obtaining approval. `id` (omitted for a new
     * script) must name an existing JavaScript modification of the same origin; that is checked here, inside the
     * write, so nothing can change between the check and the write. `precommit` runs inside the write too, as the
     * last thing awaited before it; what it returns (storage entries) is written in that same write. `finalCheck` is
     * synchronous, runs in the continuation that calls `area.set`, and throws to refuse.
     */
    saveScript(script, id, { precommit, finalCheck } = {}) {
      return exclusive(async () => {
        const all = await readAll();
        let previous = null;
        if (id !== undefined) {
          previous = isModificationId(id) && Object.hasOwn(all, id) ? all[id] : null;
          if (!previous?.javascript || previous.scope?.origin !== script.scope.origin) {
            throw new Error("The saved JavaScript change was removed or changed before approval.");
          }
        }
        let newId = id;
        if (id === undefined) do newId = newModificationId(); while (Object.hasOwn(all, newId));
        const value = {
          ...script,
          id: newId,
          enabled: previous?.enabled ?? true,
          createdAt: previous?.createdAt ?? now(),
          updatedAt: now(),
        };
        all[newId] = value;
        // The last chance to back out is `precommit`, immediately followed by the one write: the point of no return.
        return withApplied(value, await writeAll(all, { precommit, finalCheck }));
      });
    },

    /** Returns the updated modification, or null when `id` is unknown. */
    setEnabled(id, enabled) {
      return exclusive(async () => {
        const all = await readAll();
        if (!all[id]) return null;
        all[id] = { ...all[id], enabled: Boolean(enabled), updatedAt: now() };
        return withApplied(all[id], await writeAll(all, { verify: Boolean(all[id].javascript) }));
      });
    },

    /** Returns the deleted modification, or null when `id` is unknown. */
    remove(id) {
      return exclusive(async () => {
        const all = await readAll();
        const removed = all[id] ?? null;
        if (removed) {
          delete all[id];
          return withApplied(removed, await writeAll(all));
        }
        return removed;
      });
    },

    /** Validate and store many (settings-page import). Existing ids are replaced. */
    importAll(items) {
      return exclusive(async () => {
        const all = await readAll();
        const problems = [];
        let imported = 0;
        items.forEach((item, index) => {
          const id = typeof item?.id === "string" && item.id ? item.id : newModificationId();
          const result = put(all, item ?? {}, id);
          if (!result.ok) return problems.push({ index, title: item?.title ?? `#${index + 1}`, message: formatErrors(result.errors) });
          // Keep the exported on/off state rather than forcing everything on.
          if (item.enabled === false) all[id].enabled = false;
          imported += 1;
        });
        if (imported) await writeAll(all);
        return { imported, problems };
      });
    },

    /** Call `callback(modifications)` whenever they change. `host` narrows to one hostname. Returns an unsubscribe. */
    watch(callback, { host } = {}) {
      const listener = (changes, areaName) => {
        if (areaName !== "local" || !changes[MODIFICATIONS]) return;
        const all = Object.values(changes[MODIFICATIONS].newValue ?? {}).sort((a, b) => a.createdAt - b.createdAt);
        callback(host ? all.filter((m) => hostMatches(m.scope.host, host)) : all);
      };
      onChanged.addListener(listener);
      return () => onChanged.removeListener(listener);
    },

    /** Call `callback(settings)` whenever settings change. Returns an unsubscribe. */
    watchSettings(callback) {
      const listener = (changes, areaName) => {
        if (areaName === "local" && changes[SETTINGS]) callback(withDefaults(changes[SETTINGS].newValue));
      };
      onChanged.addListener(listener);
      return () => onChanged.removeListener(listener);
    },
  };
}

/**
 * The store as seen from the options page and the panel: reads go straight to storage, every write is
 * a message to the background, which owns the storage lock. (A write from each context would replace
 * the whole `modifications` object and lose concurrent changes made elsewhere.)
 */
export function createStoreClient({
  sendMessage = (message) => globalThis.chrome.runtime.sendMessage(message),
  ...storeOptions
} = {}) {
  const store = createStore(storeOptions);
  const write = (method) => async (...args) => {
    const reply = await sendMessage({ type: RPC.STORE_WRITE, method, args });
    if (!reply || reply.error) throw new Error(reply?.error ?? "The Perso XXL background did not answer.");
    const { result, applied } = reply;
    return result && typeof result === "object" && applied ? Object.defineProperty(result, "applied", { value: applied, enumerable: false }) : result;
  };
  const { getSettings, list, get, watch, watchSettings } = store;
  return { getSettings, list, get, watch, watchSettings, ...Object.fromEntries(WRITE_METHODS.map((m) => [m, write(m)])) };
}
