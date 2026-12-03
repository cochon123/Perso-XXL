// What the scripts subsystem and the store share (see docs/ARCHITECTURE.md, "JavaScript approval"): one serialized
// queue, and the part of the stored modifications that decides which user scripts the browser should have.

/** Where the last reconcile records its status for the UI. It is never consulted to decide whether anything is in sync. */
export const SYNC_KEY = "javascriptSync";

/**
 * One task at a time, in call order. A task that throws rejects its own caller only: the queue itself never
 * stays rejected, so the next task always runs.
 */
export function createQueue() {
  let tail = Promise.resolve();
  return {
    run(task) {
      const result = tail.then(task);
      tail = result.catch(() => {});
      return result;
    },
  };
}

/**
 * The JavaScript part of a `modifications` object, as a comparable string. Registered scripts are built from nothing
 * else, so CSS-only changes leave it unchanged and need no reconcile.
 */
export function scriptSignature(modifications) {
  return JSON.stringify(
    Object.entries(modifications ?? {})
      .filter(([, mod]) => typeof mod?.javascript === "string")
      .map(([id, mod]) => [id, mod.enabled, mod.javascript, mod.scope?.origin])
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  );
}
