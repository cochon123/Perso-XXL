import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";
import { createDispatcher } from "../extension/src/background/dispatcher.js";
import { createSiteScripts, sourceFor, validateScript } from "../extension/src/background/site-scripts.js";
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

/** A userScripts API that keeps registrations in memory and fails like the real one on misuse. */
function fakeUserScripts() {
  const registered = new Map();
  return {
    registered,
    configureWorld: vi.fn(async () => {}),
    getScripts: vi.fn(async () => structuredClone([...registered.values()])),
    register: vi.fn(async (scripts) => {
      for (const script of scripts) {
        if (registered.has(script.id)) throw new Error(`Duplicate script ID '${script.id}'`);
      }
      for (const script of scripts) registered.set(script.id, structuredClone(script));
    }),
    update: vi.fn(async (scripts) => {
      for (const script of scripts) {
        if (!registered.has(script.id)) throw new Error(`Script ID '${script.id}' does not exist`);
      }
      for (const script of scripts) registered.set(script.id, { ...registered.get(script.id), ...structuredClone(script) });
    }),
    unregister: vi.fn(async ({ ids }) => {
      for (const id of ids) registered.delete(id);
    }),
  };
}

function setup({ slowStore } = {}) {
  const data = {};
  const area = {
    get: async (key) => ({ [key]: structuredClone(data[key]) }),
    set: async (values) => Object.assign(data, structuredClone(values)),
  };
  let service;
  const baseStore = createStore({ area, afterWrite: () => service.sync() });
  const store = slowStore ? slowStore(baseStore) : baseStore;
  const browser = {
    runtime: { id: "test-extension", getURL: (path) => `moz-extension://test-extension/${path}` },
    storage: { local: area },
    tabs: { get: vi.fn(async (id) => ({ id, url: FIRST })) },
    windows: {
      create: vi.fn(async () => ({ id: 2 })),
      onRemoved: { addListener: vi.fn() },
      remove: vi.fn(async () => {}),
    },
    userScripts: fakeUserScripts(),
  };
  service = createSiteScripts({ browser, store });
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
  return { service, store: baseStore, browser, data, configure, propose, choose, install, ids };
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
    await choose("always");
    // The first prompt still holds the slot while it is being committed: a second one cannot open and decline.
    await expect(propose({ title: "Newer" })).rejects.toThrow(/already open/);
    expect(browser.windows.create).toHaveBeenCalledTimes(1);
    // The user (or another path) records "never" before the older request commits.
    data.javascriptPermissions = { enabled: true, sites: { [FIRST]: "never" } };
    gate.resolve();
    await expect(older).rejects.toThrow(/permission changed/);
    expect(data.javascriptPermissions.sites[FIRST]).toBe("never");
    expect(await store.list()).toEqual([]);
    expect(ids()).toEqual([]);
  });

  it("does not write a one-time approval after the toggle was turned off", async () => {
    const gate = deferred();
    const { browser, store, propose, configure, choose } = setup();
    await configure();
    browser.tabs.get.mockImplementation(async (id) => {
      await gate.promise;
      return { id, url: FIRST };
    });
    const pending = propose();
    await choose("once");
    const off = configure({ action: "enable", enabled: false });
    gate.resolve();
    await off;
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
      expect.objectContaining({ worldId: "perso-xxl", messaging: false, csp: expect.stringContaining("connect-src 'none'") }),
    );
    const registration = browser.userScripts.registered.get(PREFIX + mod.id);
    expect(registration).toMatchObject({
      matches: ["https://example.test/*"],
      world: "USER_SCRIPT",
      worldId: "perso-xxl",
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
    await expect(service.sync()).resolves.toBeUndefined();
  });

  it("does not report success when the browser refuses to unregister", async () => {
    const { browser, configure, install, store } = setup();
    await configure();
    const mod = await install();
    browser.userScripts.unregister.mockRejectedValueOnce(new Error("boom"));
    await expect(store.setEnabled(mod.id, false)).rejects.toThrow(/user scripts.*boom/);
  });

  it("does not use document-by-document injection", () => {
    const { browser, service } = setup();
    expect(browser.userScripts.execute).toBeUndefined();
    expect(service.runForDocument).toBeUndefined();
  });
});
