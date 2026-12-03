import { describe, expect, it, vi } from "vitest";
import { HOST_NAME, MSG, PROTOCOL_VERSION } from "../shared/protocol.js";
import { AgentAbort, runOpenAiAgent } from "../extension/src/background/agent-openai.js";
import { createAgentRunner } from "../extension/src/background/agent-runner.js";
import { createNativeClient } from "../extension/src/background/native-client.js";
import { createDispatcher } from "../extension/src/background/dispatcher.js";
import { createHistory } from "../extension/src/background/history.js";
import { RPC } from "../extension/src/common/messages.js";
import { isConfigured, resolveEndpoint, testProvider } from "../extension/src/common/providers.js";
import { createStore, createStoreClient } from "../extension/src/common/storage.js";
import { listenForStoreWrites } from "../extension/src/background/store-writes.js";

// ---- helpers ------------------------------------------------------------------------------

function memoryArea(initial = {}) {
  const data = { ...initial };
  return {
    data,
    get: async (key) => (typeof key === "string" ? (key in data ? { [key]: structuredClone(data[key]) } : {}) : {}),
    set: async (items) => Object.assign(data, structuredClone(items)),
    remove: async (key) => delete data[key],
  };
}

const newStore = () => createStore({ area: memoryArea(), onChanged: { addListener() {}, removeListener() {} }, now: () => 1000 });

const hideShorts = { title: "Hide Shorts", scope: { host: "www.youtube.com" }, css: "ytd-reel-shelf-renderer{display:none!important}" };

const tab = (over = {}) => ({ id: 1, windowId: 10, active: true, url: "https://www.youtube.com/", title: "YouTube", ...over });

function fakeBrowser({ tabs = [tab()], sendMessage } = {}) {
  const api = {
    tabs: {
      query: vi.fn(async (q) => (q.active ? tabs.filter((t) => t.active) : tabs)),
      get: vi.fn(async (id) => {
        const found = tabs.find((t) => t.id === id);
        if (!found) throw new Error("No tab");
        return found;
      }),
      update: vi.fn(async (id, changes) => {
        const target = tabs.find((t) => t.id === id);
        if (target && changes.active) {
          for (const t of tabs) if (t.windowId === target.windowId) t.active = t.id === id;
        }
      }),
      captureVisibleTab: vi.fn(async () => "data:image/png;base64,AAAA"),
      sendMessage: vi.fn(sendMessage ?? (async () => ({ content: [{ type: "text", text: "ok" }] }))),
    },
    windows: { update: vi.fn(async () => {}) },
    scripting: { executeScript: vi.fn(async () => {}) },
  };
  return api;
}

const text = (result) => result.content[0].text;

// ---- storage ------------------------------------------------------------------------------

describe("store", () => {
  it("saves, updates, toggles and deletes modifications", async () => {
    const store = newStore();
    const created = await store.save(hideShorts);
    expect(created.ok).toBe(true);
    expect(created.value).toMatchObject({ title: "Hide Shorts", enabled: true, createdAt: 1000 });
    expect(created.value.id).toMatch(/^mod_/);

    const updated = await store.save({ ...hideShorts, title: "Hide Shorts v2", id: "ignored" }, created.value.id);
    expect(updated.value).toMatchObject({ id: created.value.id, title: "Hide Shorts v2" });
    expect(await store.list()).toHaveLength(1);

    expect((await store.setEnabled(created.value.id, false)).enabled).toBe(false);
    expect((await store.remove(created.value.id)).title).toBe("Hide Shorts v2");
    expect(await store.remove(created.value.id)).toBeNull();
  });

  it("rejects invalid input and unknown ids without writing", async () => {
    const store = newStore();
    expect((await store.save({ title: "x" })).ok).toBe(false);
    expect((await store.save(hideShorts, "mod_missing")).ok).toBe(false);
    expect(await store.list()).toEqual([]);
  });

  it("filters by host and does not lose concurrent saves", async () => {
    const store = newStore();
    await Promise.all([
      store.save(hideShorts),
      store.save({ ...hideShorts, title: "Other", scope: { host: "example.com" } }),
      store.save({ ...hideShorts, title: "Wildcard", scope: { host: "*.youtube.com" } }),
    ]);
    expect(await store.list()).toHaveLength(3);
    expect((await store.list({ host: "www.youtube.com" })).map((m) => m.title).sort()).toEqual(["Hide Shorts", "Wildcard"]);
  });

  it("imports valid items and reports invalid ones", async () => {
    const store = newStore();
    const { imported, problems } = await store.importAll([{ ...hideShorts, enabled: false }, { title: "broken" }]);
    expect(imported).toBe(1);
    expect(problems).toHaveLength(1);
    expect((await store.list())[0].enabled).toBe(false);
  });

  it("merges settings over defaults", async () => {
    const store = newStore();
    await store.saveSettings({ provider: "openai", apiKey: "k" });
    expect(await store.getSettings()).toEqual({ provider: "openai", baseUrl: "", apiKey: "k", model: "" });
  });

  it("shows and stores the default provider on a fresh install, so a pasted key is saved with it", async () => {
    const store = newStore();
    expect((await store.getSettings()).provider).toBe("openrouter");
    const saved = await store.saveSettings({ apiKey: "sk-or-1" });
    expect(saved).toMatchObject({ provider: "openrouter", apiKey: "sk-or-1" });
    // Settings stored before the default existed (empty provider) resolve the same way.
    const legacy = createStore({ area: memoryArea({ settings: { provider: "", apiKey: "k" } }), onChanged: { addListener() {} } });
    expect((await legacy.getSettings()).provider).toBe("openrouter");
  });

  it("serializes settings writes with modification writes", async () => {
    const store = newStore();
    await Promise.all([store.saveSettings({ apiKey: "a" }), store.saveSettings({ model: "m" }), store.save(hideShorts)]);
    expect(await store.getSettings()).toMatchObject({ apiKey: "a", model: "m" });
    expect(await store.list()).toHaveLength(1);
  });
});

