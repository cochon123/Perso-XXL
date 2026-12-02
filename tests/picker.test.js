// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createOverlay } from "../extension/src/content/overlay.js";
import { createPicker, resolvePickTarget } from "../extension/src/content/picker.js";

let picker;
let overlay;
let onDone;
let onPick;
let onCancel;

const fire = (el, type, init = {}) => {
  const event = new window.MouseEvent(type, { bubbles: true, cancelable: true, ...init });
  el.dispatchEvent(event);
  return event;
};

beforeEach(() => {
  document.body.innerHTML = `
    <a id="link" href="/x"><span id="deco"></span></a>
    <p id="text">Hello <b id="bold">world</b></p>
    <div id="empty"><div id="empty-inner"><div id="empty-deepest"></div></div></div>`;
  onPick = vi.fn();
  onCancel = vi.fn();
  onDone = vi.fn();
  overlay = createOverlay({ document, mode: "open" });
  picker = createPicker({ document, window, overlay, onPick, onDone, onCancel });
});

/** Our nodes live in the overlay's shadow root, out of reach of the page's own queries. */
const overlayRoot = () => document.querySelector("pxxl-overlay")?.shadowRoot ?? null;

afterEach(() => picker.stop());

describe("resolvePickTarget", () => {
  it("climbs from decorative nodes to text or interactive ancestors, at most 3 levels", () => {
    expect(resolvePickTarget(document.getElementById("deco")).id).toBe("link");
    expect(resolvePickTarget(document.getElementById("bold")).id).toBe("bold");
    expect(resolvePickTarget(document.getElementById("empty-deepest")).id).toBe("empty-deepest");
  });
});

describe("createPicker", () => {
  it("draws in an overlay the page cannot query, and cleans it up", () => {
    expect(picker.isActive()).toBe(false);
    picker.start();
    expect(picker.isActive()).toBe(true);
    const host = document.querySelector("pxxl-overlay");
    expect(host.hasAttribute("data-pxxl-ui")).toBe(true);
    expect(document.querySelectorAll("div")).toHaveLength(3); // the fixture's own divs only
    expect(overlayRoot().querySelectorAll("div").length).toBeGreaterThanOrEqual(2);
    picker.stop();
    expect(document.querySelector("pxxl-overlay")).toBeNull();
    expect(picker.isActive()).toBe(false);
  });

  it("highlights the hovered element with a label", () => {
    picker.start();
    fire(document.getElementById("text"), "mousemove");
    expect(overlayRoot().textContent).toContain("p#text");
    expect(overlayRoot().querySelector(".hover").style.display).toBe("block");
  });

  it("ignores the pointer over its own ui", () => {
    picker.start();
    fire(document.querySelector("pxxl-overlay"), "mousemove");
    expect(overlayRoot().querySelector(".hover").style.display).toBe("none");
  });

  it("picks on click, swallows the event and stops", () => {
    picker.start();
    const pageHandler = vi.fn();
    document.getElementById("link").addEventListener("click", pageHandler);
    const event = fire(document.getElementById("deco"), "click");
    expect(event.defaultPrevented).toBe(true);
    expect(pageHandler).not.toHaveBeenCalled();
    expect(onPick).toHaveBeenCalledTimes(1);
    expect(onPick.mock.calls[0][0].id).toBe("link");
    expect(picker.isActive()).toBe(false);
  });

  it("shift+click adds without stopping", () => {
    picker.start();
    fire(document.getElementById("text"), "click", { shiftKey: true });
    expect(picker.isActive()).toBe(true);
    fire(document.getElementById("link"), "click");
    expect(onPick.mock.calls.map(([el]) => el.id)).toEqual(["text", "link"]);
    expect(onPick.mock.calls[0][1]).toEqual({ additive: true });
  });

  it("escape cancels", () => {
    picker.start();
    document.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(picker.isActive()).toBe(false);
    expect(onPick).not.toHaveBeenCalled();
  });

  it("enter ends picking and keeps what was picked", () => {
    picker.start();
    document.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    expect(onDone).toHaveBeenCalledTimes(1);
    expect(onCancel).not.toHaveBeenCalled();
    expect(picker.isActive()).toBe(false);
  });

  it("does nothing after stop", () => {
    picker.start();
    picker.stop();
    const event = fire(document.getElementById("text"), "click");
    expect(event.defaultPrevented).toBe(false);
    expect(onPick).not.toHaveBeenCalled();
  });
});
