// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPanelRelay, isPanelSender } from "../extension/src/background/panel-relay.js";
import { RPC } from "../extension/src/common/messages.js";
import { chipLabel, clampPosition, createPanelHost } from "../extension/src/content/panel-host.js";

const PANEL_URL = "chrome-extension://abc/panel/panel.html";

describe("panel relay (background)", () => {
  const panelSender = { tab: { id: 7, url: "https://site.test/" }, frameId: 3, url: `${PANEL_URL}?x=1` };
  const newRelay = () => {
    const tabs = { sendMessage: vi.fn(async () => ({})) };
    return { tabs, relay: createPanelRelay({ tabs, panelUrl: PANEL_URL }) };
  };

  it("forwards panel requests to the top frame of the sender's own tab, keeping only type and id", () => {
    const { tabs, relay } = newRelay();
    expect(relay.handle({ type: RPC.PICKER_REMOVE, id: 4, evil: "x" }, panelSender)).toBe(true);
    expect(tabs.sendMessage).toHaveBeenCalledWith(7, { type: RPC.PICKER_REMOVE, id: 4 }, { frameId: 0 });
    relay.handle({ type: RPC.PICKER_REMOVE, id: "<script>" }, panelSender);
    expect(tabs.sendMessage).toHaveBeenLastCalledWith(7, { type: RPC.PICKER_REMOVE }, { frameId: 0 });
  });

  it("ignores everything that is not the panel page inside a tab", () => {
    const { tabs, relay } = newRelay();
    const message = { type: RPC.PICKER_START };
    expect(relay.handle(message, { tab: { id: 7 }, frameId: 0, url: "https://site.test/" })).toBe(false); // content script
    expect(relay.handle(message, { tab: { id: 7 }, frameId: 3, url: "https://evil.test/panel/panel.html" })).toBe(false);
    expect(relay.handle(message, { frameId: 0, url: PANEL_URL })).toBe(false); // panel URL opened as its own tab/page, no tab
    expect(relay.handle(message, { tab: { id: 7 }, frameId: 0, url: PANEL_URL })).toBe(false); // top-level, not the embedded frame
    expect(relay.handle({ type: "pxxl:other" }, panelSender)).toBe(false);
    expect(tabs.sendMessage).not.toHaveBeenCalled();
  });

  it("tells the panel which tab it is in", () => {
    const { relay } = newRelay();
    expect(relay.tabOf(panelSender)).toEqual({ id: 7, url: "https://site.test/" });
    expect(relay.tabOf({ tab: { id: 7 }, frameId: 0, url: "https://site.test/" })).toBeNull();
    expect(isPanelSender(undefined, PANEL_URL)).toBe(false);
  });
});

describe("panel helpers", () => {
  it("labels chips with the tag and a short text", () => {
    document.body.innerHTML = `<h2 id="a">  Hello   brave new world of long headings  </h2><div id="b"></div>`;
    expect(chipLabel(document.getElementById("a"))).toBe("h2 “Hello brave new world of”");
    expect(chipLabel(document.getElementById("b"))).toBe("div");
  });

  it("keeps a dragged panel inside the viewport", () => {
    const size = { width: 380 };
    const viewport = { width: 1000, height: 700 };
    expect(clampPosition({ left: -50, top: -9 }, size, viewport)).toEqual({ left: 0, top: 0 });
    expect(clampPosition({ left: 900, top: 900 }, size, viewport)).toEqual({ left: 620, top: 652 });
    expect(clampPosition({ left: 10, top: 20 }, size, { width: 300, height: 30 })).toEqual({ left: 0, top: 0 });
  });
});