describe("store client (one writer: the background)", () => {
  // A storage area whose reads yield to other tasks, to give interleavings a chance to happen.
  function slowArea() {
    const area = memoryArea();
    const get = area.get;
    area.get = async (key) => {
      const result = await get(key);
      await new Promise((r) => setTimeout(r, Math.random() * 3));
      return result;
    };
    return area;
  }

  function wire() {
    const area = slowArea();
    const background = createStore({ area, onChanged: { addListener() {}, removeListener() {} }, now: () => 1000 });
    let listener;
    listenForStoreWrites(background, { addListener: (fn) => (listener = fn) });
    const sendMessage = (message) => new Promise((resolve) => listener(message, {}, resolve));
    // A client whose own storage area refuses writes: any direct write would throw.
    const readOnly = { ...area, set: async () => { throw new Error("direct write"); }, remove: async () => { throw new Error("direct write"); } };
    const client = createStoreClient({ sendMessage, area: readOnly, onChanged: { addListener() {}, removeListener() {} } });
    return { background, client, area };
  }

  it("never writes storage itself", async () => {
    const { client, background } = wire();
    const { value } = await background.save(hideShorts);
    expect((await client.setEnabled(value.id, false)).enabled).toBe(false);
    await client.saveSettings({ apiKey: "k" });
    expect((await client.getSettings()).apiKey).toBe("k");
    expect((await client.remove(value.id)).title).toBe("Hide Shorts");
  });

  it("keeps concurrent save, toggle, delete, import and settings writes from different contexts", async () => {
    const { client, background } = wire();
    const a = (await background.save(hideShorts)).value;
    const b = (await background.save({ ...hideShorts, title: "B" })).value;
    const c = (await background.save({ ...hideShorts, title: "C" })).value;
    const [, , , imported] = await Promise.all([
      background.save({ ...hideShorts, title: "D" }),
      client.setEnabled(a.id, false),
      client.remove(c.id),
      client.importAll([{ ...hideShorts, title: "E" }]),
      client.saveSettings({ model: "m" }),
      client.setEnabled(b.id, false),
      background.save({ ...hideShorts, title: "F" }),
    ]);
    expect(imported.imported).toBe(1);
    const titles = (await client.list()).map((m) => `${m.title}:${m.enabled}`).sort();
    expect(titles).toEqual(["Hide Shorts:false", "B:false", "D:true", "E:true", "F:true"].sort());
    expect((await client.getSettings()).model).toBe("m");
  });

  it("rejects unknown write methods", async () => {
    const { background } = wire();
    let listener;
    listenForStoreWrites(background, { addListener: (fn) => (listener = fn) });
    const reply = await new Promise((resolve) => listener({ type: RPC.STORE_WRITE, method: "save", args: [] }, {}, resolve));
    expect(reply.error).toContain("Unknown");
  });
});

describe("providers", () => {
  it("resolves endpoints and judges configuration", () => {
    expect(resolveEndpoint({ provider: "openai", baseUrl: "ignored", apiKey: " k ", model: "" })).toMatchObject({
      baseUrl: "https://api.openai.com/v1",
      apiKey: "k",
    });
    expect(isConfigured({ provider: "openai", baseUrl: "", apiKey: "", model: "" })).toBe(false);
    expect(isConfigured({ provider: "custom", baseUrl: "http://localhost:11434/v1/", apiKey: "", model: "llama" })).toBe(true);
    expect(isConfigured({ provider: "claude", baseUrl: "", apiKey: "", model: "" })).toBe(true);
    expect(isConfigured({ provider: "", baseUrl: "", apiKey: "", model: "" })).toBe(false);
  });

  it("treats a key pasted on a fresh install as an OpenRouter setup everywhere", async () => {
    const store = newStore();
    await store.saveSettings({ apiKey: "sk-or-1" }); // all the options page sends when only the key was typed
    const settings = await store.getSettings();
    expect(isConfigured(settings)).toBe(true);
    expect(resolveEndpoint(settings).baseUrl).toBe("https://openrouter.ai/api/v1");
    const fetchFn = vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ data: [{ id: resolveEndpoint(settings).model }] }) }));
    expect((await testProvider(settings, fetchFn)).ok).toBe(true);
    expect(fetchFn.mock.calls[0][0]).toBe("https://openrouter.ai/api/v1/models");
  });

  it("tests a key against the model list", async () => {
    const settings = { provider: "gemini", baseUrl: "", apiKey: "k", model: "gemini-x" };
    const listing = (ids) => vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ data: ids.map((id) => ({ id: `models/${id}` })) }) }));
    expect((await testProvider(settings, listing(["gemini-x"]))).ok).toBe(true);
    const missing = await testProvider(settings, listing(["other"]));
    expect(missing.ok).toBe(false);
    expect(missing.message).toContain("gemini-x");
    const rejected = await testProvider(settings, vi.fn(async () => ({ ok: false, status: 401, json: async () => ({ error: { message: "bad key" } }) })));
    expect(rejected.message).toContain("rejected");
  });
});

// ---- dispatcher ---------------------------------------------------------------------------

