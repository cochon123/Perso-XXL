// What the dashboards (settings page, panel) say when the browser has not yet confirmed that a JavaScript change was
// stopped. They say it from the verdict the store returned with the change (`applied`), never from a stored status.

export const ROW_WARNING =
  "Saved, but the browser hasn’t stopped it yet — it may still run on the next load. Perso XXL will keep retrying; reload open pages after.";
export const BANNER_WARNING =
  "Some changes are saved, but the browser hasn’t applied them yet, so a script you turned off or deleted may still run on the next load. Perso XXL will keep retrying; reload open pages after.";

/**
 * The JavaScript changes turned off or deleted here whose removal the browser has not verified. A row keeps its
 * warning (and a deleted one stays as a placeholder) until the background reports that nothing is pending any more.
 */
export function createUnverified() {
  const entries = new Map();
  return {
    /** Records a turn-off or delete with the verdict `applied` the store returned. True when the warnings changed. */
    note(mod, applied, { deleted = false } = {}) {
      if (!mod?.javascript) return false;
      // A verified verdict also retires an earlier warning for the same change.
      if (applied?.ok === true) return entries.delete(mod.id);
      entries.set(mod.id, { mod: { id: mod.id, title: mod.title }, deleted });
      return true;
    },
    /** A saved row that needs its inline warning. */
    warns: (id) => entries.get(id)?.deleted === false,
    /** Placeholders for deleted changes that are not verified gone. */
    deleted: () => [...entries.values()].filter((entry) => entry.deleted).map((entry) => entry.mod),
    /** Forget everything (the browser caught up). True when there was something to forget. */
    clear() {
      const had = entries.size > 0;
      entries.clear();
      return had;
    },
  };
}
