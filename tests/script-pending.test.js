// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { listenForStoreWrites } from "../extension/src/background/store-writes.js";
import { nudgeIfPending } from "../extension/src/content/script-retry.js";
import { RPC } from "../extension/src/common/messages.js";
import { ROW_WARNING, createUnverified } from "../extension/src/common/script-pending.js";
import { createStoreClient } from "../extension/src/common/storage.js";

const script = { id: "mod_a", title: "Speed", javascript: "1;" };

describe("what a dashboard must warn about", () => {
  it("warns only for JavaScript changes whose removal was not verified", () => {
    const unverified = createUnverified();
    expect(unverified.note(script, { ok: true })).toBe(false);
    expect(unverified.note({ id: "css", title: "Dark" }, undefined)).toBe(false);
    expect(unverified.note(script, { ok: false })).toBe(true);
    expect(unverified.note({ id: "mod_b", title: "Old", javascript: "2;" }, undefined)).toBe(true); // no verdict is no proof
    expect(unverified.warns("mod_a")).toBe(true);
    expect(unverified.warns("css")).toBe(false);
  });

  it("retires a warning when a later verdict for the same change is verified", () => {
    const unverified = createUnverified();
    expect(unverified.note(script, { ok: false })).toBe(true);
    expect(unverified.note(script, { ok: true })).toBe(true); // the warning went away: re-render
    expect(unverified.warns("mod_a")).toBe(false);
    expect(unverified.note(script, { ok: true })).toBe(false); // nothing left to change
  });

  it("keeps a placeholder for a deleted change until the browser caught up", () => {
    const unverified = createUnverified();
    unverified.note(script, { ok: false }, { deleted: true });
    expect(unverified.warns("mod_a")).toBe(false); // it is a placeholder, not a row
    expect(unverified.deleted()).toEqual([{ id: "mod_a", title: "Speed" }]);
    expect(unverified.clear()).toBe(true);
    expect(unverified.deleted()).toEqual([]);
    expect(unverified.clear()).toBe(false);
  });
});

describe("the verdict reaches the dashboards", () => {
  it("is sent back with a store write and attached to the client's result without becoming data", async () => {
    const listeners = [];
    const store = { setEnabled: vi.fn(async () => Object.defineProperty({ id: "mod_a", enabled: false }, "applied", { value: { ok: false, message: "refused" } })) };
    listenForStoreWrites(store, { addListener: (fn) => listeners.push(fn) });
    const reply = await new Promise((resolve) => listeners[0]({ type: RPC.STORE_WRITE, method: "setEnabled", args: ["mod_a", false] }, {}, resolve));
    expect(reply.applied).toEqual({ ok: false, message: "refused" });
    const client = createStoreClient({ sendMessage: async () => structuredClone(reply), area: {}, onChanged: {} });
    const result = await client.setEnabled("mod_a", false);
    expect(result).toEqual({ id: "mod_a", enabled: false });
    expect(result.applied).toEqual({ ok: false, message: "refused" });
    expect(JSON.stringify(result)).not.toContain("applied");
  });
});

describe("the panel's This page list", () => {
  afterEach(() => {
    vi.resetModules();
    delete globalThis.chrome;
    document.body.replaceChildren();
  });

  /** Mounts the real panel against a fake background whose store answers like it would. */
  async function mountPanel(applied) {
    const stored = { modifications: { mod_a: { id: "mod_a", title: "Speed", request: "", enabled: true, javascript: "1;", scope: { host: "site.test", origin: "https://site.test" }, createdAt: 1 } } };
    const listeners = [];
    const messageListeners = [];
    globalThis.chrome = {
      runtime: {
        id: "me",
        getURL: (path) => `chrome-extension://me/${path}`,
        sendMessage: vi.fn(async (message) => {
          if (message.type === RPC.STORE_WRITE) {
            if (message.method === "setEnabled") stored.modifications.mod_a.enabled = message.args[1];
            if (message.method === "remove") delete stored.modifications.mod_a;
            return { result: { id: "mod_a", title: "Speed", javascript: "1;", enabled: false }, applied };
          }
          if (message.type === RPC.PANEL_OPENED) return { configured: true, provider: "p", tab: { id: 7, url: "https://site.test/" }, helper: { state: "connected", agents: [], features: [] } };
          return {};
        }),
        onMessage: { addListener: (fn) => messageListeners.push(fn) },
        connect: vi.fn(),
      },
      storage: {
        local: { get: async (key) => ({ [key]: structuredClone(stored[key]) }) },
        onChanged: { addListener: (fn) => listeners.push(fn) },
      },
    };
    await import("../extension/src/panel/panel.js");
    await vi.waitFor(() => expect(document.querySelector(".view.page")).toBeTruthy());
    const page = (message) => messageListeners.forEach((fn) => fn({ type: RPC.PAGE_STATE, tabId: 7, url: "https://site.test/", open: true, chips: [], ...message }, { id: "me" }));
    await vi.waitFor(() => page({}));
    const change = (key, newValue) => listeners.forEach((fn) => fn({ [key]: { newValue } }, "local"));
    return { page, change, stored };
  }

  it("shows the warning at the row, and a banner that clears live, when the browser has not stopped a turned-off script", async () => {
    const { change } = await mountPanel({ ok: false, message: "refused" });
    await vi.waitFor(() => expect(document.querySelector(".mod .switch")).toBeTruthy());
    document.querySelector(".mod .switch").click();
    await vi.waitFor(() => expect(document.querySelector(".mod")?.textContent).toContain(ROW_WARNING));
    change("javascriptSync", { pending: true });
    expect(document.querySelector(".script-notice").hidden).toBe(false);
    change("javascriptSync", { pending: false });
    expect(document.querySelector(".script-notice").hidden).toBe(true);
    expect(document.querySelector(".mod")?.textContent ?? "").not.toContain(ROW_WARNING);
  });

  it("says nothing extra when the browser verified the removal", async () => {
    await mountPanel({ ok: true });
    await vi.waitFor(() => expect(document.querySelector(".mod .switch")).toBeTruthy());
    document.querySelector(".mod .switch").click();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(document.body.textContent).not.toContain(ROW_WARNING);
  });
});

describe("page loads and the background", () => {
  const storageWith = (value) => ({ get: vi.fn(async () => ({ javascriptSync: value })) });

  it("sends no message on a fresh install, or when nothing is pending", async () => {
    const send = vi.fn(async () => {});
    await nudgeIfPending({ storage: storageWith(undefined), send });
    await nudgeIfPending({ storage: storageWith({ pending: false, used: true }), send });
    expect(send).not.toHaveBeenCalled();
  });

  it("sends one message while something is pending, and survives a storage error", async () => {
    const send = vi.fn(async () => {});
    await nudgeIfPending({ storage: storageWith({ pending: true }), send });
    expect(send).toHaveBeenCalledTimes(1);
    await expect(nudgeIfPending({ storage: { get: async () => { throw new Error("gone"); } }, send })).resolves.toBeUndefined();
  });
});
