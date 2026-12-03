// The in-page half of the chat panel: a frame, not the UI. The chat lives in an extension page (src/panel)
// shown in an iframe, because anything inside the web page's own DOM tree, even a closed shadow root, sees its
// keystrokes (composed events reach the page's capture listeners on window/document). What stays here:
//   - a <pxxl-ui data-pxxl-ui> host (closed shadow root) holding the iframe, and its open/close/drag/position;
//   - the element picker, which has to run in the page, the list of elements picked with it, and their marks
//     (outline + numbered badge, see marks.js);
//   - publishing the page state (open, URL, picking, picked chips) to the panel with runtime messages.
// There is no window.postMessage channel: the page can post messages too. The panel asks for things through
// the background (RPC.PANEL_*, RPC.PICKER_*), which forwards them here with tabs.sendMessage.

import { RPC } from "../common/messages.js";
import styles from "./panel-host.css";
import { attachStylesheet } from "./stylesheet.js";
import { createMarks } from "./marks.js";
import { createOverlay } from "./overlay.js";
import { createPicker } from "./picker.js";

const HOST_TAG = "pxxl-ui";
const PANEL_PAGE = "panel/panel.html";
/** The panel page tells us it loaded; if it never does, the site's security policy probably blocked the frame. */
const READY_TIMEOUT_MS = 5000;

/** The text of a picked element's chip. */
export function chipLabel(el) {
  const text = (el.textContent ?? "").trim().replace(/\s+/g, " ").slice(0, 24);
  return `${el.tagName.toLowerCase()}${text ? ` “${text}”` : ""}`;
}

/** Keep a dragged panel of `size` fully inside `viewport` (at least 48px of its height, the header, stays reachable). */
export function clampPosition({ left, top }, size, viewport) {
  return {
    left: Math.min(Math.max(0, left), Math.max(0, viewport.width - size.width)),
    top: Math.min(Math.max(0, top), Math.max(0, viewport.height - 48)),
  };
}

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key === "class") node.className = value;
    else if (key.startsWith("on")) node.addEventListener(key.slice(2).toLowerCase(), value);
    else if (value === true) node.setAttribute(key, "");
    else if (value !== false && value != null) node.setAttribute(key, value);
  }
  node.append(...children);
  return node;
}

