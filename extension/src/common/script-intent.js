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

// A missing marker (never written, or storage was cleared) is dirty, never clean: nothing says the browser's
// registrations match storage. `missing` lets callers tell it apart from a recorded failure.
const normalize = (stored) => {
  const missing = stored === undefined || stored === null;
  const dirty = missing || Boolean(stored.dirty ?? stored.pending);
  return { dirty, pending: dirty, missing, revision: Number.isInteger(stored?.revision) ? stored.revision : 0, message: stored?.message ?? "" };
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
 * - Anything that changes the record or the data it describes from outside (`storage.local.clear()`, another
 *   context) is noticed through `invalidate`, which drops the copy; `isEcho` tells our own writes apart.
 * Callers run inside the shared queue, so reads and writes of this record do not interleave.
 */
export function createIntentState({ area }) {
  let cache; // undefined: unknown, read storage on next use
  let epoch = 0; // bumped whenever the cache is replaced or dropped, so a slow read cannot resurrect old data
  const echoes = new Set(); // what our writes stored, until storage has announced (or stopped announcing) them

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
    const values = marker ? { ...entries, [SYNC_KEY]: marker } : entries;
    const echo = JSON.stringify(values);
    echoes.add(echo);
    try {
      await area.set(values);
    } catch (error) {
      echoes.delete(echo);
      epoch += 1;
      cache = undefined;
      throw error;
    } finally {
      // The change event of this write is delivered around its acknowledgement; forget it shortly after.
      setTimeout(() => echoes.delete(echo), 0);
    }
    if (marker) {
      epoch += 1;
      cache = marker;
    }
  }

  /** Drops the in-memory copy: the next read goes to storage. */
  function invalidate() {
    epoch += 1;
    cache = undefined;
  }

  /**
   * Whether a storage change event (`{key: {newValue}}`) is the announcement of a write of ours: every key it
   * reports has exactly the value we wrote. A clear, or another context's write, never matches.
   */
  function isEcho(changes) {
    for (const echo of echoes) {
      const written = JSON.parse(echo);
      if (Object.entries(changes).every(([key, change]) => key in written && JSON.stringify(change?.newValue) === JSON.stringify(written[key]))) {
        echoes.delete(echo);
        return true;
      }
    }
    return false;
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

  return { read, next, write, settle, invalidate, isEcho };
}
