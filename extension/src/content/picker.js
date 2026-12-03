// Point-and-click element picker. The page never sees these clicks (we swallow them in the capture phase).

import { placeOver } from "./overlay.js";
import { elementLabel } from "./snapshot.js";

const MAX_CLIMB = 3;
const INTERACTIVE_TAGS = new Set(["a", "button", "input", "select", "textarea", "summary", "label"]);
const INTERACTIVE_ROLES = new Set(["button", "link", "checkbox", "menuitem", "tab", "switch", "option", "radio"]);
// Events the page could react to besides `click`; blocked so picking does not trigger site behaviour.
const SWALLOWED_EVENTS = ["mousedown", "mouseup", "dblclick", "auxclick", "contextmenu"];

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
 * @param {{
 *   document: Document, window: Window, overlay: ReturnType<typeof import("./overlay.js").createOverlay>,
 *   onPick: (el: Element, info: {additive: boolean}) => void, onDone: () => void, onCancel: () => void,
 * }} options
 * Click picks one element and ends picking; shift+click picks one and keeps going; Enter ends picking (keeping what
 * was picked, `onDone`); Escape abandons it (`onCancel`). Only the hover box is drawn here: picked elements are
 * marked by marks.js.
 */
export function createPicker({ document, window, overlay, onPick, onDone = () => {}, onCancel, isTrusted = (event) => event.isTrusted }) {
  let active = false;
  let hovered = null;
  let box = null;
  let label = null;
  let shiftTarget = null;
  let pickedOnPointerUp = false;
  const cleanups = [];

  function showHover(target) {
    hovered = target;
    if (!target) {
      box.style.display = label.style.display = "none";
      return;
    }
    const r = target.getBoundingClientRect();
    placeOver(box, r);
    box.style.display = label.style.display = "block";
    label.textContent = elementLabel(target);
    label.style.left = `${Math.max(0, r.left)}px`;
    label.style.top = `${r.top >= 22 ? r.top - 22 : r.bottom + 2}px`;
  }

  const repositionHover = () => hovered && showHover(hovered);

  function listen(type, handler) {
    document.addEventListener(type, handler, true);
    cleanups.push(() => document.removeEventListener(type, handler, true));
  }

  /** Page scripts can dispatch any event; only the user's own input may change what is picked. */
  const only = (handler) => (event) => {
    if (isTrusted(event)) handler(event);
  };

  const swallow = (event) => {
    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation();
  };

  const isOurs = (el) => Boolean(el.closest("[data-pxxl-ui]"));

  function onMove(event) {
    const target = resolvePickTarget(event.target);
    showHover(target && !isOurs(target) ? target : null);
  }

  function onPointerDown(event) {
    swallow(event);
    pickedOnPointerUp = false;
    shiftTarget = event.button === 0 && event.shiftKey ? resolvePickTarget(event.target) : null;
  }

  function onPointerUp(event) {
    swallow(event);
    // Zen uses Shift+click on links for split view and may consume the click.
    const el = resolvePickTarget(event.target);
    if (event.button === 0 && el && el === shiftTarget && !isOurs(el)) {
      pickedOnPointerUp = true;
      onPick(el, { additive: true });
    }
    shiftTarget = null;
  }

  function onClick(event) {
    swallow(event);
    if (pickedOnPointerUp && event.detail > 0) {
      pickedOnPointerUp = false;
      return;
    }
    const el = resolvePickTarget(event.target);
    if (!el || isOurs(el)) return;
    if (event.shiftKey) {
      onPick(el, { additive: true });
    } else {
      stop();
      onPick(el, { additive: false });
    }
  }

  function onKeyDown(event) {
    if (event.key !== "Escape" && event.key !== "Enter") return;
    swallow(event);
    stop();
    (event.key === "Enter" ? onDone : onCancel)();
  }

  function start() {
    if (active) return;
    active = true;
    box = overlay.create("hover");
    label = overlay.create("label");
    showHover(null);
    listen("mousemove", only(onMove));
    listen("mouseout", only((event) => event.relatedTarget || showHover(null))); // the pointer left the page
    listen("pointerdown", only(onPointerDown));
    listen("pointerup", only(onPointerUp));
    listen("click", only(onClick));
    listen("keydown", only(onKeyDown));
    SWALLOWED_EVENTS.forEach((type) => listen(type, only(swallow)));
    window.addEventListener("scroll", repositionHover, true);
    window.addEventListener("resize", repositionHover);
    cleanups.push(() => {
      window.removeEventListener("scroll", repositionHover, true);
      window.removeEventListener("resize", repositionHover);
    });
  }

  function stop() {
    if (!active) return;
    active = false;
    hovered = null;
    shiftTarget = null;
    pickedOnPointerUp = false;
    cleanups.splice(0).forEach((fn) => fn());
    overlay.remove(box);
    overlay.remove(label);
    box = label = null;
  }

  return { start, stop, isActive: () => active };
}