describe("panel host (content script)", () => {
  let roots;
  let runtime;
  let sent;
  let host;

  beforeEach(() => {
    roots = [];
    // happy-dom does not load iframe pages and reports that on the console for every iframe.
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(window.console, "error").mockImplementation(() => {});
    const attach = Element.prototype.attachShadow;
    vi.spyOn(Element.prototype, "attachShadow").mockImplementation(function (init) {
      const root = attach.call(this, { ...init, mode: "open" }); // open only so the test can look inside
      roots.push({ host: this, root, requested: init.mode });
      return root;
    });
    sent = [];
    runtime = { getURL: (path) => `about:blank#${path}`, sendMessage: vi.fn(async (m) => void sent.push(m)) };
    document.body.innerHTML = `<p id="a">Hello</p><p id="b">World</p>`;
    host = createPanelHost({ runtime });
  });

  afterEach(() => {
    document.querySelectorAll("pxxl-ui").forEach((n) => n.remove());
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  const frame = () => roots[0].root.querySelector("iframe");
  const state = () => sent.filter((m) => m.type === RPC.PAGE_STATE).at(-1);

  it("mounts lazily as a closed, marked host that only contains the extension iframe", () => {
    expect(document.querySelector("pxxl-ui")).toBeNull();
    host.handle({ type: RPC.TOGGLE_PANEL });
    const [{ host: element, requested }] = roots;
    expect(element.localName).toBe("pxxl-ui");
    expect(element.hasAttribute("data-pxxl-ui")).toBe(true);
    expect(requested).toBe("closed");
    expect(frame().getAttribute("src")).toBe("about:blank#panel/panel.html");
    expect(roots[0].root.querySelector("input, textarea")).toBeNull();
    expect(state()).toMatchObject({ open: true, url: location.href, chips: [] });
  });

  it("hides on close requests and toggles", () => {
    host.handle({ type: RPC.TOGGLE_PANEL });
    const box = roots[0].root.querySelector(".box");
    expect(box.hidden).toBe(false);
    host.handle({ type: RPC.PANEL_CLOSE });
    expect(box.hidden).toBe(true);
    expect(state().open).toBe(false);
    host.handle({ type: RPC.TOGGLE_PANEL });
    expect(box.hidden).toBe(false);
  });

  it("replies to the panel's ready message with the current state", () => {
    host.handle({ type: RPC.TOGGLE_PANEL });
    sent.length = 0;
    expect(host.handle({ type: RPC.PANEL_READY })).toBe(true);
    expect(state()).toMatchObject({ open: true });
    expect(host.handle({ type: "pxxl:unknown" })).toBe(false);
  });

  it("runs the picker for the panel and reports picked elements as chips", () => {
    host.handle({ type: RPC.PICKER_START }); // closed panel: ignored
    expect(document.querySelector("[data-pxxl-ui]:not(pxxl-ui)")).toBeNull();
    host.handle({ type: RPC.TOGGLE_PANEL });
    host.handle({ type: RPC.PICKER_START });
    expect(roots[0].root.querySelector(".box").style.visibility).toBe("hidden");
    document.getElementById("a").dispatchEvent(new window.MouseEvent("click", { bubbles: true, cancelable: true }));
    expect(roots[0].root.querySelector(".box").style.visibility).toBe("");
    expect(state().chips).toEqual([{ id: 1, label: "p “Hello”" }]);
    expect(host.pickedElements()).toEqual([document.getElementById("a")]);

    host.handle({ type: RPC.PICKER_REMOVE, id: 1 });
    expect(state().chips).toEqual([]);
    expect(host.pickedElements()).toEqual([]);
  });

  it("forgets picked elements that left the page and tells the panel", () => {
    host.handle({ type: RPC.TOGGLE_PANEL });
    host.handle({ type: RPC.PICKER_START });
    document.getElementById("b").dispatchEvent(new window.MouseEvent("click", { bubbles: true, cancelable: true }));
    document.getElementById("b").remove();
    expect(host.pickedElements()).toEqual([]);
    expect(state().chips).toEqual([]);
  });

  it("throws away a frame the page navigated elsewhere", () => {
    host.handle({ type: RPC.TOGGLE_PANEL });
    const first = frame();
    first.dispatchEvent(new Event("load")); // the panel's own load
    expect(frame()).toBe(first);
    first.dispatchEvent(new Event("load")); // someone navigated it
    expect(first.isConnected).toBe(false);
    expect(roots[0].root.querySelectorAll("iframe")).toHaveLength(1);
    expect(frame()).not.toBe(first);
  });

  it("explains itself when the panel page never loads (blocked by the site)", () => {
    vi.useFakeTimers();
    host.handle({ type: RPC.TOGGLE_PANEL });
    vi.advanceTimersByTime(5100);
    expect(roots[0].root.querySelector(".blocked")).not.toBeNull();
    expect(frame().hidden).toBe(true);
    host.handle({ type: RPC.PANEL_READY }); // it did load, just slowly
    expect(roots[0].root.querySelector(".blocked")).toBeNull();
    expect(frame().hidden).toBe(false);
  });
});