describe("dispatcher", () => {
  const setup = (options) => {
    const browser = fakeBrowser(options);
    const store = newStore();
    return { browser, store, dispatcher: createDispatcher({ browser, store, delay: async () => {} }) };
  };

  it("lists web tabs only, wrapping page titles as untrusted", async () => {
    const { dispatcher } = setup({ tabs: [tab(), tab({ id: 2, active: false, url: "chrome://settings" })] });
    const result = await dispatcher.run("list_tabs", {});
    expect(text(result)).toContain("<page_content");
    expect(text(result)).toContain('"id": 1');
    expect(text(result)).not.toContain("chrome://");
  });

  it("returns a screenshot as an MCP image", async () => {
    const { dispatcher } = setup();
    expect((await dispatcher.run("screenshot", {})).content[0]).toEqual({ type: "image", data: "AAAA", mimeType: "image/png" });
  });

  it("explains a hidden tab, and activates it on request", async () => {
    const hidden = tab({ id: 2, active: false });
    const { dispatcher, browser } = setup({ tabs: [tab(), hidden] });
    const refused = await dispatcher.run("screenshot", { tabId: 2 });
    expect(refused.isError).toBe(true);
    expect(text(refused)).toContain("activate");
    const taken = await dispatcher.run("screenshot", { tabId: 2, activate: true });
    expect(taken.isError).toBeUndefined();
    expect(browser.tabs.update).toHaveBeenCalledWith(2, { active: true });
  });

  it("forwards content tools to the tab", async () => {
    const { dispatcher, browser } = setup();
    const result = await dispatcher.run("read_page", { selector: "main" });
    expect(text(result)).toBe("ok");
    expect(browser.tabs.sendMessage).toHaveBeenCalledWith(
      1,
      { type: RPC.CONTENT_TOOL, name: "read_page", args: { selector: "main" } },
      { frameId: 0 },
    );
  });

  it("injects the content script when the tab has none, then retries", async () => {
    let calls = 0;
    const { dispatcher, browser } = setup({
      sendMessage: async () => {
        if (calls++ === 0) throw new Error("Could not establish connection. Receiving end does not exist.");
        return { content: [{ type: "text", text: "after inject" }] };
      },
    });
    expect(text(await dispatcher.run("read_page", {}))).toBe("after inject");
    expect(browser.scripting.executeScript).toHaveBeenCalledWith({ target: { tabId: 1 }, files: ["content.js"] });
  });

  it("gives friendly errors for browser pages and off-limits pages", async () => {
    const internal = setup({ tabs: [tab({ url: "chrome://extensions" })] });
    const refused = await internal.dispatcher.run("read_page", {});
    expect(refused.isError).toBe(true);
    expect(text(refused)).toContain("not a website");

    const blocked = setup({
      sendMessage: async () => {
        throw new Error("Could not establish connection. Receiving end does not exist.");
      },
    });
    blocked.browser.scripting.executeScript.mockRejectedValue(new Error("The extensions gallery cannot be scripted."));
    expect(text(await blocked.dispatcher.run("read_page", {}))).toContain("not allowed");
  });

  it("saves a modification, counts matching tabs and clears the tab's preview", async () => {
    const { dispatcher, browser, store } = setup({ tabs: [tab(), tab({ id: 2, active: false, url: "https://www.youtube.com/watch?v=1" }), tab({ id: 3, active: false, url: "https://example.com/" })] });
    const result = await dispatcher.run("save_modification", { modification: hideShorts });
    expect(result.isError).toBeUndefined();
    expect(text(result)).toContain("2 open tab(s)");
    expect(await store.list()).toHaveLength(1);
    expect(browser.tabs.sendMessage).toHaveBeenCalledWith(1, { type: RPC.CONTENT_TOOL, name: "clear_preview", args: {} }, { frameId: 0 });
  });

  it("reports validation errors from save_modification", async () => {
    const { dispatcher } = setup();
    const result = await dispatcher.run("save_modification", { modification: { title: "No scope" } });
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("Not saved");
  });

  it("lists, toggles and deletes saved modifications", async () => {
    const { dispatcher, store } = setup();
    const { value } = await store.save(hideShorts);
    expect(text(await dispatcher.run("list_modifications", { host: "www.youtube.com" }))).toContain("Hide Shorts");
    expect(text(await dispatcher.run("list_modifications", { host: "example.com" }))).toBe("No saved modifications.");
    expect(text(await dispatcher.run("set_modification_enabled", { id: value.id, enabled: false }))).toContain("off");
    expect(text(await dispatcher.run("delete_modification", { id: value.id }))).toContain("Deleted");
    expect((await dispatcher.run("delete_modification", { id: value.id })).isError).toBe(true);
  });

  describe("with a tab lock", () => {
    const lock = { tabId: 1 };
    const tabs = [
      tab(),
      tab({ id: 2, active: false, url: "https://example.com/" }),
    ];
    const exampleMod = { title: "Other site", scope: { host: "example.com" }, css: "a{color:red}" };

    it("forces page tools onto the locked tab and rejects another tabId", async () => {
      const { dispatcher, browser } = setup({ tabs });
      await dispatcher.run("read_page", {}, { lock });
      expect(browser.tabs.sendMessage.mock.calls.at(-1)[0]).toBe(1);
      const other = await dispatcher.run("read_page", { tabId: 2 }, { lock });
      expect(other.isError).toBe(true);
      expect(text(other)).toContain("limited to tab 1");
      await dispatcher.run("find_elements", { tabId: 1, text: "x" }, { lock });
      expect(browser.tabs.sendMessage.mock.calls.at(-1)[0]).toBe(1);
      expect(browser.tabs.sendMessage).toHaveBeenCalledTimes(2);
    });

    it("lists only the locked tab", async () => {
      const { dispatcher } = setup({ tabs });
      const listed = JSON.parse(text(await dispatcher.run("list_tabs", {}, { lock })).split("\n").slice(1, -1).join("\n"));
      expect(listed.map((t) => t.id)).toEqual([1]);
    });

    it("screenshots only the locked tab and never activates another", async () => {
      const { dispatcher, browser } = setup({ tabs });
      expect((await dispatcher.run("screenshot", { tabId: 2, activate: true }, { lock })).isError).toBe(true);
      expect(browser.tabs.update).not.toHaveBeenCalled();
      expect(browser.tabs.captureVisibleTab).not.toHaveBeenCalled();
      expect((await dispatcher.run("screenshot", {}, { lock })).content[0].type).toBe("image");
      expect(browser.tabs.captureVisibleTab).toHaveBeenCalledWith(10, { format: "png" });
    });

    it("saves only for the tab's host (exact or covering wildcard)", async () => {
      const { dispatcher, store } = setup({ tabs });
      const refused = await dispatcher.run("save_modification", { modification: exampleMod }, { lock });
      expect(refused.isError).toBe(true);
      expect(text(refused)).toContain("www.youtube.com");
      expect((await dispatcher.run("save_modification", { modification: { ...hideShorts, scope: { host: "youtube.com" } } }, { lock })).isError).toBe(true);
      expect((await dispatcher.run("save_modification", { modification: hideShorts }, { lock })).isError).toBeUndefined();
      expect((await dispatcher.run("save_modification", { modification: { ...hideShorts, scope: { host: "*.youtube.com" } } }, { lock })).isError).toBeUndefined();
      expect(await store.list()).toHaveLength(2);
    });

    it("cannot overwrite another site's modification by id", async () => {
      const { dispatcher, store } = setup({ tabs });
      const { value } = await store.save(exampleMod);
      const result = await dispatcher.run("save_modification", { id: value.id, modification: hideShorts }, { lock });
      expect(result.isError).toBe(true);
      expect((await store.get(value.id)).scope.host).toBe("example.com");
    });

    it("only lists, toggles and deletes modifications that cover the tab's host", async () => {
      const { dispatcher, store } = setup({ tabs });
      const mine = (await store.save(hideShorts)).value;
      const wild = (await store.save({ ...hideShorts, title: "Wild", scope: { host: "*.youtube.com" } })).value;
      const theirs = (await store.save(exampleMod)).value;
      const listed = text(await dispatcher.run("list_modifications", { host: "example.com" }, { lock }));
      expect(listed).toContain("Hide Shorts");
      expect(listed).toContain("Wild");
      expect(listed).not.toContain("Other site");
      expect((await dispatcher.run("set_modification_enabled", { id: theirs.id, enabled: false }, { lock })).isError).toBe(true);
      expect((await store.get(theirs.id)).enabled).toBe(true);
      expect((await dispatcher.run("delete_modification", { id: theirs.id }, { lock })).isError).toBe(true);
      expect(await store.get(theirs.id)).not.toBeNull();
      expect(text(await dispatcher.run("set_modification_enabled", { id: wild.id, enabled: false }, { lock }))).toContain("off");
      expect(text(await dispatcher.run("delete_modification", { id: mine.id }, { lock }))).toContain("Deleted");
    });

    it("follows the locked tab when it navigates to another site", async () => {
      const tabsNow = [tab()];
      const { dispatcher, store } = setup({ tabs: tabsNow });
      tabsNow[0].url = "https://example.com/";
      expect((await dispatcher.run("save_modification", { modification: hideShorts }, { lock })).isError).toBe(true);
      expect((await dispatcher.run("save_modification", { modification: exampleMod }, { lock })).isError).toBeUndefined();
      expect(await store.list()).toHaveLength(1);
    });
  });

  it("never throws, whatever it is given", async () => {
    const { dispatcher, browser } = setup();
    expect((await dispatcher.run("nope", {})).isError).toBe(true);
    expect((await dispatcher.run("read_page", null)).content).toBeDefined();
    expect((await dispatcher.run("read_page", { tabId: "x" })).isError).toBe(true);
    browser.tabs.query.mockRejectedValue(new Error("boom"));
    const result = await dispatcher.run("list_tabs", {});
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("boom");
  });
});

