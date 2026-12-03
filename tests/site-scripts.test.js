import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";
import { createDispatcher } from "../extension/src/background/dispatcher.js";
import { createSiteScripts, sourceFor, validateScript } from "../extension/src/background/site-scripts.js";
import { createQueue } from "../extension/src/common/script-intent.js";
import { createStore } from "../extension/src/common/storage.js";
import { scopeMatches } from "../shared/modification.js";

const FIRST = "https://example.test";
const SECOND = "https://example.test:444";
const CODE = "globalThis.scriptRan = true;";
const input = { title: "Set playback speed", description: "Change the player speed.", javascript: CODE };
const PREFIX = "pxxl-script-";

const deferred = () => {
  let resolve;
  const promise = new Promise((r) => (resolve = r));
  return { promise, resolve };
};

/**
 * A userScripts API that keeps registrations in memory and fails like the real one on misuse. While `state.off`
 * is set it behaves like Chrome with "Allow user scripts" switched off: the methods exist but reject.
 */
function fakeUserScripts() {
  const registered = new Map();
  const worlds = new Map();
  const state = { off: false, rejected: 0 };
  const guard = (fn) => vi.fn(async (...args) => {
    if (state.off) {
      state.rejected += 1;
      throw new Error("The extension does not have permission to use user scripts.");
    }
    return fn(...args);
  });
  return {
    registered,
    worlds,
    state,
    configureWorld: guard(async (properties) => {
      worlds.set(properties.worldId, structuredClone(properties));
    }),
    getWorldConfigurations: guard(async () => structuredClone([...worlds.values()])),
    resetWorldConfiguration: guard(async (worldId) => {
      worlds.delete(worldId);
    }),
    getScripts: guard(async () => structuredClone([...registered.values()])),
    register: guard(async (scripts) => {
      for (const script of scripts) {
        if (registered.has(script.id)) throw new Error(`Duplicate script ID '${script.id}'`);
      }
      for (const script of scripts) registered.set(script.id, structuredClone(script));
    }),
    update: guard(async (scripts) => {
      for (const script of scripts) {
        if (!registered.has(script.id)) throw new Error(`Script ID '${script.id}' does not exist`);
      }
      for (const script of scripts) registered.set(script.id, { ...registered.get(script.id), ...structuredClone(script) });
    }),
    unregister: guard(async ({ ids }) => {
      for (const id of ids) registered.delete(id);
    }),
  };
}

/**
 * Production wiring (one queue shared by the store and the scripts subsystem). `faults` lets a
 * test fail or delay storage calls: `failSet` fails the next n writes, `failGet` the next n reads of that key,
 * `holdGet(key)` / `holdSet(values)` may return a promise the call waits for.
 */
function setup({ slowStore } = {}) {
  const data = {};
  const listeners = [];
  const announce = (changes) => listeners.forEach((listener) => listener(structuredClone(changes), "local"));
  const faults = { failSync: false, failSet: 0, failGet: null, failGetCount: 0, holdGet: null, holdSet: null, sets: [] };
  const area = {
    get: async (key) => {
      await faults.holdGet?.(key);
      if (faults.failGet === key && faults.failGetCount > 0) {
        faults.failGetCount -= 1;
        throw new Error("storage read failed");
      }
      return { [key]: structuredClone(data[key]) };
    },
    set: async (values) => {
      faults.sets.push(structuredClone(values));
      await faults.holdSet?.(values);
      if (faults.failSync && "javascriptSync" in values) throw new Error("status write failed");
      if (faults.failSet > 0) {
        faults.failSet -= 1;
        throw new Error("storage write failed");
      }
      const changes = Object.fromEntries(Object.entries(values).map(([key, value]) => [key, { oldValue: data[key], newValue: structuredClone(value) }]));
      Object.assign(data, structuredClone(values));
      announce(changes); // delivered before the write is acknowledged, like the browser does
    },
    /** What `chrome.storage.local.clear()` does: another party, not our queue. */
    clear: async () => {
      const changes = Object.fromEntries(Object.keys(data).map((key) => [key, { oldValue: data[key] }]));
      for (const key of Object.keys(data)) delete data[key];
      announce(changes);
    },
  };
  const permissionListeners = { added: [], removed: [] };
  const browser = {
    permissions: {
      onAdded: { addListener: (listener) => permissionListeners.added.push(listener) },
      onRemoved: { addListener: (listener) => permissionListeners.removed.push(listener) },
    },
    runtime: { id: "test-extension", getURL: (path) => `moz-extension://test-extension/${path}` },
    storage: { local: area, onChanged: { addListener: (listener) => listeners.push(listener) } },
    tabs: { get: vi.fn(async (id) => ({ id, url: FIRST })) },
    windows: {
      create: vi.fn(async () => ({ id: 2 })),
      onRemoved: { addListener: vi.fn() },
      remove: vi.fn(async () => {}),
    },
    userScripts: fakeUserScripts(),
  };
  /** A fresh background (new queue, new caches) over the same storage and browser. */
  const wire = (wrap) => {
    const queue = createQueue();
    let scripts;
    const baseStore = createStore({ area, queue, afterWrite: () => scripts.reconcileHeld() });
    scripts = createSiteScripts({ browser, store: wrap ? wrap(baseStore) : baseStore, queue });
    return { service: scripts, baseStore };
  };
  const { service, baseStore } = wire(slowStore);
  const restart = () => wire();
  const settingsSender = { id: browser.runtime.id, url: browser.runtime.getURL("options/options.html"), frameId: 0 };
  const propose = (values = {}) => service.save({ tab: { id: 1, url: FIRST }, ...input, ...values });
  const choose = async (decision) => {
    await vi.waitFor(() => expect(browser.windows.create).toHaveBeenCalled());
    const [{ url }] = browser.windows.create.mock.calls.at(-1);
    const sender = { id: browser.runtime.id, url, frameId: 0, tab: { windowId: 2 } };
    expect(service.approvalMessage({ action: "read" }, sender).scope.origin).toBe(FIRST);
    service.approvalMessage({ action: "decide", decision }, sender);
  };
  const configure = (values = { action: "enable", enabled: true }) => service.settingsMessage(values, settingsSender);
  /** Saves a script the way an approved request does. */
  const install = async (values = {}, url = FIRST) => {
    const mod = await baseStore.saveScript(validateScript({ ...input, ...values }, url));
    return mod;
  };
  const ids = () => [...browser.userScripts.registered.keys()].sort();
  return { service, store: baseStore, browser, data, area, faults, restart, permissionListeners, configure, propose, choose, install, ids };
}

