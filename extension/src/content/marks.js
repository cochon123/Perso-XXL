// Persistent marks for the elements the user picked: an outline plus a numbered badge over each, which follow the
// element through scrolling, resizing and layout changes. Numbers are positions in the list, so they match the
// numbered chips in the panel. A mark whose element left the DOM is dropped (and reported through `onGone`).

import { placeOver } from "./overlay.js";

const WATCH_MS = 400; // layout can move an element without any scroll or resize
// The badge sits centred on the outline's top-left corner: clearly tied to that outline, and it covers only
// the corner rather than the first letters of the element or of the row above it.
const BADGE = { width: 20, half: 10, margin: 2 };

export function createMarks({ window, overlay, onGone = () => {} }) {
  /** id -> {el, outline, badge} */
  const marks = new Map();
  let visible = true;
  let hot = null;
  let frame = 0;
  let timer = 0;

  function place({ el, outline, badge }) {
    const rect = el.getBoundingClientRect();
    const view = { width: window.innerWidth, height: window.innerHeight };
    const shown = visible && (rect.width > 0 || rect.height > 0) && rect.bottom >= 0 && rect.right >= 0 && rect.top <= view.height && rect.left <= view.width;
    outline.style.display = badge.style.display = shown ? "block" : "none";
    if (!shown) return;
    placeOver(outline, rect);
    const clamp = (value, max) => Math.min(Math.max(BADGE.margin, value), max);
    badge.style.left = `${clamp(rect.left - BADGE.half, view.width - BADGE.width - 8)}px`;
    badge.style.top = `${clamp(rect.top - BADGE.half, view.height - BADGE.width - BADGE.margin)}px`;
  }

  function placeAll() {
    frame = 0;
    marks.forEach(place);
  }

  const schedule = () => {
    if (!frame) frame = window.requestAnimationFrame(placeAll);
  };

  function watch() {
    overlay.ensure(); // the page may have removed our layer
    const gone = [...marks].filter(([, mark]) => !mark.el.isConnected).map(([id]) => id);
    if (gone.length) onGone(gone);
    else placeAll();
  }

  function listen(on) {
    const method = on ? "addEventListener" : "removeEventListener";
    window[method]("scroll", schedule, true);
    window[method]("resize", schedule);
    if (on && !timer) timer = window.setInterval(watch, WATCH_MS);
    if (!on) {
      window.clearInterval(timer);
      timer = 0;
    }
  }

  function applyHot() {
    marks.forEach((mark, id) => {
      mark.outline.classList.toggle("hot", id === hot);
      mark.badge.classList.toggle("hot", id === hot);
    });
  }

  return {
    /** Make the marks match `entries` ([{id, el}], in chip order): keeps existing ones, adds new ones, drops the rest. */
    sync(entries) {
      const wanted = new Set(entries.map((entry) => entry.id));
      const wasEmpty = marks.size === 0;
      for (const [id, mark] of marks) {
        if (wanted.has(id)) continue;
        overlay.remove(mark.outline);
        overlay.remove(mark.badge);
        marks.delete(id);
      }
      entries.forEach(({ id, el }, index) => {
        let mark = marks.get(id);
        if (!mark) {
          mark = { el, outline: overlay.create("outline"), badge: overlay.create("badge") };
          marks.set(id, mark);
        }
        mark.badge.textContent = String(index + 1);
      });
      if (hot != null && !marks.has(hot)) hot = null;
      applyHot();
      marks.forEach(place);
      if (wasEmpty && marks.size) listen(true);
      else if (!marks.size) listen(false);
    },

    /** Hide or show every mark without forgetting them (the panel is closed). */
    setVisible(next) {
      visible = next;
      marks.forEach(place);
    },

    /** Emphasize one mark (the user is pointing at its chip), or none. */
    highlight(id) {
      hot = marks.has(id) ? id : null;
      applyHot();
    },

    /** Scroll the element into view; the marks follow through the scroll listener. */
    reveal(id) {
      marks.get(id)?.el.scrollIntoView?.({ block: "center", inline: "nearest", behavior: "smooth" });
    },

    count: () => marks.size,
  };
}