// ---- OpenAI-compatible loop -----------------------------------------------------------------

describe("runOpenAiAgent", () => {
  const endpoint = { baseUrl: "https://api.example.com/v1", apiKey: "secret", model: "m" };
  const reply = (message) => ({ ok: true, status: 200, json: async () => ({ choices: [{ message }]}) });
  const toolCall = (id, name, args) => ({ id, type: "function", function: { name, arguments: typeof args === "string" ? args : JSON.stringify(args) } });
  const run = (fetchFn, extra = {}) => {
    const events = [];
    const callTool = extra.callTool ?? vi.fn(async () => ({ content: [{ type: "text", text: "done" }] }));
    const promise = runOpenAiAgent({ endpoint, userText: "hide shorts", callTool, emit: (e) => events.push(e), fetchFn, ...extra });
    return { promise, events, callTool };
  };

  it("loops through tool calls and returns the final answer", async () => {
    const fetchFn = vi
      .fn()
      .mockResolvedValueOnce(reply({ role: "assistant", content: null, tool_calls: [toolCall("c1", "preview_modification", { modification: hideShorts })] }))
      .mockResolvedValueOnce(reply({ role: "assistant", content: "All set." }));
    const { promise, events, callTool } = run(fetchFn);
    await expect(promise).resolves.toBe("All set.");

    expect(callTool).toHaveBeenCalledWith("preview_modification", { modification: hideShorts });
    expect(events.map((e) => e.kind)).toEqual(["tool", "tool_result", "text"]);
    expect(events[0].label).toBe("previewing Hide Shorts…");

    const [url, init] = fetchFn.mock.calls[0];
    expect(url).toBe("https://api.example.com/v1/chat/completions");
    expect(init.headers.Authorization).toBe("Bearer secret");
    const body = JSON.parse(init.body);
    expect(body.tools).toHaveLength(12);
    expect(body.messages[0].role).toBe("system");

    const second = JSON.parse(fetchFn.mock.calls[1][1].body).messages;
    expect(second.at(-2)).toMatchObject({ role: "assistant", content: "" });
    expect(second.at(-1)).toEqual({ role: "tool", tool_call_id: "c1", content: "done" });
  });

  it("sends screenshots back as an image_url user message after the tool messages", async () => {
    const callTool = vi.fn(async () => ({ content: [{ type: "image", data: "AAAA", mimeType: "image/png" }] }));
    const fetchFn = vi
      .fn()
      .mockResolvedValueOnce(reply({ role: "assistant", content: "", tool_calls: [toolCall("a", "screenshot", {}), toolCall("b", "list_tabs", {})] }))
      .mockResolvedValueOnce(reply({ role: "assistant", content: "Looks good." }));
    const { promise } = run(fetchFn, { callTool });
    await promise;
    const messages = JSON.parse(fetchFn.mock.calls[1][1].body).messages;
    expect(messages.slice(-3).map((m) => m.role)).toEqual(["tool", "tool", "user"]);
    expect(messages.at(-1).content[1]).toEqual({ type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } });
  });

  it("says the screenshot is tool output for that tab, not the user's words", async () => {
    const callTool = vi.fn(async () => ({ content: [{ type: "image", data: "AAAA", mimeType: "image/png" }] }));
    const fetchFn = vi
      .fn()
      .mockResolvedValueOnce(reply({ role: "assistant", content: "", tool_calls: [toolCall("a", "screenshot", {})] }))
      .mockResolvedValueOnce(reply({ role: "assistant", content: "ok" }));
    const { promise } = run(fetchFn, { callTool, tabId: 7 });
    await promise;
    const note = JSON.parse(fetchFn.mock.calls[1][1].body).messages.at(-1).content[0].text;
    expect(note).toContain("output of the screenshot tool for tab 7");
    expect(note).toContain("not from the user");
  });

  it("keeps only the newest screenshot in context", async () => {
    const callTool = vi.fn(async () => ({ content: [{ type: "image", data: "AAAA", mimeType: "image/png" }] }));
    const fetchFn = vi
      .fn()
      .mockResolvedValueOnce(reply({ role: "assistant", content: "", tool_calls: [toolCall("a", "screenshot", {})] }))
      .mockResolvedValueOnce(reply({ role: "assistant", content: "", tool_calls: [toolCall("b", "screenshot", {})] }))
      .mockResolvedValueOnce(reply({ role: "assistant", content: "ok" }));
    await run(fetchFn, { callTool }).promise;
    const users = JSON.parse(fetchFn.mock.calls[2][1].body).messages.filter((m) => m.role === "user");
    expect(users.filter((m) => Array.isArray(m.content))).toHaveLength(1);
  });

  it("tells the model when arguments are not valid JSON instead of calling the tool", async () => {
    const fetchFn = vi
      .fn()
      .mockResolvedValueOnce(reply({ role: "assistant", content: "", tool_calls: [toolCall("a", "read_page", "{oops")] }))
      .mockResolvedValueOnce(reply({ role: "assistant", content: "ok" }));
    const { promise, callTool } = run(fetchFn);
    await promise;
    expect(callTool).not.toHaveBeenCalled();
    expect(JSON.parse(fetchFn.mock.calls[1][1].body).messages.at(-1).content).toContain("valid JSON");
  });

  it("stops after the step limit", async () => {
    const fetchFn = vi.fn(async () => reply({ role: "assistant", content: "", tool_calls: [toolCall("a", "list_tabs", {})] }));
    await expect(run(fetchFn, { maxSteps: 3 }).promise).rejects.toThrow(/3 steps/);
    expect(fetchFn).toHaveBeenCalledTimes(3);
  });

  it("explains provider errors in plain words", async () => {
    const fetchFn = vi.fn(async () => ({ ok: false, status: 401, json: async () => ({ error: { message: "Incorrect API key" } }) }));
    await expect(run(fetchFn).promise).rejects.toThrow(/key was rejected/);
  });

  it("aborts cleanly", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(run(vi.fn(), { signal: controller.signal }).promise).rejects.toBeInstanceOf(AgentAbort);
  });
});