describe("JavaScript approval", () => {
  it("starts off and requires approval before writing the exact source", async () => {
    const { browser, store, propose, configure, choose } = setup();
    await expect(propose()).rejects.toThrow(/JavaScript is off/);
    expect(browser.windows.create).not.toHaveBeenCalled();
    await configure();
    const saved = propose();
    expect(await store.list()).toEqual([]);
    await choose("once");
    expect(await saved).toMatchObject({ javascript: CODE, scope: { origin: FIRST } });
    browser.windows.create.mockClear();
    const next = propose({ title: "Second edit" });
    await choose("deny");
    await expect(next).rejects.toThrow(/not approved/);
  });

  it("remembers approvals per origin and lets the user reset them", async () => {
    const { browser, propose, configure, choose } = setup();
    await configure();
    const saved = propose();
    await choose("always");
    await saved;
    await propose();
    expect(browser.windows.create).toHaveBeenCalledTimes(1);
    await configure({ action: "forget", origin: FIRST });
    browser.windows.create.mockClear();
    const denied = propose();
    await choose("never");
    await expect(denied).rejects.toThrow(/not approved/);
    await expect(propose()).rejects.toThrow(/declined JavaScript for this site/);
    expect((await configure({ action: "status" })).sites).toEqual({ [FIRST]: "never" });
  });

  it("refuses to approve after cancellation or navigation and rejects spoofed approval messages", async () => {
    const { browser, service, propose, configure, choose, store } = setup();
    await configure();
    const abort = new AbortController();
    const cancelled = propose({ signal: abort.signal });
    await vi.waitFor(() => expect(browser.windows.create).toHaveBeenCalled());
    expect(() => service.approvalMessage({ action: "decide", decision: "always" }, {
      id: browser.runtime.id, url: FIRST + "/spoof", frameId: 0,
    })).toThrow(/no longer open/);
    abort.abort();
    await expect(cancelled).rejects.toThrow(/not approved/);
    expect(browser.windows.remove).toHaveBeenCalledWith(2);
    browser.windows.create.mockClear();
    const navigated = propose();
    browser.tabs.get.mockResolvedValue({ id: 1, url: SECOND });
    await choose("once");
    await expect(navigated).rejects.toThrow(/left this site/);
    expect(await store.list()).toEqual([]);
  });

  it("denies a pending approval when its signal aborts and frees the slot", async () => {
    const { browser, propose, configure, choose } = setup();
    await configure();
    const abort = new AbortController();
    const first = propose({ signal: abort.signal });
    await vi.waitFor(() => expect(browser.windows.create).toHaveBeenCalled());
    abort.abort();
    await expect(first).rejects.toThrow(/not approved/);
    browser.windows.create.mockClear();
    const next = propose();
    await choose("once");
    await expect(next).resolves.toMatchObject({ javascript: CODE });
  });

  it("closes the approval and answers as denied when the dispatcher call is cancelled", async () => {
    const { browser, service, store, configure } = setup();
    await configure();
    const dispatcher = createDispatcher({ browser, store, scripts: service, delay: async () => {} });
    const controller = new AbortController();
    const call = dispatcher.run("save_javascript", { tabId: 1, ...input, description: input.description }, { signal: controller.signal });
    await vi.waitFor(() => expect(browser.windows.create).toHaveBeenCalled());
    controller.abort();
    const result = await call;
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/not approved/);
    expect(browser.windows.remove).toHaveBeenCalledWith(2);
    expect(await store.list()).toEqual([]);
  });

  it("never lets an older approval overwrite a newer denial", async () => {
    const gate = deferred();
    const { browser, data, store, propose, configure, choose, ids } = setup();
    await configure();
    browser.tabs.get.mockImplementation(async (id) => {
      await gate.promise;
      return { id, url: FIRST };
    });
    const older = propose();
    await vi.waitFor(() => expect(browser.windows.create).toHaveBeenCalled());
    // A newer denial is on record by the time the older request commits.
    data.javascriptPermissions = { enabled: true, sites: { [FIRST]: "never" } };
    await choose("always");
    // The first prompt still holds the slot while it is being committed: a second one cannot open and decline.
    await expect(propose({ title: "Newer" })).rejects.toThrow(/declined|already open/);
    expect(browser.windows.create).toHaveBeenCalledTimes(1);
    gate.resolve();
    await expect(older).rejects.toThrow(/permission changed/);
    expect(data.javascriptPermissions.sites[FIRST]).toBe("never");
    expect(await store.list()).toEqual([]);
    expect(ids()).toEqual([]);
  });

  it("does not write a one-time approval after the toggle was turned off", async () => {
    const gate = deferred();
    const { browser, data, store, propose, configure, choose } = setup();
    await configure();
    browser.tabs.get.mockImplementation(async (id) => {
      await gate.promise;
      return { id, url: FIRST };
    });
    const pending = propose();
    await choose("once");
    // Turned off while the commit is already inside the storage write (the settings queue is held by the commit).
    data.javascriptPermissions = { enabled: false, sites: {} };
    gate.resolve();
    await expect(pending).rejects.toThrow(/permission changed|turned off/);
    expect(await store.list()).toEqual([]);
  });

  it("holds the prompt slot until the script is saved", async () => {
    const gate = deferred();
    const saving = vi.fn();
    const { browser, propose, configure, choose } = setup({
      slowStore: (store) => ({
        ...store,
        saveScript: async (...args) => {
          saving();
          await gate.promise;
          return store.saveScript(...args);
        },
      }),
    });
    await configure();
    const first = propose();
    await choose("once");
    await vi.waitFor(() => expect(saving).toHaveBeenCalled());
    await expect(propose({ title: "Other" })).rejects.toThrow(/already open/);
    expect(browser.windows.create).toHaveBeenCalledTimes(1);
    gate.resolve();
    await first;
    browser.windows.create.mockClear();
    const second = propose({ title: "Other" });
    await choose("once");
    await second;
  });
});

