// The two pieces that keep the browser's registered user scripts and storage in step (see docs/ARCHITECTURE.md,
// "JavaScript approval"): one serialized queue for everything that changes registration intent or reconciles it,
// and the durable "intent" record (a revision plus a dirty marker) that is written in the same storage write as
// the change itself.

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

const normalize = (stored) => {
  const dirty = Boolean(stored?.dirty ?? stored?.pending);
  return { dirty, pending: dirty, revision: Number.isInteger(stored?.revision) ? stored.revision : 0, message: stored?.message ?? "" };
};

/**
 * `{dirty, revision, message}` in `area` under SYNC_KEY. Rules:
 * - Every change to registration intent is one `area.set` that carries the change and a marker with a higher
 *   revision and `dirty: true` (`next` builds the marker, `write` sends both). The change is never stored
 *   without its marker.
 * - The in-memory copy is replaced only after storage acknowledged the write. A failed write drops it, so the
 *   next caller re-reads storage instead of trusting a state that never became durable.
 * - A reconcile remembers the revision it started from and `settle` clears dirty only if that is still the
 *   stored revision.
 * Callers run inside the shared queue, so reads and writes of this record do not interleave.
 */
export function createIntentState({ area }) {
  let cache; // undefined: unknown, read storage on next use
  let epoch = 0; // bumped whenever the cache is replaced or dropped, so a slow read cannot resurrect old data

  async function read() {
    if (cache !== undefined) return cache;
    const seen = epoch;
    const value = normalize((await area.get(SYNC_KEY))[SYNC_KEY]);
    if (epoch === seen && cache === undefined) cache = value;
    return cache ?? value;
  }

  /** The marker for a new intent change: the next revision, dirty. */
  async function next() {
    const current = await read();
    return { dirty: true, pending: true, revision: current.revision + 1, message: current.message };
  }

  /** One `area.set` with `entries` and, when given, `marker`. */
  async function write(entries, marker) {
    try {
      await area.set(marker ? { ...entries, [SYNC_KEY]: marker } : entries);
    } catch (error) {
      epoch += 1;
      cache = undefined;
      throw error;
    }
    if (marker) {
      epoch += 1;
      cache = marker;
    }
  }

  /** Records the result of a reconcile that started at `revision`. No-op (false) when the intent moved on. */
  async function settle(revision, { dirty, message = "" }) {
    const current = await read();
    if (current.revision !== revision) return false;
    if (current.dirty !== dirty || current.message !== message) {
      await write({}, { dirty, pending: dirty, revision, message });
    }
    return true;
  }

  return { read, next, write, settle };
}