export function createPanelHost({ runtime = chrome.runtime, overlayMode = "closed", isTrusted } = {}) {
  let shadow = null; // built on first open
  let box = null;
  let frame = null;
  let grab = null;
  let blocked = null;
  let open = false;
  let ready = false;
  let loads = 0;
  let readyTimer = 0;
  let picker = null;
  let nextChipId = 1;
  let picked = []; // [{ id, el }]
  let round = new Set(); // ids picked since the picker started, which cancelling takes back
  const overlay = createOverlay({ document, mode: overlayMode });
  const marks = createMarks({ window, overlay, onGone: (ids) => removePicked(ids) });

  const send = (message) => {
    try {
      runtime.sendMessage(message)?.catch?.(() => {});
    } catch {
      // The extension was reloaded under this page; nothing to tell.
    }
  };

  /** Tell the panel (an extension page in this tab) what it cannot see for itself. */
  function publish() {
    send({
      type: RPC.PAGE_STATE,
      open,
      url: location.href,
      picking: Boolean(picker?.isActive()),
      chips: picked.map(({ id, el: node }) => ({ id, label: chipLabel(node) })),
    });
  }

  // ---- mounting
  function mount() {
    const host = document.createElement(HOST_TAG);
    host.setAttribute("data-pxxl-ui", "");
    shadow = host.attachShadow({ mode: "closed" });
    grab = el("div", { class: "grab", onPointerdown: startDrag, onDblclick: resetPosition });
    box = el("div", { class: "box", hidden: true }, grab);
    buildFrame();
    shadow.append(box);
    attachStylesheet(shadow, styles);
    document.documentElement.append(host);
  }

  function buildFrame() {
    loads = 0;
    ready = false;
    frame = el("iframe", {
      src: runtime.getURL(PANEL_PAGE),
      title: "Perso XXL",
      referrerpolicy: "no-referrer",
      // The panel's "Copy" buttons use the Clipboard API, which a cross-origin frame may not use otherwise.
      allow: "clipboard-write",
    });
    // The page can still reach the frame as `window.frames[n]` and navigate it somewhere else, which would put the
    // page's own content under our chrome. The panel loads exactly once, so any later load is thrown away.
    frame.addEventListener("load", () => {
      loads += 1;
      if (loads > 1) {
        frame.remove();
        buildFrame();
        if (open) frame.focus();
      }
    });
    box.append(frame);
    clearTimeout(readyTimer);
    readyTimer = setTimeout(showBlocked, READY_TIMEOUT_MS);
  }

  function showBlocked() {
    if (ready || blocked) return;
    frame.hidden = true;
    grab.hidden = true;
    blocked = el(
      "div",
      { class: "blocked", role: "dialog", "aria-label": "Perso XXL" },
      el("strong", {}, "Perso XXL can’t open here"),
      el("p", {}, "This site’s security policy is blocking the panel. Describe your change from your AI agent or the settings page instead."),
      el("button", { type: "button", onClick: () => send({ type: RPC.OPEN_OPTIONS }) }, "Open settings"),
      el("button", { type: "button", onClick: () => setOpen(false) }, "Close"),
    );
    box.append(blocked);
  }

  function onReady() {
    ready = true;
    clearTimeout(readyTimer);
    if (blocked) {
      blocked.remove();
      blocked = null;
      frame.hidden = false;
      grab.hidden = false;
    }
    publish();
  }

  // ---- open / close
  function setOpen(next) {
    if (next && !shadow) mount();
    if (!shadow) return;
    open = next;
    box.hidden = !next;
    marks.setVisible(next);
    if (next) frame.focus();
    else stopPicking({ discard: false });
    publish();
  }

  // ---- picker
  function startPicker() {
    if (!open || picker?.isActive()) return;
    picker ??= createPicker({
      document,
      window,
      overlay,
      isTrusted,
      onPick: (node, { additive }) => {
        const known = picked.find((entry) => entry.el === node);
        if (known && additive) {
          // Shift+click on a picked element takes it back out.
          removePicked([known.id]);
        } else if (!known) {
          const id = nextChipId++;
          picked.push({ id, el: node });
          round.add(id);
          syncPicked();
        }
        if (!additive) pickingEnded();
        else publish();
      },
      onDone: pickingEnded,
      onCancel: () => {
        discardRound();
        pickingEnded();
      },
    });
    round = new Set();
    // The panel shrinks to a strip (its pick button pressed, with the hint) so the page stays visible. Keys must
    // reach the page (Escape / Enter end picking), not the iframe.
    box.dataset.picking = "";
    frame.blur();
    window.focus();
    picker.start();
    publish();
  }

  /** The picker ended on its own (a plain click, Enter or Escape): give the panel back. */
  function pickingEnded() {
    delete box.dataset.picking;
    if (open) frame.focus();
    publish();
  }

  /** End picking from outside the page (the panel's Done/Cancel, closing the panel). */
  function stopPicking({ discard }) {
    if (!picker?.isActive()) return;
    picker.stop();
    if (discard) discardRound();
    pickingEnded();
  }

  /** Take back the elements picked since the picker started. */
  function discardRound() {
    picked = picked.filter(({ id }) => !round.has(id));
    round = new Set();
    syncPicked();
  }

  function syncPicked() {
    marks.sync(picked);
  }

  function removePicked(ids) {
    picked = picked.filter((entry) => !ids.includes(entry.id));
    syncPicked();
    publish();
  }

  const clearPicked = () => removePicked(picked.map(({ id }) => id));

  /** Elements the user picked that are still on the page. */
  function pickedElements() {
    const gone = picked.filter(({ el: node }) => !node.isConnected).map(({ id }) => id);
    if (gone.length) removePicked(gone);
    return picked.map(({ el: node }) => node);
  }

  // ---- dragging
  function startDrag(event) {
    const rect = box.getBoundingClientRect();
    const dx = event.clientX - rect.left;
    const dy = event.clientY - rect.top;
    grab.setPointerCapture(event.pointerId);
    const move = (e) => {
      const { left, top } = clampPosition(
        { left: e.clientX - dx, top: e.clientY - dy },
        { width: rect.width },
        { width: window.innerWidth, height: window.innerHeight },
      );
      Object.assign(box.style, { left: `${left}px`, top: `${top}px`, right: "auto", bottom: "auto" });
    };
    const end = () => {
      grab.removeEventListener("pointermove", move);
      grab.removeEventListener("pointerup", end);
      grab.removeEventListener("pointercancel", end);
    };
    grab.addEventListener("pointermove", move);
    grab.addEventListener("pointerup", end);
    grab.addEventListener("pointercancel", end);
  }

  const resetPosition = () => Object.assign(box.style, { left: "", top: "", right: "", bottom: "" });

  return {
    toggle: () => setOpen(!open),
    /** Handle a message the background forwarded from the panel page. Returns whether it was one. */
    handle(message) {
      switch (message?.type) {
        case RPC.TOGGLE_PANEL:
          setOpen(!open);
          return true;
        case RPC.PANEL_CLOSE:
          setOpen(false);
          return true;
        case RPC.PANEL_READY:
          onReady();
          return true;
        case RPC.PICKER_START:
          startPicker();
          return true;
        case RPC.PICKER_DONE:
          stopPicking({ discard: false });
          return true;
        case RPC.PICKER_CANCEL:
          stopPicking({ discard: true });
          return true;
        case RPC.PICKER_REMOVE:
          removePicked([message.id]);
          return true;
        case RPC.PICKER_HIGHLIGHT:
          marks.highlight(message.id ?? null);
          return true;
        case RPC.PICKER_REVEAL:
          marks.reveal(message.id);
          return true;
        case RPC.PICKER_CLEAR:
          // `ids`: only what one finished message used. Without: everything.
          if (Array.isArray(message.ids)) removePicked(message.ids);
          else clearPicked();
          return true;
        default:
          return false;
      }
    },
    /** The page URL changed (single-page navigation): the panel's "This page" list depends on it. */
    refresh: () => shadow && publish(),
    pickedElements,
  };
}