describe("script ids", () => {
  it("rejects supplied ids that are not valid modification ids before asking", async () => {
    const { browser, propose, configure, install, store } = setup();
    await configure();
    const mod = await install();
    for (const id of ["", 0, null, false, "has space", "a".repeat(65), {}, ["x"], "__proto__"]) {
      await expect(propose({ id })).rejects.toThrow(/valid modification ID|No saved JavaScript change/);
    }
    expect(browser.windows.create).not.toHaveBeenCalled();
    expect(await store.list()).toHaveLength(1);
    expect((await store.get(mod.id)).javascript).toBe(CODE);
  });

  it("refuses ids of other origins and of CSS modifications", async () => {
    const { browser, propose, configure, install, store } = setup();
    await configure();
    const other = await install({}, SECOND);
    const css = await store.save({ title: "Dark", scope: { host: "example.test" }, css: "body{color:red!important}" });
    await expect(propose({ id: other.id })).rejects.toThrow(/No saved JavaScript change/);
    await expect(propose({ id: css.value.id })).rejects.toThrow(/No saved JavaScript change/);
    expect(browser.windows.create).not.toHaveBeenCalled();
  });

  it("checks type, origin and id inside the storage write", async () => {
    const { store, install } = setup();
    const other = await install({}, SECOND);
    await store.setEnabled(other.id, false);
    const css = await store.save({ title: "Dark", scope: { host: "example.test" }, css: "body{color:red!important}" });
    const script = validateScript(input, FIRST);
    for (const id of ["", 0, null, "missing", "__proto__", other.id, css.value.id]) {
      await expect(store.saveScript(script, id)).rejects.toThrow(/removed or changed/);
    }
    expect((await store.get(other.id)).enabled).toBe(false);
    expect((await store.get(other.id)).scope.origin).toBe(SECOND);
    expect(await store.list()).toHaveLength(2);
  });

  it("generates an id only when none is given and keeps enabled state on update", async () => {
    const { store, install } = setup();
    const created = await install();
    expect(created.id).toMatch(/^mod_/);
    await store.setEnabled(created.id, false);
    const updated = await store.saveScript(validateScript({ ...input, title: "Renamed" }, FIRST), created.id);
    expect(updated).toMatchObject({ id: created.id, title: "Renamed", enabled: false, createdAt: created.createdAt });
  });

  it("cannot be imported or smuggled through a CSS save", async () => {
    const { store } = setup();
    const mod = validateScript(input, FIRST);
    expect((await store.save(mod)).ok).toBe(false);
    expect((await store.importAll([mod])).imported).toBe(0);
  });
});