// ---- agent runner ---------------------------------------------------------------------------

describe("agent runner", () => {
  const sender = { id: 5, url: "https://www.youtube.com/" };
  const idleHelper = (state = "not-installed", extra = {}) => ({
    status: () => ({ state, detail: "", agents: [] }),
    ensureConnected: async () => {},
    connectedWithin: async () => false,
    canRun: () => false,
    refreshAgents() {},
    startAgentRun: vi.fn(),
    ...extra,
  });
  const setup = async (settings, helper = idleHelper(), fetchFn, extra = {}) => {
    const store = newStore();
    await store.saveSettings(settings);
    const history = createHistory({ area: memoryArea() });
    const dispatcher = { run: vi.fn(async () => ({ content: [{ type: "text", text: "tool ok" }] })) };
    const events = [];
    const runner = createAgentRunner({ store, history, dispatcher, helper, fetchFn, ...extra });
    const send = (text, images, signal = new AbortController().signal) =>
      runner.run({ tab: sender, text, images, signal, emit: (e) => events.push(e) });
    return { send, events, history, dispatcher, store };
  };

  it("asks for setup when no brain is chosen", async () => {
    const { send, events } = await setup({});
    await send("hi");
    expect(events[0]).toMatchObject({ kind: "error", code: "not_configured" });
  });

  it("tells the user to have their agent set up the helper when it is not installed", async () => {
    const { send, events } = await setup({ provider: "claude" });
    await send("hi");
    expect(events[0].command).toBe("npx -y github:cochon123/Perso-XXL setup");
    expect(events[0].message).toContain("Set up Perso XXL from github.com/cochon123/Perso-XXL");
    expect(events[0].message).not.toMatch(/serve|pair/i);
  });

  it("says the CLI is missing when the helper runs but cannot find it", async () => {
    const helper = idleHelper("connected", { connectedWithin: async () => true, status: () => ({ state: "connected", agents: ["codex"] }) });
    const { send, events } = await setup({ provider: "claude" }, helper);
    await send("hi");
    expect(events[0].message).toMatch(/could not find Claude Code/);
  });

  it("runs a local CLI through the helper", async () => {
    const helper = idleHelper("connected", {
      connectedWithin: async () => true,
      canRun: (agent) => agent === "codex",
      startAgentRun: vi.fn(({ onEvent }) => {
        queueMicrotask(() => {
          onEvent({ kind: "tool", name: "read_page" });
          onEvent({ kind: "text", text: "Hiding them." });
          onEvent({ kind: "done", text: "Done." });
        });
        return { cancel() {} };
      }),
    });
    const { send, events } = await setup({ provider: "codex" }, helper);
    await send("hide shorts");
    expect(events.map((e) => e.kind)).toEqual(["accepted", "tool", "text", "done"]);
    expect(helper.startAgentRun).toHaveBeenCalledWith(expect.objectContaining({ agent: "codex", prompt: "hide shorts", tabId: 5 }));
  });

  it("remembers the conversation per tab for follow-ups, defaulting tools to the panel's tab", async () => {
    const fetchFn = vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ choices: [{ message: { role: "assistant", content: "ok" } }] }) }));
    const { send, history } = await setup({ provider: "openai", apiKey: "k" }, undefined, fetchFn);
    await send("make it dark");
    await send("a bit darker");
    const second = JSON.parse(fetchFn.mock.calls[1][1].body).messages;
    expect(second.map((m) => m.content).slice(1)).toEqual(["make it dark", "ok", "a bit darker"]);
    expect(second[0].content).toContain("tab 5");
    expect(await history.read(5)).toHaveLength(4);
  });

  it("chats with a key-only setup from a fresh install", async () => {
    const fetchFn = vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ choices: [{ message: { role: "assistant", content: "hello" } }] }) }));
    const { send, events, store } = await setup({}, undefined, fetchFn);
    await store.saveSettings({ apiKey: "sk-or-1" });
    await send("hi");
    expect(events.at(-1)).toMatchObject({ kind: "done", text: "hello" });
    expect(fetchFn.mock.calls[0][0]).toBe("https://openrouter.ai/api/v1/chat/completions");
  });

  it("does not send anything to an API provider the user has not allowed (Firefox data consent)", async () => {
    const fetchFn = vi.fn();
    const { send, events } = await setup({ provider: "openai", apiKey: "k" }, undefined, fetchFn, { dataConsent: async () => false });
    await send("hi");
    expect(events.at(-1)).toMatchObject({ kind: "error", code: "no_data_consent" });
    expect(events.at(-1).message).toContain("OpenAI");
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("tells the user to update an old helper instead of dropping their images", async () => {
    const png = { mimeType: "image/png", data: "x" };
    const helper = idleHelper("connected", { connectedWithin: async () => true, canRun: (_agent, feature) => !feature });
    const { send, events } = await setup({ provider: "claude" }, helper);
    await send("look", [png]);
    expect(helper.startAgentRun).not.toHaveBeenCalled();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ kind: "error", message: expect.stringMatching(/out of date.*images/s) });
  });

  it("does not start a local run when Stop came while it waited for the helper", async () => {
    const abort = new AbortController();
    const helper = idleHelper("connecting", {
      connectedWithin: vi.fn((_ms, signal) => new Promise((resolve) => signal.addEventListener("abort", () => resolve(false), { once: true }))),
      canRun: () => true,
    });
    const { send, events } = await setup({ provider: "claude" }, helper);
    const running = send("hi", [], abort.signal);
    await vi.waitFor(() => expect(helper.connectedWithin).toHaveBeenCalled());
    abort.abort();
    await running;
    expect(helper.startAgentRun).not.toHaveBeenCalled();
    expect(events).toEqual([{ kind: "done", text: "", cancelled: true }]);
  });

  it("emits accepted only once the run really starts, never for a refused message", async () => {
    const { send, events } = await setup({}, undefined);
    await send("hi");
    expect(events.map((e) => e.kind)).toEqual(["error"]);
  });

  it("passes the panel's tab id to tools", async () => {
    const fetchFn = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ choices: [{ message: { role: "assistant", content: "", tool_calls: [{ id: "1", type: "function", function: { name: "read_page", arguments: "{}" } }] } }] }) })
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ choices: [{ message: { role: "assistant", content: "done" } }] }) });
    const { send, dispatcher } = await setup({ provider: "openai", apiKey: "k" }, undefined, fetchFn);
    await send("look");
    expect(dispatcher.run).toHaveBeenCalledWith("read_page", {}, { lock: { tabId: 5 } });
  });
});

