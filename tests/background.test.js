import { describe, expect, it, vi } from "vitest";
import { MSG, PROTOCOL_VERSION } from "../shared/protocol.js";
import { AgentAbort, runOpenAiAgent } from "../extension/src/background/agent-openai.js";
import { createAgentRunner } from "../extension/src/background/agent-runner.js";
import { createBridgeClient } from "../extension/src/background/bridge-client.js";
import { createDispatcher } from "../extension/src/background/dispatcher.js";
import { createHistory } from "../extension/src/background/history.js";
import { RPC } from "../extension/src/common/messages.js";
import { isConfigured, resolveEndpoint, testProvider } from "../extension/src/common/providers.js";
import { createStore } from "../extension/src/common/storage.js";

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
      update: vi.fn(async () => {}),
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
    expect(body.tools).toHaveLength(11);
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
  const setup = async (settings, bridges = { findAgent: () => null, status: () => [], scan: async () => {}, startAgentRun: vi.fn() }, fetchFn) => {
    const store = newStore();
    await store.saveSettings(settings);
    const history = createHistory({ area: memoryArea() });
    const dispatcher = { run: vi.fn(async () => ({ content: [{ type: "text", text: "tool ok" }] })) };
    const events = [];
    const runner = createAgentRunner({ store, history, dispatcher, bridges, fetchFn });
    const send = (text) => runner.run({ tab: sender, text, signal: new AbortController().signal, emit: (e) => events.push(e) });
    return { send, events, history, dispatcher };
  };

  it("asks for setup when no brain is chosen", async () => {
    const { send, events } = await setup({});
    await send("hi");
    expect(events[0]).toMatchObject({ kind: "error", code: "not_configured" });
  });

  it("shows the serve command when a local brain has no bridge", async () => {
    const { send, events } = await setup({ provider: "claude" });
    await send("hi");
    expect(events[0].command).toBe("npx -y github:cochon123/Perso-XXL serve");
  });

  it("runs a local CLI through a bridge", async () => {
    const bridges = {
      findAgent: () => ({}),
      status: () => [{}],
      startAgentRun: vi.fn(({ onEvent }) => {
        queueMicrotask(() => {
          onEvent({ kind: "tool", name: "read_page" });
          onEvent({ kind: "text", text: "Hiding them." });
          onEvent({ kind: "done", text: "Done." });
        });
        return { cancel() {} };
      }),
    };
    const { send, events } = await setup({ provider: "codex" }, bridges);
    await send("hide shorts");
    expect(events.map((e) => e.kind)).toEqual(["tool", "text", "done"]);
    expect(bridges.startAgentRun).toHaveBeenCalledWith(expect.objectContaining({ agent: "codex", prompt: "hide shorts", tabId: 5 }));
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

  it("passes the panel's tab id to tools", async () => {
    const fetchFn = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ choices: [{ message: { role: "assistant", content: "", tool_calls: [{ id: "1", type: "function", function: { name: "read_page", arguments: "{}" } }] } }] }) })
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ choices: [{ message: { role: "assistant", content: "done" } }] }) });
    const { send, dispatcher } = await setup({ provider: "openai", apiKey: "k" }, undefined, fetchFn);
    await send("look");
    expect(dispatcher.run).toHaveBeenCalledWith("read_page", { tabId: 5 });
  });
});

// ---- bridge client --------------------------------------------------------------------------

class FakeSocket {
  static instances = [];
  readyState = 0;
  sent = [];
  constructor(url) {
    this.url = url;
    FakeSocket.instances.push(this);
  }
  send(data) {
    this.sent.push(JSON.parse(data));
  }
  close() {
    this.readyState = 3;
    this.onclose?.();
  }
  open() {
    this.readyState = 1;
    this.onopen();
  }
  receive(message) {
    this.onmessage({ data: JSON.stringify(message) });
  }
}