describe("source validation", () => {
  it("rejects invalid source and hashbangs that the wrapper cannot run", () => {
    expect(() => validateScript({ ...input, javascript: "})(); } globalThis.bad = true;" }, FIRST)).toThrow(/Invalid JavaScript/);
    expect(() => validateScript({ ...input, javascript: "#!/usr/bin/env node\nglobalThis.x = 1;" }, FIRST)).toThrow(/#!/);
    expect(() => validateScript({ ...input, javascript: "// ok\nglobalThis.x = 1;" }, FIRST)).not.toThrow();
  });

  it("never opens an approval for a hashbang script", async () => {
    const { browser, propose, configure } = setup();
    await configure();
    await expect(propose({ javascript: "#!shebang\nglobalThis.x = 1;" })).rejects.toThrow(/Invalid JavaScript/);
    expect(browser.windows.create).not.toHaveBeenCalled();
  });
});

describe("registered user scripts", () => {
  it("registers one script per approved change for exactly its origin", async () => {
    const { browser, ids, propose, configure, choose } = setup();
    await configure();
    const saved = propose();
    await choose("once");
    const mod = await saved;
    expect(scopeMatches(mod.scope, SECOND)).toBe(false);
    expect(ids()).toEqual([PREFIX + mod.id]);
    expect(browser.userScripts.configureWorld).toHaveBeenCalledWith(
      expect.objectContaining({ worldId: `perso-xxl-${mod.id}`, messaging: false, csp: expect.stringContaining("connect-src 'none'") }),
    );
    const registration = browser.userScripts.registered.get(PREFIX + mod.id);
    expect(registration).toMatchObject({
      matches: ["https://example.test/*"],
      world: "USER_SCRIPT",
      worldId: `perso-xxl-${mod.id}`,
      runAt: "document_idle",
      allFrames: false,
    });
    expect(registration.js).toEqual([{ code: sourceFor(validateScript(input, FIRST)) }]);
    const allowed = { location: { origin: FIRST }, navigator: {} };
    allowed.window = allowed;
    allowed.document = { defaultView: allowed };
    allowed.fetch = vi.fn();
    const other = { location: { origin: SECOND } };
    runInNewContext(registration.js[0].code, allowed);
    runInNewContext(registration.js[0].code, other);
    expect(allowed.scriptRan).toBe(true);
    await expect(allowed.fetch()).rejects.toThrow(/cannot use fetch/);
    expect(other.scriptRan).toBeUndefined();
  });

  it("includes a non-default port in the match pattern and updates in place on edit", async () => {
    const { browser, ids, service, configure, install, store } = setup();
    await configure();
    const mod = await install({}, SECOND);
    expect(browser.userScripts.registered.get(PREFIX + mod.id).matches).toEqual(["https://example.test:444/*"]);
    await store.saveScript(validateScript({ ...input, javascript: "globalThis.edited = 1;" }, SECOND), mod.id);
    expect(browser.userScripts.update).toHaveBeenCalledTimes(1);
    expect(browser.userScripts.registered.get(PREFIX + mod.id).js[0].code).toContain("globalThis.edited = 1;");
    expect(ids()).toEqual([PREFIX + mod.id]);
    await service.sync();
    expect(ids()).toHaveLength(1);
  });

  it("leaves the port out of the pattern on Firefox, which cannot match it; the origin check still applies", async () => {
    const { browser, service, configure, install } = setup();
    browser.runtime.getBrowserInfo = async () => ({ name: "Firefox" });
    await configure();
    const mod = await install({}, SECOND);
    expect(browser.userScripts.registered.get(PREFIX + mod.id).matches).toEqual(["https://example.test/*"]);
    expect(browser.userScripts.registered.get(PREFIX + mod.id).js[0].code).toContain(JSON.stringify(SECOND));
    await service.sync();
  });

  it("follows toggle, delete and the global switch before reporting success", async () => {
    const { ids, configure, install, store } = setup();
    await configure();
    const mod = await install();
    expect(ids()).toEqual([PREFIX + mod.id]);
    await store.setEnabled(mod.id, false);
    expect(ids()).toEqual([]);
    await store.setEnabled(mod.id, true);
    expect(ids()).toEqual([PREFIX + mod.id]);
    await configure({ action: "enable", enabled: false });
    expect(ids()).toEqual([]);
    await configure({ action: "enable", enabled: true });
    expect(ids()).toEqual([PREFIX + mod.id]);
    await store.remove(mod.id);
    expect(ids()).toEqual([]);
  });

  it("registers nothing while JavaScript is off", async () => {
    const { ids, install, configure } = setup();
    await install();
    expect(ids()).toEqual([]);
    await configure();
    expect(ids()).toHaveLength(1);
  });

  it("reconciles on startup: removes orphans, adds what is missing, leaves other scripts alone", async () => {
    const { browser, ids, service, configure, install, data } = setup();
    await configure();
    const kept = await install({ title: "Kept" });
    const missing = await install({ title: "Missing" });
    const disabled = await install({ title: "Disabled" });
    // Simulate a browser that lost one registration, kept an orphan and a stale disabled script.
    browser.userScripts.registered.delete(PREFIX + missing.id);
    browser.userScripts.registered.set(PREFIX + "mod_gone", { id: PREFIX + "mod_gone", matches: ["https://example.test/*"], js: [{ code: "x" }] });
    browser.userScripts.registered.set("other-extension-feature", { id: "other-extension-feature", matches: ["*://*/*"], js: [{ code: "y" }] });
    data.modifications[disabled.id].enabled = false;
    await service.sync();
    expect(ids()).toEqual(["other-extension-feature", PREFIX + kept.id, PREFIX + missing.id].sort());
    expect(browser.userScripts.configureWorld).toHaveBeenCalled();
  });

  it("does nothing when the browser has not allowed user scripts", async () => {
    const { browser, service, configure } = setup();
    await configure();
    browser.userScripts = undefined;
    await expect(service.sync()).resolves.toMatchObject({ ok: false }); // nothing can be diffed without the API
    expect(await service.syncStatus()).toEqual({ pending: true, message: expect.stringMatching(/not allowed/) });
  });

  it("does not use document-by-document injection", () => {
    const { browser, service } = setup();
    expect(browser.userScripts.execute).toBeUndefined();
    expect(service.runForDocument).toBeUndefined();
  });
});

describe("revocation that the browser refuses", () => {
  /** Chrome with "Allow user scripts" off: the API exists but every call rejects. */
  async function offScenario() {
    const t = setup();
    await t.configure();
    const mod = await t.install();
    expect(t.ids()).toEqual([PREFIX + mod.id]);
    t.browser.userScripts.state.off = true;
    return { ...t, mod };
  }

  const withDate = async (task) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      await task((ms = 120_000) => vi.setSystemTime(Date.now() + ms));
    } finally {
      vi.useRealTimers();
    }
  };

  it("keeps the failure pending, reports the write as done, and repairs it once the browser allows it again", async () => {
    await withDate(async (later) => {
      const { browser, ids, store, service, mod, data, configure } = await offScenario();
      await expect(store.setEnabled(mod.id, false)).resolves.toMatchObject({ enabled: false });
      expect(ids()).toEqual([PREFIX + mod.id]); // the old registration is still live
      expect(await service.syncStatus()).toMatchObject({ pending: true, message: expect.stringMatching(/not allowed user scripts/) });
      expect(data.javascriptSync).toMatchObject({ pending: true, unknown: true });
      // Reading the status never repairs anything.
      expect((await configure({ action: "status" })).sync.pending).toBe(true);
      later();
      await service.retry();
      expect(ids()).toEqual([PREFIX + mod.id]);
      browser.userScripts.state.off = false; // the user flips the browser switch back on; only a look notices
      later();
      expect(await service.retry()).toEqual({ ok: true });
      expect(ids()).toEqual([]);
      expect(await service.syncStatus()).toEqual({ pending: false });
      expect(data.javascriptSync).toMatchObject({ pending: false });
    });
  });

  it("keeps a revocation owed across a restart where the API is absent, and repairs it when the API returns", async () => {
    await withDate(async (later) => {
      const { browser, store, mod, restart } = await offScenario();
      await store.remove(mod.id);
      expect(browser.userScripts.registered.size).toBe(1);
      const real = browser.userScripts;
      browser.userScripts = undefined; // fresh context after the permission was revoked and the browser restarted
      const { service: restarted } = restart();
      expect(await restarted.sync()).toMatchObject({ ok: false, message: expect.stringMatching(/not allowed user scripts/) });
      expect(await restarted.syncStatus()).toMatchObject({ pending: true });
      browser.userScripts = real;
      real.state.off = false;
      later();
      expect(await restarted.retry()).toEqual({ ok: true });
      expect(real.registered.size).toBe(0);
    });
  });

  it("removes approved code after storage is cleared while the API is hidden and then comes back", async () => {
    await withDate(async (later) => {
      const { browser, area, ids, data, service, install, configure } = setup();
      await configure();
      await install();
      await new Promise((resolve) => setTimeout(resolve, 30)); // drain the reconciles the setup requested
      browser.userScripts.state.off = true; // Chrome hides the API; it keeps the registration and restores it later
      const probes = browser.userScripts.state.rejected;
      await area.clear();
      // The clear itself must make us look: a fresh probe fails while access is off.
      await vi.waitFor(() => expect(browser.userScripts.state.rejected).toBeGreaterThan(probes));
      expect(ids()).toHaveLength(1);
      // Scripts were in use, and a clear does not erase that: it is still owed and still reported.
      expect(await service.syncStatus()).toMatchObject({ pending: true });
      expect(data.javascriptSync).toMatchObject({ pending: true, unknown: true, used: true });
      browser.userScripts.state.off = false;
      later();
      expect((await service.retry()).ok).toBe(true); // storage and getScripts() are all it needs
      expect(ids()).toEqual([]);
    });
  });

  it("is not fooled by an outside write of the same value followed by our own failed write", async () => {
    const { browser, area, ids, data, store, faults, install, configure, service } = setup();
    await configure();
    const mod = await install();
    await service.sync();
    const calls = browser.userScripts.getScripts.mock.calls.length;
    await area.set({ modifications: structuredClone(data.modifications) }); // another context writes what is already there
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(browser.userScripts.getScripts.mock.calls.length).toBe(calls); // same scripts: nothing to look at
    faults.failSet = 1;
    await expect(store.setEnabled(mod.id, false)).rejects.toThrow(/write failed/);
    expect((await store.get(mod.id)).enabled).toBe(true);
    expect(ids()).toEqual([PREFIX + mod.id]); // browser and storage still agree
    expect(await service.syncStatus()).toEqual({ pending: false });
    await store.setEnabled(mod.id, false); // and the next real change is applied
    expect(ids()).toEqual([]);
  });

  it("does no userScripts calls and writes no status for a CSS-only save", async () => {
    const { browser, faults, store, install, configure } = setup();
    await configure();
    await install();
    await new Promise((resolve) => setTimeout(resolve, 20));
    const calls = () => Object.values(browser.userScripts).filter((fn) => fn?.mock).reduce((sum, fn) => sum + fn.mock.calls.length, 0);
    const before = calls();
    faults.sets.length = 0;
    const saved = await store.save({ title: "Dark", scope: { host: "example.test" }, css: "body{color:red!important}" });
    expect(saved.ok).toBe(true);
    await store.setEnabled(saved.value.id, false);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(calls()).toBe(before);
    expect(faults.sets.every((values) => !("javascriptSync" in values))).toBe(true);
  });

  it("does not run a second pass that writes again after its own status write", async () => {
    const { browser, faults, install, configure } = setup();
    await configure();
    faults.sets.length = 0;
    await install();
    await new Promise((resolve) => setTimeout(resolve, 30));
    // Nothing changed in what the status says, so nothing is written, and the pass its change triggered writes nothing.
    expect(faults.sets.filter((values) => "javascriptSync" in values)).toHaveLength(0);
    // A failure changes it: written once, and the pass that write triggers writes nothing more.: its status is written once, and the pass its own write triggers writes nothing.
    browser.userScripts.state.off = true;
    faults.sets.length = 0;
    await install({ title: "Another" });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(faults.sets.filter((values) => "javascriptSync" in values)).toHaveLength(1);
  });

  it("coalesces requests: one reconcile running and at most one more waiting", async () => {
    const { browser, service, install, configure } = setup();
    await configure();
    await install();
    const calls = () => browser.userScripts.getScripts.mock.calls.length;
    await new Promise((resolve) => setTimeout(resolve, 20));
    const start = calls();
    await service.sync();
    const perPass = calls() - start;
    const gate = deferred();
    const read = browser.userScripts.getScripts.getMockImplementation();
    browser.userScripts.getScripts.mockImplementationOnce(async () => {
      await gate.promise;
      return read();
    });
    const before = calls();
    const requests = Array.from({ length: 6 }, () => service.sync());
    gate.resolve();
    await Promise.all(requests);
    expect(calls() - before).toBe(perPass * 2);
  });

  it("backs off after failures, defers early retries to one timer, and goes quiet once in sync", async () => {
    await withDate(async (later) => {
      const { browser, store, service, mod } = await offScenario();
      await store.setEnabled(mod.id, false);
      const calls = () => browser.userScripts.getScripts.mock.calls.length;
      const before = calls();
      expect(await service.retry()).toMatchObject({ deferred: true });
      expect(calls()).toBe(before);
      for (let i = 0; i < 12; i += 1) {
        later(60_000);
        await service.retry();
      }
      later(29_000);
      expect(await service.retry()).toMatchObject({ deferred: true }); // capped at 30 s
      browser.userScripts.state.off = false;
      later(31_000);
      expect((await service.retry()).ok).toBe(true);
      const done = calls();
      await service.retry();
      expect(calls()).toBe(done);
    });
  });

  it("applies a disable that lands while a retry is running, from storage, not from what the retry started with", async () => {
    await withDate(async (later) => {
      const { browser, ids, store, service, data, install, configure } = setup();
      await configure();
      const a = await install({ title: "A" });
      const b = await install({ title: "B" });
      browser.userScripts.state.off = true;
      await store.setEnabled(a.id, false);
      browser.userScripts.state.off = false;
      later();
      const gate = deferred();
      const read = browser.userScripts.getScripts.getMockImplementation();
      browser.userScripts.getScripts.mockImplementationOnce(async () => {
        const list = await read();
        await gate.promise;
        return list;
      });
      const before = browser.userScripts.getScripts.mock.calls.length;
      const running = service.retry();
      await vi.waitFor(() => expect(browser.userScripts.getScripts.mock.calls.length).toBe(before + 1));
      const disabling = store.setEnabled(b.id, false);
      gate.resolve();
      expect((await running).ok).toBe(true);
      await disabling;
      expect(ids()).toEqual([]);
      expect(data.javascriptSync).toMatchObject({ pending: false });
    });
  });

  it("keeps the queue usable after a failed read: the next reconcile succeeds", async () => {
    const { ids, store, faults, install, configure, service } = setup();
    await configure();
    const mod = await install();
    await new Promise((resolve) => setTimeout(resolve, 20)); // let the reconcile the install requested finish
    faults.failGet = "modifications";
    faults.failGetCount = 1;
    expect((await service.sync()).ok).toBe(false);
    expect((await service.sync()).ok).toBe(true);
    expect((await store.setEnabled(mod.id, false)).enabled).toBe(false);
    expect(ids()).toEqual([]);
  });

  it("never resets the world of a script whose removal failed", async () => {
    await withDate(async (later) => {
      const { browser, ids, store, service, install, configure } = setup();
      await configure();
      const mod = await install();
      browser.userScripts.unregister.mockRejectedValue(new Error("refused"));
      await store.setEnabled(mod.id, false);
      expect(ids()).toEqual([PREFIX + mod.id]);
      expect(browser.userScripts.worlds.get(`perso-xxl-${mod.id}`)).toMatchObject({ messaging: false, csp: expect.stringContaining("script-src 'none'") });
      expect(browser.userScripts.resetWorldConfiguration).not.toHaveBeenCalled();
      expect((await service.syncStatus()).pending).toBe(true);
      // Once the removal works, the world goes with the script.
      browser.userScripts.unregister.mockImplementation(async ({ ids: gone }) => gone.forEach((id) => browser.userScripts.registered.delete(id)));
      later();
      await service.retry();
      expect(browser.userScripts.worlds.has(`perso-xxl-${mod.id}`)).toBe(false);
      expect((await service.syncStatus()).pending).toBe(false);
    });
  });

  it("tells the agent when a disable or delete is saved but not yet applied", async () => {
    const { browser, service, store, configure, install } = setup();
    await configure();
    const mod = await install();
    const dispatcher = createDispatcher({ browser: { tabs: { get: async (id) => ({ id, url: FIRST }) }, windows: {} }, store, scripts: service, delay: async () => {} });
    const ok = await dispatcher.run("set_modification_enabled", { id: mod.id, enabled: false });
    expect(ok.content[0].text).toMatch(/now off\. The browser has stopped it/);
    const second = await install({ title: "Second" });
    browser.userScripts.state.off = true;
    const off = await dispatcher.run("set_modification_enabled", { id: second.id, enabled: false });
    expect(off.content[0].text).toMatch(/Saved, but the browser has not applied it yet/);
    const gone = await dispatcher.run("delete_modification", { id: second.id });
    expect(gone.content[0].text).toMatch(/Deleted .*Saved, but the browser has not applied it yet/);
  });

  it("gives a repeated turn-off a fresh verdict, and a repeated delete no verdict to misread", async () => {
    const { browser, store, configure, install } = setup();
    await configure();
    const mod = await install();
    const first = await store.setEnabled(mod.id, false);
    expect(first.applied).toEqual({ ok: true });
    const calls = browser.userScripts.getScripts.mock.calls.length;
    const again = await store.setEnabled(mod.id, false); // nothing to change, but the dashboard still needs proof
    expect(again.applied).toEqual({ ok: true });
    expect(browser.userScripts.getScripts.mock.calls.length).toBeGreaterThan(calls);
    expect((await store.remove(mod.id)).applied).toEqual({ ok: true });
    expect(await store.remove(mod.id)).toBeNull(); // the second confirmation finds nothing: no verdict, no warning
  });

  it("tells the agent when a saved script could not be registered yet", async () => {
    const { browser, service, store, configure } = setup();
    await configure();
    browser.userScripts.register.mockRejectedValue(new Error("refused"));
    const dispatcher = createDispatcher({ browser, store, scripts: service, delay: async () => {} });
    const call = dispatcher.run("save_javascript", { tabId: 1, ...input }, {});
    await vi.waitFor(() => expect(browser.windows.create).toHaveBeenCalled());
    const [{ url }] = browser.windows.create.mock.calls.at(-1);
    service.approvalMessage({ action: "decide", decision: "once" }, { id: browser.runtime.id, url, frameId: 0, tab: { windowId: 2 } });
    const result = await call;
    expect(result.isError).toBeUndefined();
    expect(result.content[0].text).toMatch(/Saved .* will retry/);
    expect(await store.list()).toHaveLength(1);
  });

  it("never adds code in a world that failed to configure, but still removes", async () => {
    const { browser, ids, store, install, configure } = setup();
    await configure();
    const gone = await install({ title: "Gone" });
    await store.setEnabled(gone.id, false);
    expect(ids()).toEqual([]);
    const keep = await install({ title: "Keep" });
    browser.userScripts.configureWorld.mockRejectedValue(new Error("no world"));
    const fresh = await install({ title: "Fresh" });
    expect(browser.userScripts.registered.has(PREFIX + fresh.id)).toBe(false);
    expect(ids()).toEqual([PREFIX + keep.id]);
    await store.setEnabled(keep.id, false);
    expect(ids()).toEqual([]);
  });
});