// ---- native client --------------------------------------------------------------------------

/** A fake `runtime.connectNative` whose ports the test drives from the "host" side. */
function fakeRuntime({ failWith } = {}) {
  const ports = [];
  const runtime = {
    lastError: null,
    connectNative: vi.fn((name) => {
      const listeners = { message: [], disconnect: [] };
      const port = {
        name,
        sent: [],
        postMessage: (message) => port.sent.push(structuredClone(message)),
        onMessage: { addListener: (fn) => listeners.message.push(fn) },
        onDisconnect: { addListener: (fn) => listeners.disconnect.push(fn) },
        receive: (message) => listeners.message.forEach((fn) => fn(message)),
        disconnect(message) {
          runtime.lastError = message ? { message } : null;
          listeners.disconnect.forEach((fn) => fn());
          runtime.lastError = null;
        },
      };
      ports.push(port);
      if (failWith) queueMicrotask(() => port.disconnect(failWith));
      return port;
    }),
  };
  return { runtime, ports };
}

describe("native client", () => {
  const setup = (options = {}) => {
    const { runtime, ports } = fakeRuntime(options);
    const area = memoryArea();
    const dispatcher = { run: vi.fn(async (tool) => ({ content: [{ type: "text", text: `ran ${tool}` }] })) };
    const timers = [];
    const client = createNativeClient({
      dispatcher,
      extensionVersion: "1.2.3",
      browserName: "chrome",
      area,
      runtime,
      setTimer: (fn, ms) => (timers.push({ fn, ms }), timers.length),
      clearTimer: () => {},
    });
    return { client, runtime, ports, area, dispatcher, timers };
  };
  const connected = async (agents = ["claude"], options, features) => {
    const t = setup(options);
    await t.client.connect();
    t.ports[0].receive({ type: MSG.HELLO, protocol: PROTOCOL_VERSION, hostVersion: "9", agents, ...(features && { features }) });
    return t;
  };
  const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

  it("connects to the named host and says hello with a stable random install id", async () => {
    const { client, runtime, ports, area } = setup();
    await client.connect();
    expect(runtime.connectNative).toHaveBeenCalledWith(HOST_NAME);
    expect(ports[0].sent[0]).toMatchObject({ type: MSG.HELLO, protocol: PROTOCOL_VERSION, browser: "chrome", extensionVersion: "1.2.3" });
    expect(ports[0].sent[0].installId).toMatch(/^[0-9a-f]{16}$/);
    expect(area.data.installId).toBe(ports[0].sent[0].installId);
    expect(client.status().state).toBe("connecting");
    ports[0].receive({ type: MSG.HELLO, protocol: PROTOCOL_VERSION, hostVersion: "9", agents: ["codex"] });
    expect(client.status()).toMatchObject({ state: "connected", hostVersion: "9", agents: ["codex"] });
  });

  it("keeps the same install id across reconnects and restarts", async () => {
    const first = setup();
    await first.client.connect();
    const second = createNativeClient({ dispatcher: {}, extensionVersion: "1", browserName: "chrome", area: first.area, runtime: first.runtime });
    await second.connect();
    expect(first.ports[1].sent[0].installId).toBe(first.ports[0].sent[0].installId);
  });

  it("runs calls through the dispatcher, with the tab lock the helper announces", async () => {
    const { ports, dispatcher } = await connected();
    ports[0].receive({ type: MSG.CALL, id: "1", tool: "list_tabs", args: {} });
    ports[0].receive({ type: MSG.CALL, id: "2", tool: "read_page", args: { a: 1 }, lockTabId: 12 });
    await tick();
    expect(dispatcher.run).toHaveBeenNthCalledWith(1, "list_tabs", {});
    expect(dispatcher.run).toHaveBeenNthCalledWith(2, "read_page", { a: 1 }, { lock: { tabId: 12 } });
    expect(ports[0].sent.filter((m) => m.type === MSG.RESULT).map((m) => m.id)).toEqual(["1", "2"]);
  });

  it("refuses to open a script approval over a helper that cannot forward cancellation", async () => {
    const { ports, dispatcher } = await connected(["claude"], undefined, ["images"]);
    ports[0].receive({ type: MSG.CALL, id: "7", tool: "save_javascript", args: {} });
    await tick();
    expect(dispatcher.run).not.toHaveBeenCalled();
    const reply = ports[0].sent.find((m) => m.type === MSG.RESULT && m.id === "7");
    expect(reply.result.isError).toBe(true);
    expect(reply.result.content[0].text).toMatch(/out of date.*setup/s);
  });

  it("aborts a pending save_javascript call when the helper cancels it", async () => {
    const { ports, dispatcher } = await connected(["claude"], undefined, ["cancel"]);
    let signal;
    dispatcher.run.mockImplementation((_tool, _args, options) => {
      signal = options.signal;
      return new Promise(() => {});
    });
    ports[0].receive({ type: MSG.CALL, id: "7", tool: "save_javascript", args: {} });
    await tick();
    expect(signal.aborted).toBe(false);
    ports[0].receive({ type: MSG.CANCEL_CALL, id: "other" });
    expect(signal.aborted).toBe(false);
    ports[0].receive({ type: MSG.CANCEL_CALL, id: "7" });
    expect(signal.aborted).toBe(true);
  });

  it("hands the cancel signal from the dispatcher to the script approval", async () => {
    const save = vi.fn(async () => ({ id: "mod_1", title: "T", scope: { origin: "https://example.test" } }));
    const dispatcher = createDispatcher({
      browser: { tabs: { get: async (id) => ({ id, url: "https://example.test/" }) }, windows: {} },
      store: {},
      scripts: { save },
      delay: async () => {},
    });
    const controller = new AbortController();
    await dispatcher.run("save_javascript", { tabId: 3, title: "T", description: "D", javascript: "1;" }, { signal: controller.signal });
    expect(save).toHaveBeenCalledWith(expect.objectContaining({ signal: controller.signal, id: undefined }));
  });

  it("reports a missing host (Chrome and Firefox wording) and retries with growing delays", async () => {
    const chrome = setup({ failWith: "Specified native messaging host not found." });
    await chrome.client.connect();
    await tick();
    expect(chrome.client.status().state).toBe("not-installed");
    const firefox = setup({ failWith: "No such native application io.github.cochon123.perso_xxl" });
    await firefox.client.connect();
    await tick();
    expect(firefox.client.status().state).toBe("not-installed");

    expect(chrome.timers.map((t) => t.ms)).toEqual([3500, 1000]);
    chrome.timers[1].fn();
    await tick();
    await tick();
    expect(chrome.runtime.connectNative).toHaveBeenCalledTimes(2);
    expect(chrome.timers.map((t) => t.ms)).toEqual([3500, 1000, 3500, 2000]);
  });

  it("distinguishes a forbidden host and other errors", async () => {
    const forbidden = setup({ failWith: "Access to the specified native messaging host is forbidden." });
    await forbidden.client.connect();
    await tick();
    expect(forbidden.client.status().state).toBe("forbidden");
    const other = setup({ failWith: "Native host has exited." });
    await other.client.connect();
    await tick();
    expect(other.client.status()).toMatchObject({ state: "error", detail: "Native host has exited." });
  });

  it("goes back to connecting when a connected helper stops, and fails its agent runs", async () => {
    const { client, ports } = await connected(["claude"]);
    const events = [];
    client.startAgentRun({ agent: "claude", prompt: "p", tabId: 3, onEvent: (e) => events.push(e) });
    ports[0].disconnect();
    expect(client.status().state).toBe("connecting");
    expect(events).toEqual([{ kind: "error", message: "The Perso XXL helper on your computer stopped." }]);
  });

  it("disconnects after a failed handshake and recovers after retry", async () => {
    const { client, ports } = setup();
    await client.connect();
    ports[0].receive({ type: MSG.ERROR, message: "protocol 2 vs 3" });
    expect(client.status()).toMatchObject({ state: "error", detail: "protocol 2 vs 3" });
    await client.ensureConnected();
    expect(ports).toHaveLength(2);
    expect(client.status().detail).toBe("protocol 2 vs 3");
    ports[1].receive({ type: MSG.HELLO, protocol: PROTOCOL_VERSION, agents: ["claude"], features: ["images"] });
    expect(client.canRun("claude", "images")).toBe(true);
  });

  it("closes a port that never sends hello", async () => {
    const { client, ports, timers } = setup();
    await client.connect();
    timers[0].fn();
    expect(client.status()).toMatchObject({ state: "error", detail: expect.stringContaining("did not finish") });
    await client.ensureConnected();
    expect(ports).toHaveLength(2);
  });

  it("only offers agents the helper found, relays runs and events, and cancels", async () => {
    const { client, ports } = await connected(["claude"]);
    expect(client.canRun("claude")).toBe(true);
    expect(client.canRun("codex")).toBe(false);
    expect(() => client.startAgentRun({ agent: "codex", prompt: "p", tabId: 1, onEvent() {} })).toThrow(/cannot run codex/);

    const events = [];
    const run = client.startAgentRun({ agent: "claude", prompt: "p", tabId: 3, onEvent: (e) => events.push(e) });
    const request = ports[0].sent.at(-1);
    expect(request).toMatchObject({ type: MSG.AGENT_RUN, agent: "claude", prompt: "p", tabId: 3 });
    ports[0].receive({ type: MSG.AGENT_EVENT, id: request.id, event: { kind: "text", text: "hi" } });
    ports[0].receive({ type: MSG.AGENT_EVENT, id: "other", event: { kind: "text", text: "not mine" } });
    run.cancel();
    expect(ports[0].sent.at(-1)).toMatchObject({ type: MSG.AGENT_CANCEL, id: request.id });
    expect(events).toEqual([{ kind: "text", text: "hi" }]);
  });

  it("ensureConnected reconnects at once when there is no port, and does nothing when there is one", async () => {
    const t = setup({ failWith: "Specified native messaging host not found." });
    await t.client.connect();
    await tick();
    await t.client.ensureConnected();
    expect(t.runtime.connectNative).toHaveBeenCalledTimes(2);
    const ok = await connected();
    await ok.client.ensureConnected();
    expect(ok.runtime.connectNative).toHaveBeenCalledTimes(1);
  });

  it("connectedWithin resolves true when the hello arrives and false on timeout", async () => {
    const { client, ports } = setup();
    await client.connect();
    const waiting = client.connectedWithin(1000);
    ports[0].receive({ type: MSG.HELLO, protocol: PROTOCOL_VERSION, hostVersion: "1", agents: [] });
    expect(await waiting).toBe(true);
    const idle = createNativeClient({ dispatcher: {}, extensionVersion: "1", browserName: "chrome", area: memoryArea(), runtime: fakeRuntime().runtime });
    expect(await idle.connectedWithin(5)).toBe(false);
  });
});
