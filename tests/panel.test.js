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
    for (const type of [RPC.PICKER_DONE, RPC.PICKER_CANCEL, RPC.PICKER_HIGHLIGHT, RPC.PICKER_REVEAL, RPC.PICKER_CLEAR]) {
      expect(relay.handle({ type, id: 2 }, panelSender)).toBe(true);
    }
    expect(tabs.sendMessage).toHaveBeenCalledWith(7, { type: RPC.PICKER_REMOVE, id: 4 }, { frameId: 0 });
    relay.handle({ type: RPC.PICKER_CLEAR, ids: [1, 2], evil: 1 }, panelSender);
    expect(tabs.sendMessage).toHaveBeenLastCalledWith(7, { type: RPC.PICKER_CLEAR, ids: [1, 2] }, { frameId: 0 });
    relay.handle({ type: RPC.PICKER_CLEAR, ids: [1, "x"] }, panelSender);
    expect(tabs.sendMessage).toHaveBeenLastCalledWith(7, { type: RPC.PICKER_CLEAR }, { frameId: 0 });
    relay.handle({ type: RPC.PICKER_REMOVE, id: "<script>" }, panelSender);
    expect(tabs.sendMessage).toHaveBeenLastCalledWith(7, { type: RPC.PICKER_REMOVE }, { frameId: 0 });
  });

  it("answers the panel only once the content script has handled the request", async () => {
    const respond = vi.fn();
    let release;
    const tabs = { sendMessage: vi.fn(() => new Promise((resolve) => (release = resolve))) };
    const relay = createPanelRelay({ tabs, panelUrl: PANEL_URL });
    relay.handle({ type: RPC.PICKER_REMOVE, id: 1 }, panelSender, respond);
    await Promise.resolve();
    expect(respond).not.toHaveBeenCalled();
    release({ ok: true });
    await vi.waitFor(() => expect(respond).toHaveBeenCalledWith({ ok: true }));
    const failing = createPanelRelay({ tabs: { sendMessage: vi.fn(async () => Promise.reject(new Error("no tab"))) }, panelUrl: PANEL_URL });
    const respondFail = vi.fn();
    failing.handle({ type: RPC.PICKER_REMOVE, id: 1 }, panelSender, respondFail);
    await vi.waitFor(() => expect(respondFail).toHaveBeenCalledWith({ ok: false }));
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

  it("re-sends the page state of a tab's top frame to that tab, and nothing else", () => {
    const { tabs, relay } = newRelay();
    const state = { type: RPC.PAGE_STATE, open: true, url: "https://site.test/", picking: false, chips: [{ id: 1, label: "p" }], evil: "x" };
    const content = { tab: { id: 7 }, frameId: 0, url: "https://site.test/" };
    expect(relay.handleState(state, content)).toBe(true);
    expect(tabs.sendMessage).toHaveBeenCalledWith(7, { type: RPC.PAGE_STATE, tabId: 7, open: true, url: "https://site.test/", picking: false, chips: [{ id: 1, label: "p" }] });
    tabs.sendMessage.mockClear();
    expect(relay.handleState(state, { ...content, frameId: 2 })).toBe(false); // a frame inside the page
    expect(relay.handleState(state, { tab: { id: 7 }, frameId: 0, url: PANEL_URL })).toBe(false); // the panel itself
    expect(relay.handleState(state, { frameId: 0, url: "chrome-extension://abc/options.html" })).toBe(false); // no tab
    expect(relay.handleState({ type: "pxxl:other" }, content)).toBe(false);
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
    host = createPanelHost({ runtime, overlayMode: "open", isTrusted: () => true }); // happy-dom events are never trusted
  });

  afterEach(() => {
    host.handle({ type: RPC.PICKER_CLEAR });
    document.querySelectorAll("pxxl-ui, pxxl-overlay").forEach((n) => n.remove());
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
    expect(state()).toMatchObject({ open: true, url: location.href, picking: false, chips: [] });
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

  const click = (id, init = {}) => document.getElementById(id).dispatchEvent(new window.MouseEvent("click", { bubbles: true, cancelable: true, ...init }));
  const marksRoot = () => document.querySelector("pxxl-overlay")?.shadowRoot;
  const badges = () => [...(marksRoot()?.querySelectorAll(".badge") ?? [])].map((b) => b.textContent);
  const box = () => roots[0].root.querySelector(".box");

  it("runs the picker for the panel, shrinking the frame while it runs, and reports picked elements as chips", () => {
    host.handle({ type: RPC.PICKER_START }); // closed panel: ignored
    expect(document.querySelector("pxxl-overlay")).toBeNull();
    host.handle({ type: RPC.TOGGLE_PANEL });
    host.handle({ type: RPC.PICKER_START });
    expect(box().hasAttribute("data-picking")).toBe(true);
    expect(state().picking).toBe(true);
    click("a");
    expect(box().hasAttribute("data-picking")).toBe(false);
    expect(state()).toMatchObject({ picking: false, chips: [{ id: 1, label: "p “Hello”" }] });
    expect(host.pickedElements()).toEqual([document.getElementById("a")]);
    expect(badges()).toEqual(["1"]); // the mark stays after picking ends

    host.handle({ type: RPC.PICKER_REMOVE, id: 1 });
    expect(state().chips).toEqual([]);
    expect(host.pickedElements()).toEqual([]);
    expect(marksRoot()).toBeUndefined(); // overlay gone with its last node
  });

  it("does not let a page script fake a pick, a Shift+click, Enter or Escape (real events only)", () => {
    const real = createPanelHost({ runtime, overlayMode: "open" }); // default trust check
    real.handle({ type: RPC.TOGGLE_PANEL });
    real.handle({ type: RPC.PICKER_START });
    click("a");
    click("b", { shiftKey: true });
    document.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    document.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    expect(real.pickedElements()).toEqual([]);
    expect(state().picking).toBe(true); // still picking: nothing ended it
    expect(state().chips).toEqual([]);
    real.handle({ type: RPC.PANEL_CLOSE });
    document.querySelectorAll("pxxl-ui").forEach((n) => n.remove());
  });

  it("numbers marks in chip order, toggles with shift+click and renumbers after a removal", () => {
    host.handle({ type: RPC.TOGGLE_PANEL });
    host.handle({ type: RPC.PICKER_START });
    click("a", { shiftKey: true });
    click("b", { shiftKey: true });
    expect(state().picking).toBe(true);
    expect(badges()).toEqual(["1", "2"]);
    click("a", { shiftKey: true }); // already picked: taken back out
    expect(state().chips.map((c) => c.id)).toEqual([2]);
    expect(badges()).toEqual(["1"]);
    click("a"); // plain click picks and ends
    expect(state().chips.map((c) => c.id)).toEqual([2, 3]);
    expect(badges()).toEqual(["1", "2"]);
    expect(state().picking).toBe(false);
  });

  it("does not pick the same element twice", () => {
    host.handle({ type: RPC.TOGGLE_PANEL });
    host.handle({ type: RPC.PICKER_START });
    click("a");
    host.handle({ type: RPC.PICKER_START });
    click("a");
    expect(state().chips).toHaveLength(1);
  });

  it("cancel takes back what this round picked, done keeps it", () => {
    host.handle({ type: RPC.TOGGLE_PANEL });
    host.handle({ type: RPC.PICKER_START });
    click("a");
    host.handle({ type: RPC.PICKER_START });
    click("b", { shiftKey: true });
    host.handle({ type: RPC.PICKER_CANCEL });
    expect(state()).toMatchObject({ picking: false, chips: [{ id: 1 }] });
    host.handle({ type: RPC.PICKER_START });
    click("b", { shiftKey: true });
    host.handle({ type: RPC.PICKER_DONE });
    expect(state().chips.map((c) => c.id)).toEqual([1, 3]);
    host.handle({ type: RPC.PICKER_CANCEL }); // not picking: nothing to take back
    expect(state().chips).toHaveLength(2);
  });

  it("escape in the page cancels the round", () => {
    host.handle({ type: RPC.TOGGLE_PANEL });
    host.handle({ type: RPC.PICKER_START });
    click("a", { shiftKey: true });
    document.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    expect(state()).toMatchObject({ picking: false, chips: [] });
    expect(box().hasAttribute("data-picking")).toBe(false);
  });

  it("emphasizes a mark for a chip, and clears the selection when asked", () => {
    host.handle({ type: RPC.TOGGLE_PANEL });
    host.handle({ type: RPC.PICKER_START });
    click("a");
    const outline = () => marksRoot().querySelector(".outline");
    host.handle({ type: RPC.PICKER_HIGHLIGHT, id: 1 });
    expect(outline().classList.contains("hot")).toBe(true);
    host.handle({ type: RPC.PICKER_HIGHLIGHT });
    expect(outline().classList.contains("hot")).toBe(false);
    const scrollIntoView = vi.fn();
    document.getElementById("a").scrollIntoView = scrollIntoView;
    host.handle({ type: RPC.PICKER_REVEAL, id: 1 });
    expect(scrollIntoView).toHaveBeenCalled();
    host.handle({ type: RPC.PICKER_CLEAR });
    expect(state().chips).toEqual([]);
    expect(marksRoot()).toBeUndefined();
  });

  it("clears only the elements named, and everything when none are named", () => {
    host.handle({ type: RPC.TOGGLE_PANEL });
    host.handle({ type: RPC.PICKER_START });
    click("a", { shiftKey: true });
    click("b", { shiftKey: true });
    host.handle({ type: RPC.PICKER_DONE });
    host.handle({ type: RPC.PICKER_CLEAR, ids: [1] });
    expect(state().chips.map((c) => c.id)).toEqual([2]);
    host.handle({ type: RPC.PICKER_CLEAR });
    expect(state().chips).toEqual([]);
  });

  it("puts the marks back when the page removes the overlay while picks remain", () => {
    vi.useFakeTimers();
    host.handle({ type: RPC.TOGGLE_PANEL });
    host.handle({ type: RPC.PICKER_START });
    click("a");
    document.querySelector("pxxl-overlay").remove();
    expect(document.querySelector("pxxl-overlay")).toBeNull();
    vi.advanceTimersByTime(500);
    expect(document.querySelector("pxxl-overlay")).not.toBeNull();
    expect(badges()).toEqual(["1"]);
  });

  it("hides the marks with the panel and brings them back", () => {
    host.handle({ type: RPC.TOGGLE_PANEL });
    // happy-dom lays nothing out; give the element a box so its mark has somewhere to be.
    document.getElementById("a").getBoundingClientRect = () => ({ left: 40, top: 60, right: 140, bottom: 90, width: 100, height: 30 });
    host.handle({ type: RPC.PICKER_START });
    click("a");
    const outline = () => marksRoot().querySelector(".outline");
    expect(outline().style).toMatchObject({ left: "40px", top: "60px", width: "100px", height: "30px" });
    host.handle({ type: RPC.PANEL_CLOSE });
    expect(outline().style.display).toBe("none");
    expect(host.pickedElements()).toHaveLength(1); // the selection itself stays
    host.handle({ type: RPC.TOGGLE_PANEL });
    expect(outline().style.display).not.toBe("none");
  });

  it("leaves no overlay in what the page can query, and rules never match it", () => {
    host.handle({ type: RPC.TOGGLE_PANEL });
    host.handle({ type: RPC.PICKER_START });
    click("a");
    expect(document.querySelectorAll("div, [class]")).toHaveLength(0);
    expect(document.querySelector("pxxl-overlay").hasAttribute("data-pxxl-ui")).toBe(true);
  });

  it("forgets picked elements that left the page, drops their marks and tells the panel", () => {
    host.handle({ type: RPC.TOGGLE_PANEL });
    host.handle({ type: RPC.PICKER_START });
    click("b");
    document.getElementById("b").remove();
    expect(host.pickedElements()).toEqual([]);
    expect(state().chips).toEqual([]);
    expect(marksRoot()).toBeUndefined();
  });

  it("drops a mark when its element leaves, even if nobody asks for the selection", () => {
    vi.useFakeTimers();
    host.handle({ type: RPC.TOGGLE_PANEL });
    host.handle({ type: RPC.PICKER_START });
    click("b");
    document.getElementById("b").remove();
    vi.advanceTimersByTime(500);
    expect(state().chips).toEqual([]);
    expect(marksRoot()).toBeUndefined();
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