describe("one world per script", () => {
  it("registers every script in its own configured world and frees the world with the script", async () => {
    const { browser, configure, install, store } = setup();
    await configure();
    const a = await install({ title: "A" });
    const b = await install({ title: "B", javascript: "globalThis.other = 1;" });
    const worlds = [...browser.userScripts.registered.values()].map((script) => script.worldId);
    expect(new Set(worlds).size).toBe(2);
    expect(worlds.every((world) => world.length < 256 && !world.startsWith("_"))).toBe(true);
    expect([...browser.userScripts.worlds.keys()].sort()).toEqual([`perso-xxl-${a.id}`, `perso-xxl-${b.id}`].sort());
    for (const world of browser.userScripts.worlds.values()) expect(world).toMatchObject({ messaging: false, csp: expect.stringContaining("script-src 'none'") });
    await store.remove(a.id);
    expect([...browser.userScripts.worlds.keys()]).toEqual([`perso-xxl-${b.id}`]);
  });
});

describe("saved entries with malformed ids", () => {
  it("are skipped by registration but can still be deleted from the dashboard", async () => {
    const { browser, configure, data, store, ids } = setup();
    await configure();
    data.modifications = {
      "bad id": { id: "bad id", title: "Legacy", request: "x", enabled: true, javascript: CODE, scope: { host: "example.test", origin: FIRST }, createdAt: 1 },
    };
    await store.setEnabled("bad id", true);
    expect(ids()).toEqual([]);
    expect(browser.userScripts.register).not.toHaveBeenCalled();
    expect((await store.remove("bad id")).title).toBe("Legacy");
    expect(await store.list()).toEqual([]);
  });
});

