// Settings and modifications in chrome.storage.local (see docs/ARCHITECTURE.md "Storage").
// The area is injected so the logic can be tested without a browser.

import { hostMatches, newModificationId, validateModification } from "../../../shared/modification.js";

const MODIFICATIONS = "modifications";
const SETTINGS = "settings";
/** Fields owned by storage; whatever the caller sends for them is ignored. */
const MANAGED_FIELDS = ["id", "enabled", "createdAt", "updatedAt"];

export const DEFAULT_SETTINGS = Object.freeze({ provider: "", baseUrl: "", apiKey: "", model: "" });

export function formatErrors(errors) {
  return errors.map((e) => (typeof e === "string" ? e : (e?.message ?? JSON.stringify(e)))).join("; ");
}

export function createStore({
  area = globalThis.chrome?.storage?.local,
  onChanged = globalThis.chrome?.storage?.onChanged,
  now = Date.now,
} = {}) {
  // Read-modify-write cycles on the modifications object must not interleave.
  let queue = Promise.resolve();
  const exclusive = (task) => {
    const run = queue.then(task);
    queue = run.catch(() => {});
    return run;
  };
  const readAll = async () => (await area.get(MODIFICATIONS))[MODIFICATIONS] ?? {};
  const writeAll = (all) => area.set({ [MODIFICATIONS]: all });

  /** Validate and write one modification; `all` is mutated. Returns `{ok, value, warnings}` or `{ok:false, errors}`. */
  function put(all, input, id) {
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
      return { ...DEFAULT_SETTINGS, ...(await area.get(SETTINGS))[SETTINGS] };
    },

    async saveSettings(patch) {
      const settings = { ...(await this.getSettings()), ...patch };
      await area.set({ [SETTINGS]: settings });
      return settings;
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

    /** Returns the updated modification, or null when `id` is unknown. */
    setEnabled(id, enabled) {
      return exclusive(async () => {
        const all = await readAll();
        if (!all[id]) return null;
        all[id] = { ...all[id], enabled: Boolean(enabled), updatedAt: now() };
        await writeAll(all);
        return all[id];
      });
    },

    /** Returns the deleted modification, or null when `id` is unknown. */
    remove(id) {
      return exclusive(async () => {
        const all = await readAll();
        const removed = all[id] ?? null;
        if (removed) {
          delete all[id];
          await writeAll(all);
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
        if (areaName === "local" && changes[SETTINGS]) callback({ ...DEFAULT_SETTINGS, ...changes[SETTINGS].newValue });
      };
      onChanged.addListener(listener);
      return () => onChanged.removeListener(listener);
    },
  };
}
