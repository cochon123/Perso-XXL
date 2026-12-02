// Point-and-click element picker. Click picks one element and stops; shift+click
// adds an element and keeps picking; Escape cancels. The page never sees these
// clicks (we swallow them in the capture phase).

import { elementLabel } from "./snapshot.js";

const ACCENT = "#ff2d7a";
const MAX_CLIMB = 3;
const INTERACTIVE_TAGS = new Set(["a", "button", "input", "select", "textarea", "summary", "label"]);
const INTERACTIVE_ROLES = new Set(["button", "link", "checkbox", "menuitem", "tab", "switch", "option", "radio"]);
// Events the page could react to besides `click`; blocked so picking does not trigger site behaviour.
const SWALLOWED_EVENTS = ["pointerdown", "pointerup", "mousedown", "mouseup", "dblclick", "auxclick", "contextmenu"];

const isInteractive = (el) =>
  INTERACTIVE_TAGS.has(el.localName) || INTERACTIVE_ROLES.has(el.getAttribute("role") || "");
const hasText = (el) => (el.textContent || "").trim().length > 0;

/** Clicks often land on decorative inner nodes: prefer a nearby ancestor with text or interactivity. */
export function resolvePickTarget(node) {
  const start = node?.nodeType === 1 ? node : node?.parentElement;
  if (!start || hasText(start) || isInteractive(start)) return start ?? null;
  let candidate = start.parentElement;
  for (let level = 1; candidate && level <= MAX_CLIMB; level++, candidate = candidate.parentElement) {
    if (candidate.localName === "body" || candidate.localName === "html") break;
    if (hasText(candidate) || isInteractive(candidate)) return candidate;
  }
  return start;
}

/**
 * @param {{document: Document, window: Window, onPick: (el: Element, info: {additive: boolean}) => void, onCancel: () => void}} options
 */
export function createPicker({ document, window, onPick, onCancel }) {
  let active = false;
  let hovered = null;
  let box = null;
  let label = null;
  let marks = []; // [{ el, box }] shift+click selections
  const cleanups = [];

  function createBox(fill) {
    const el = document.createElement("div");
    el.setAttribute("data-pxxl-ui", "");
    el.style.cssText =
      `position:fixed;pointer-events:none;z-index:2147483646;box-sizing:border-box;` +
      `outline:2px solid ${ACCENT};outline-offset:-1px;background:${fill};transition:none;`;
    document.documentElement.appendChild(el);
    return el;
  }

  function createLabel() {
    const el = document.createElement("div");
    el.setAttribute("data-pxxl-ui", "");
    el.style.cssText =
      `position:fixed;pointer-events:none;z-index:2147483647;max-width:60vw;overflow:hidden;` +
      `text-overflow:ellipsis;white-space:nowrap;padding:2px 6px;border-radius:3px;` +
      `font:11px/16px ui-monospace,monospace;color:#fff;background:${ACCENT};`;
    document.documentElement.appendChild(el);
    return el;
  }

  function position(target, el) {
    const r = target.getBoundingClientRect();
    Object.assign(el.style, { left: `${r.left}px`, top: `${r.top}px`, width: `${r.width}px`, height: `${r.height}px` });
    return r;
  }

  function showHover(target) {
    hovered = target;
    if (!target) {
      box.style.display = label.style.display = "none";
      return;
    }
    const r = position(target, box);
    box.style.display = label.style.display = "block";
    label.textContent = elementLabel(target);
    label.style.left = `${Math.max(0, r.left)}px`;
    label.style.top = `${r.top >= 22 ? r.top - 22 : r.bottom + 2}px`;
  }

  const repositionAll = () => {
    if (hovered) showHover(hovered);
    marks.forEach((m) => position(m.el, m.box));
  };

  function listen(type, handler) {
    document.addEventListener(type, handler, true);
    cleanups.push(() => document.removeEventListener(type, handler, true));
  }

  const swallow = (event) => {
    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation();
  };

  function onMove(event) {
    const target = resolvePickTarget(event.target);
    showHover(target && !target.closest("[data-pxxl-ui]") ? target : null);
  }

  function onClick(event) {
    swallow(event);
    const el = resolvePickTarget(event.target);
    if (!el || el.closest("[data-pxxl-ui]")) return;
    if (event.shiftKey) {
      marks.push({ el, box: createBox("rgba(255,45,122,0.18)") });
      position(el, marks[marks.length - 1].box);
      onPick(el, { additive: true });
    } else {
      stop();
      onPick(el, { additive: false });
    }
  }

  function onKeyDown(event) {
    if (event.key !== "Escape") return;
    swallow(event);
    stop();
    onCancel();
  }

  function start() {
    if (active) return;
    active = true;
    box = createBox("rgba(255,45,122,0.10)");
    label = createLabel();
    showHover(null);
    listen("mousemove", onMove);
    listen("click", onClick);
    listen("keydown", onKeyDown);
    SWALLOWED_EVENTS.forEach((type) => listen(type, swallow));
    window.addEventListener("scroll", repositionAll, true);
    window.addEventListener("resize", repositionAll);
    cleanups.push(() => {
      window.removeEventListener("scroll", repositionAll, true);
      window.removeEventListener("resize", repositionAll);
    });
  }

  function stop() {
    if (!active) return;
    active = false;
    hovered = null;
    cleanups.splice(0).forEach((fn) => fn());
    [box, label, ...marks.map((m) => m.box)].forEach((el) => el.remove());
    box = label = null;
    marks = [];
  }

  return { start, stop, isActive: () => active };
}