describe("the last check before saving", () => {
  it("rechecks cancellation inside the storage write", async () => {
    const gate = deferred();
    const { browser, store, propose, configure, choose } = setup();
    await configure();
    // The tab lookup runs inside the storage write: the commit waits there.
    browser.tabs.get.mockImplementation(async (id) => {
      await gate.promise;
      return { id, url: FIRST };
    });
    const abort = new AbortController();
    const saving = propose({ signal: abort.signal });
    await choose("once");
    await vi.waitFor(() => expect(browser.tabs.get).toHaveBeenCalled());
    abort.abort();
    gate.resolve();
    await expect(saving).rejects.toThrow(/permission changed|not approved/);
    expect(await store.list()).toEqual([]);
  });

  it("rechecks the tab's origin inside the storage write", async () => {
    const gate = deferred();
    const { browser, store, propose, configure, choose } = setup();
    await configure();
    browser.tabs.get.mockImplementation(async (id) => {
      await gate.promise;
      return { id, url: SECOND };
    });
    const saving = propose();
    await choose("once");
    gate.resolve();
    await expect(saving).rejects.toThrow(/left this site/);
    expect(await store.list()).toEqual([]);
  });
});

describe("the last check before the single write", () => {
  it("rechecks cancellation after the final reads, and stores script and site decision in one write", async () => {
    const gate = deferred();
    const { browser, data, faults, store, propose, choose } = setup();
    data.javascriptPermissions = { enabled: true, sites: {} };
    const abort = new AbortController();
    let reads = 0;
    let held = false;
    faults.holdGet = (key) => {
      if (key !== "javascriptPermissions" || ++reads !== 3) return undefined; // 1: entry, 2: after the answer, 3: inside the commit
      held = true;
      return gate.promise;
    };
    const saving = propose({ signal: abort.signal });
    await choose("always");
    await vi.waitFor(() => expect(held).toBe(true));
    abort.abort();
    gate.resolve();
    await expect(saving).rejects.toThrow(/^JavaScript was not approved\.$/);
    expect(await store.list()).toEqual([]);
    expect(faults.sets.some((values) => "modifications" in values)).toBe(false);
    faults.holdGet = null;
    browser.windows.create.mockClear();
    const next = propose({ title: "Second" });
    await choose("always");
    await next;
    const writes = faults.sets.filter((values) => "modifications" in values);
    expect(writes).toHaveLength(1);
    expect(writes[0].javascriptPermissions.sites[FIRST]).toBe("always");
  });
});

