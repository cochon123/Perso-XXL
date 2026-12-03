// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createMarks } from "../extension/src/content/marks.js";
import { createOverlay } from "../extension/src/content/overlay.js";

let overlay;
let marks;
let gone;

const box = (left, top, width, height) => ({ left, top, width, height, right: left + width, bottom: top + height });
const el = (id, rect) => {
  const node = document.getElementById(id);
  node.getBoundingClientRect = () => rect;
  return node;
};
const root = () => document.querySelector("pxxl-overlay")?.shadowRoot;
const badges = () => [...root().querySelectorAll(".badge")].map((b) => b.textContent);

beforeEach(() => {
  document.body.innerHTML = `<p id="a">A</p><p id="b">B</p>`;
  window.innerWidth = 1000;
  window.innerHeight = 800;
  overlay = createOverlay({ document, mode: "open" });
  gone = vi.fn();
  marks = createMarks({ window, overlay, onGone: gone });
});

afterEach(() => {
  marks.sync([]);
  document.querySelectorAll("pxxl-overlay").forEach((n) => n.remove());
  vi.useRealTimers();
});

describe("overlay", () => {
  it("is one marked host, created on demand and removed with its last node", () => {
    expect(document.querySelector("pxxl-overlay")).toBeNull();
    const first = overlay.create("badge", "1");
    const second = overlay.create("outline");
    expect(document.querySelectorAll("pxxl-overlay")).toHaveLength(1);
    expect(document.querySelector("pxxl-overlay").hasAttribute("data-pxxl-ui")).toBe(true);
    overlay.remove(first);
    expect(document.querySelector("pxxl-overlay")).not.toBeNull();
    overlay.remove(second);
    expect(document.querySelector("pxxl-overlay")).toBeNull();
  });

  it("styles itself with an adopted stylesheet, never a <style> element (strict CSP)", () => {
    overlay.create("badge", "1");
    expect(root().querySelector("style")).toBeNull();
    expect(root().adoptedStyleSheets).toHaveLength(1);
    expect(document.querySelector("style")).toBeNull();
  });

  it("comes back when the page removes it", () => {
    overlay.create("badge", "1");
    document.querySelector("pxxl-overlay").remove();
    overlay.create("outline");
    expect(document.querySelector("pxxl-overlay")).not.toBeNull();
  });
});

describe("marks", () => {
  it("draws a numbered badge and an outline over each picked element, in order", () => {
    const a = el("a", box(10, 100, 200, 40));
    const b = el("b", box(10, 300, 100, 20));
    marks.sync([{ id: 7, el: a }, { id: 9, el: b }]);
    expect(badges()).toEqual(["1", "2"]);
    const outline = root().querySelector(".outline");
    expect(outline.style).toMatchObject({ left: "10px", top: "100px", width: "200px", height: "40px" });
    // Dropping the first renumbers the second.
    marks.sync([{ id: 9, el: b }]);
    expect(badges()).toEqual(["1"]);
    expect(root().querySelectorAll(".outline")).toHaveLength(1);
  });

  it("follows scroll and resize", async () => {
    let top = 100;
    const a = document.getElementById("a");
    a.getBoundingClientRect = () => box(10, top, 200, 40);
    marks.sync([{ id: 1, el: a }]);
    top = 40;
    window.dispatchEvent(new window.Event("scroll"));
    await new Promise((r) => setTimeout(r, 40));
    expect(root().querySelector(".outline").style.top).toBe("40px");
  });

  it("hides the mark of an element that is scrolled out of view or has no box", () => {
    const a = el("a", box(10, 2000, 200, 40));
    const b = el("b", box(0, 0, 0, 0));
    marks.sync([{ id: 1, el: a }, { id: 2, el: b }]);
    expect([...root().querySelectorAll(".outline")].map((o) => o.style.display)).toEqual(["none", "none"]);
  });

  it("reports an element that left the DOM", () => {
    vi.useFakeTimers();
    const a = el("a", box(10, 100, 200, 40));
    marks.sync([{ id: 4, el: a }]);
    a.remove();
    vi.advanceTimersByTime(500);
    expect(gone).toHaveBeenCalledWith([4]);
  });

  it("emphasizes one mark and ignores unknown ids", () => {
    const a = el("a", box(10, 100, 200, 40));
    marks.sync([{ id: 1, el: a }]);
    marks.highlight(1);
    expect(root().querySelector(".outline").classList.contains("hot")).toBe(true);
    expect(root().querySelector(".badge").classList.contains("hot")).toBe(true);
    marks.highlight(99);
    expect(root().querySelector(".outline").classList.contains("hot")).toBe(false);
  });

  it("scrolls the element into view", () => {
    const a = el("a", box(10, 100, 200, 40));
    a.scrollIntoView = vi.fn();
    marks.sync([{ id: 1, el: a }]);
    marks.reveal(1);
    expect(a.scrollIntoView).toHaveBeenCalledWith(expect.objectContaining({ block: "center" }));
  });
});
