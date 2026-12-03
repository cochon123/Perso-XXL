import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";
import { createSiteScripts, validateScript } from "../extension/src/background/site-scripts.js";
import { createStore } from "../extension/src/common/storage.js";
import { scopeMatches } from "../shared/modification.js";

const FIRST = "https://example.test";
const SECOND = "https://example.test:444";
const CODE = "globalThis.scriptRan = true;";
const input = { title: "Set playback speed", description: "Change the player speed.", javascript: CODE };

function setup() {
  const data = {};
  const area = {
    get: async (key) => ({ [key]: structuredClone(data[key]) }),
    set: async (values) => Object.assign(data, structuredClone(values)),
  };
  const store = createStore({ area });
  const browser = {
    runtime: { id: "test-extension", getURL: (path) => `moz-extension://test-extension/${path}` },
    storage: { local: area },
    tabs: { get: vi.fn(async (id) => ({ id, url: FIRST })) },
    windows: {
      create: vi.fn(async () => ({ id: 2 })),
      onRemoved: { addListener: vi.fn() },
      remove: vi.fn(async () => {}),
    },
    userScripts: { execute: vi.fn(async () => []), configureWorld: vi.fn(async () => {}) },
  };
  const service = createSiteScripts({ browser, store });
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
  const document = (url = FIRST) => ({ id: browser.runtime.id, url, frameId: 0, tab: { id: 1 }, documentId: "document" });
  return { service, store, browser, configure, propose, choose, document };
}

describe("JavaScript approval and execution", () => {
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
    browser.windows.create.mockClear();
    const navigated = propose();
    browser.tabs.get.mockResolvedValue({ id: 1, url: SECOND });
    await choose("once");
    await expect(navigated).rejects.toThrow(/left this site/);
    expect(await store.list()).toEqual([]);
  });

  it("uses a restricted user script world and rechecks the origin inside the target document", async () => {
    const { service, store, browser, document, configure, propose, choose } = setup();
    await configure();
    const saved = propose();
    await choose("once");
    const mod = await saved;
    expect(scopeMatches(mod.scope, SECOND)).toBe(false);
    await service.runForDocument(document(SECOND));
    expect(browser.userScripts.execute).not.toHaveBeenCalled();
    await service.runForDocument(document(FIRST));
    expect(browser.userScripts.configureWorld).toHaveBeenCalledWith(expect.objectContaining({ csp: expect.stringContaining("connect-src 'none'"), messaging: false }));
    const [call] = browser.userScripts.execute.mock.calls[0];
    expect(call).toMatchObject({ world: "USER_SCRIPT", target: { tabId: 1, documentIds: ["document"] } });
    const allowed = { location: { origin: FIRST }, navigator: {} };
    allowed.window = allowed;
    allowed.document = { defaultView: allowed };
    allowed.fetch = vi.fn();
    const other = { location: { origin: SECOND } };
    runInNewContext(call.js[0].code, allowed);
    runInNewContext(call.js[0].code, other);
    expect(allowed.scriptRan).toBe(true);
    await expect(allowed.fetch()).rejects.toThrow(/cannot use fetch/);
    expect(other.scriptRan).toBeUndefined();
    browser.userScripts.execute.mockClear();
    await store.setEnabled(mod.id, false);
    await service.runForDocument(document());
    expect(browser.userScripts.execute).not.toHaveBeenCalled();
  });

  it("cannot be imported, smuggled through a CSS save, or escape the origin guard with invalid source", async () => {
    const { store } = setup();
    const mod = validateScript(input, FIRST);
    expect((await store.save(mod)).ok).toBe(false);
    expect((await store.importAll([mod])).imported).toBe(0);
    expect(() => validateScript({ ...input, javascript: "})(); } globalThis.bad = true;" }, FIRST)).toThrow(/Invalid JavaScript/);
  });
});