describe("unreliable access and the approval commit", () => {
  it("does not prompt when the browser has the methods but rejects every call", async () => {
    const { browser, configure, propose, store } = setup();
    await configure();
    browser.userScripts.state.off = true;
    await expect(propose()).rejects.toThrow(/not allowed user scripts/);
    expect(browser.windows.create).not.toHaveBeenCalled();
    expect(await store.list()).toEqual([]);
  });

  it("probes access again right before the final tab lookup", async () => {
    const { browser, configure, propose, choose, store } = setup();
    await configure();
    const before = browser.userScripts.getScripts.mock.calls.length;
    const real = browser.userScripts.getScripts.getMockImplementation();
    // The first two probes (before asking, after the answer) pass; the one inside the commit finds access gone.
    browser.userScripts.getScripts.mockImplementation(async (...args) => {
      if (browser.userScripts.getScripts.mock.calls.length >= before + 3) throw new Error("access revoked");
      return real(...args);
    });
    const saving = propose();
    await choose("once");
    await expect(saving).rejects.toThrow(/permission changed/);
    expect(await store.list()).toEqual([]);
  });

  it("stores \"always on this site\" in the same write as the script, or not at all", async () => {
    const { faults, data, propose, choose, configure, store } = setup();
    await configure();
    faults.failSet = 0;
    const saving = propose();
    await choose("always");
    await saving;
    const writes = faults.sets.filter((values) => "modifications" in values);
    expect(writes).toHaveLength(1);
    expect(writes[0].javascriptPermissions.sites[FIRST]).toBe("always");
    expect(data.javascriptPermissions.sites[FIRST]).toBe("always");

    // A failing write loses both: the user is asked again next time instead of silently getting a one-time approval.
    await configure({ action: "forget", origin: FIRST });
    const { browser, faults: faults2, propose: propose2, choose: choose2, configure: configure2, data: data2, store: store2 } = setup();
    await configure2();
    const failing = propose2();
    await vi.waitFor(() => expect(browser.windows.create).toHaveBeenCalled());
    faults2.failSet = 1;
    await choose2("always");
    await expect(failing).rejects.toThrow(/write failed/);
    expect(data2.javascriptPermissions.sites[FIRST]).toBeUndefined();
    expect(await store2.list()).toEqual([]);
    expect(store).toBeTruthy();
  });
});