describe("bridge client", () => {
  const setup = () => {
    FakeSocket.instances = [];
    const dispatcher = { run: vi.fn(async () => ({ content: [{ type: "text", text: "ok" }] })) };
    const onChange = vi.fn();
    const client = createBridgeClient({ dispatcher, extensionVersion: "1.2.3", browserName: "chrome", WebSocketImpl: FakeSocket, ports: [47820, 47821], onChange });
    return { client, dispatcher, onChange };
  };

  it("greets, answers calls and tracks agents", async () => {
    const { client, dispatcher } = setup();
    const scanned = client.scan();
    const [a, b] = FakeSocket.instances;
    expect(a.url).toBe("ws://127.0.0.1:47820");
    a.open();
    expect(a.sent[0]).toEqual({ type: MSG.HELLO, protocol: PROTOCOL_VERSION, extensionVersion: "1.2.3", browser: "chrome" });
    a.receive({ type: MSG.HELLO, protocol: PROTOCOL_VERSION, role: "serve", bridgeVersion: "9", agents: ["claude"] });
    b.close(); // nothing listening on that port
    await scanned;
    expect(client.status()).toEqual([{ port: 47820, role: "serve", protocol: PROTOCOL_VERSION, bridgeVersion: "9", agents: ["claude"] }]);
    expect(client.findAgent("claude")).not.toBeNull();
    expect(client.findAgent("codex")).toBeNull();

    a.receive({ type: MSG.CALL, id: "7", tool: "list_tabs", args: {} });
    await vi.waitFor(() => expect(a.sent.at(-1)).toEqual({ type: MSG.RESULT, id: "7", result: { content: [{ type: "text", text: "ok" }] } }));
    expect(dispatcher.run).toHaveBeenCalledWith("list_tabs", {});

    a.receive({ type: MSG.PING });
    expect(a.sent.at(-1)).toEqual({ type: MSG.PONG });
  });

  it("does not open a second connection to a port it already has, and forgets closed ones", async () => {
    const { client, onChange } = setup();
    client.scan();
    client.scan();
    expect(FakeSocket.instances).toHaveLength(2);
    const [a] = FakeSocket.instances;
    a.open();
    a.receive({ type: MSG.HELLO, protocol: PROTOCOL_VERSION, role: "mcp", bridgeVersion: "1", agents: [] });
    a.close();
    expect(client.status()).toEqual([]);
    expect(onChange).toHaveBeenCalledTimes(2);
    client.scan();
    expect(FakeSocket.instances).toHaveLength(3);
  });

  it("relays agent runs and fails them when the bridge drops", async () => {
    const { client } = setup();
    client.scan();
    const [a] = FakeSocket.instances;
    a.open();
    a.receive({ type: MSG.HELLO, protocol: PROTOCOL_VERSION, role: "serve", bridgeVersion: "1", agents: ["claude"] });

    const events = [];
    client.startAgentRun({ agent: "claude", prompt: "p", tabId: 3, onEvent: (e) => events.push(e) });
    const request = a.sent.at(-1);
    expect(request).toMatchObject({ type: MSG.AGENT_RUN, agent: "claude", prompt: "p", tabId: 3 });
    a.receive({ type: MSG.AGENT_EVENT, id: request.id, event: { kind: "text", text: "hi" } });
    a.close();
    expect(events.map((e) => e.kind)).toEqual(["text", "error"]);
  });

  it("sends agent_cancel", () => {
    const { client } = setup();
    client.scan();
    const [a] = FakeSocket.instances;
    a.open();
    a.receive({ type: MSG.HELLO, protocol: PROTOCOL_VERSION, role: "serve", bridgeVersion: "1", agents: ["codex"] });
    const run = client.startAgentRun({ agent: "codex", prompt: "p", tabId: 1, onEvent() {} });
    run.cancel();
    expect(a.sent.at(-1)).toMatchObject({ type: MSG.AGENT_CANCEL });
  });
});
