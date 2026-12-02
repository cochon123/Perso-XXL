// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPicker, resolvePickTarget } from "../extension/src/content/picker.js";

let picker;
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
  picker = createPicker({ document, window, onPick, onCancel });
});

afterEach(() => picker.stop());

describe("resolvePickTarget", () => {
  it("climbs from decorative nodes to text or interactive ancestors, at most 3 levels", () => {
    expect(resolvePickTarget(document.getElementById("deco")).id).toBe("link");
    expect(resolvePickTarget(document.getElementById("bold")).id).toBe("bold");
    expect(resolvePickTarget(document.getElementById("empty-deepest")).id).toBe("empty-deepest");
  });
});

describe("createPicker", () => {
  it("adds and removes its own ui", () => {
    expect(picker.isActive()).toBe(false);
    picker.start();
    expect(picker.isActive()).toBe(true);
    const ui = [...document.querySelectorAll("[data-pxxl-ui]")];
    expect(ui.length).toBeGreaterThanOrEqual(2);
    expect(ui.every((el) => el.style.pointerEvents === "none")).toBe(true);
    picker.stop();
    expect(document.querySelectorAll("[data-pxxl-ui]")).toHaveLength(0);
    expect(picker.isActive()).toBe(false);
  });

  it("highlights the hovered element with a label", () => {
    picker.start();
    fire(document.getElementById("text"), "mousemove");
    expect(document.documentElement.textContent).toContain("p#text");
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

  it("does nothing after stop", () => {
    picker.start();
    picker.stop();
    const event = fire(document.getElementById("text"), "click");
    expect(event.defaultPrevented).toBe(false);
    expect(onPick).not.toHaveBeenCalled();
  });
});