describe("replies, clears, final check, idle installs and permission changes", () => {
  it("never says a script was stopped from a stored status: only from the verified reconcile result", async () => {
    const { browser, service, store, faults, install, configure, data } = setup();
    await configure();
    const mod = await install();
    expect(data.javascriptSync.pending).toBe(false); // the old, clean status
    const dispatcher = createDispatcher({ browser: { tabs: { get: async (id) => ({ id, url: FIRST }) }, windows: {} }, store, scripts: service, delay: async () => {} });
    browser.userScripts.unregister.mockRejectedValue(new Error("refused"));
    faults.failSync = true; // and the status cannot be updated either
    const off = await dispatcher.run("set_modification_enabled", { id: mod.id, enabled: false });
    expect(off.content[0].text).toMatch(/Saved, but the browser has not applied it yet/);
    expect(off.content[0].text).not.toMatch(/has stopped it/);
    expect(await service.syncStatus()).toEqual({ pending: false }); // still the stale status
    const gone = await dispatcher.run("delete_modification", { id: mod.id });
    expect(gone.content[0].text).not.toMatch(/has stopped it/);
  });

  it("refuses an approval that was in flight when storage was cleared", async () => {
    const gate = deferred();
    const { area, data, faults, store, propose, choose } = setup();
    data.javascriptPermissions = { enabled: true, sites: {} };
    let reads = 0;
    let held = false;
    faults.holdGet = (key) => {
      if (key !== "javascriptPermissions" || ++reads !== 3) return undefined; // 1: entry, 2: after the answer, 3: inside the commit
      held = true;
      return gate.promise;
    };
    const saving = propose();
    await choose("once");
    await vi.waitFor(() => expect(held).toBe(true));
    await area.clear();
    data.javascriptPermissions = { enabled: true, sites: {} }; // the user turned it back on; the stale approval must still not land
    gate.resolve();
    await expect(saving).rejects.toThrow(/cleared while this was being approved/);
    expect(await store.list()).toEqual([]);
    expect(faults.sets.some((values) => "modifications" in values)).toBe(false);
  });

  it("makes the final checks in the same continuation that starts the write", async () => {
    const data = {};
    let interleaved = false;
    let checked = false;
    const area = {
      get: async (key) => ({ [key]: structuredClone(data[key]) }),
      set: async (values) => {
        expect(checked).toBe(true);
        expect(interleaved).toBe(false); // no microtask ran between the final check and the write
        Object.assign(data, structuredClone(values));
      },
    };
    const store = createStore({ area });
    const script = validateScript(input, FIRST);
    await store.saveScript(script, undefined, {
      precommit: async () => ({}),
      finalCheck: () => {
        checked = true;
        queueMicrotask(() => { interleaved = true; });
      },
    });
    expect(Object.keys(data.modifications)).toHaveLength(1);
    await expect(store.saveScript(script, undefined, { finalCheck: () => { throw new Error("cancelled"); } })).rejects.toThrow(/cancelled/);
    expect(Object.keys(data.modifications)).toHaveLength(1);
  });

  it("does one probe per startup and sets no timers on an untouched install with the API unreadable", async () => {
    vi.useFakeTimers();
    try {
      const { browser, service } = setup();
      browser.userScripts.state.off = true;
      const probes = () => browser.userScripts.getScripts.mock.calls.length;
      expect((await service.sync()).ok).toBe(false);
      expect(probes()).toBe(1);
      expect(await service.syncStatus()).toEqual({ pending: false }); // fresh installs stay quiet
      for (let i = 0; i < 5; i += 1) {
        vi.setSystemTime(Date.now() + 120_000);
        await service.retry(); // wake-ups: alarm, tab events, page loads
      }
      expect(probes()).toBe(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("registers the script again after the permission is revoked and granted again, with unchanged settings", async () => {
    const { browser, ids, install, configure, permissionListeners, service } = setup();
    await configure();
    const mod = await install();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(ids()).toEqual([PREFIX + mod.id]);
    const real = browser.userScripts;
    // Firefox: revoking the optional permission drops the registrations and the API with them.
    browser.userScripts = undefined;
    real.registered.clear();
    permissionListeners.removed.forEach((listener) => listener({ permissions: ["userScripts"] }));
    await vi.waitFor(async () => expect(await service.syncStatus()).toMatchObject({ pending: true }));
    // Granted again: same background, same settings, same stored script.
    browser.userScripts = real;
    permissionListeners.added.forEach((listener) => listener({ permissions: ["userScripts"] }));
    await vi.waitFor(() => expect(ids()).toEqual([PREFIX + mod.id]));
    await vi.waitFor(async () => expect(await service.syncStatus()).toEqual({ pending: false }));
  });

  it("ignores permission changes that are not about user scripts", async () => {
    const { browser, permissionListeners, configure } = setup();
    await configure();
    await new Promise((resolve) => setTimeout(resolve, 20));
    const calls = browser.userScripts.getScripts.mock.calls.length;
    permissionListeners.added.forEach((listener) => listener({ permissions: ["tabs"] }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(browser.userScripts.getScripts.mock.calls.length).toBe(calls);
  });
});
