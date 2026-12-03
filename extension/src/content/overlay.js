// The layer Perso XXL draws on top of a page (picker hover box, outlines and badges of picked elements).
// One <pxxl-overlay data-pxxl-ui> host with a closed shadow root, created when the first node is added and removed
// with the last one. Inside a shadow root the page's selectors, stylesheets and querySelectorAll cannot reach our
// nodes (so modification rules never match them and read_page / find_elements never list them), and the page cannot
// restyle them. Styling follows stylesheet.js: a constructable stylesheet, never an inserted <style>, so strict CSPs
// are fine; positions are set per element through the CSSOM (`el.style`), which CSP does not restrict.

import { attachStylesheet } from "./stylesheet.js";

export const ACCENT = "#ff2d7a";
const HOST_TAG = "pxxl-overlay";

const CSS = `
:host { all: initial; }
.outline, .hover, .badge, .label { position: fixed; pointer-events: none; box-sizing: border-box; }
.hover { z-index: 1; border: 2px solid ${ACCENT}; border-radius: 3px; background: rgba(255, 45, 122, 0.12); }
.outline {
  z-index: 2;
  border: 2px solid ${ACCENT};
  border-radius: 3px;
  background: rgba(255, 45, 122, 0.07);
  box-shadow: 0 0 0 1px rgba(255, 255, 255, 0.75), 0 0 0 4px rgba(255, 45, 122, 0.2);
}
.outline.hot {
  border-width: 3px;
  background: rgba(255, 45, 122, 0.24);
  box-shadow: 0 0 0 2px #fff, 0 0 0 8px rgba(255, 45, 122, 0.5);
}
.badge {
  z-index: 3;
  min-width: 20px;
  height: 20px;
  padding: 0 6px;
  border-radius: 10px;
  background: ${ACCENT};
  box-shadow: 0 0 0 2px #fff, 0 2px 6px rgba(0, 0, 0, 0.45);
  color: #fff;
  font: 700 12px/20px system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
  text-align: center;
}
.badge.hot { transform: scale(1.2); }
.label {
  z-index: 4;
  max-width: 60vw;
  overflow: hidden;
  padding: 2px 6px;
  border-radius: 3px;
  background: ${ACCENT};
  color: #fff;
  font: 11px/16px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  text-overflow: ellipsis;
  white-space: nowrap;
}
`;

const HOST_STYLE = {
  display: "block",
  position: "fixed",
  top: "0",
  left: "0",
  width: "0",
  height: "0",
  overflow: "visible",
  "pointer-events": "none",
  "z-index": "2147483646",
  // A page's own CSS (or a modification's) must not be able to hide or distort our layer.
  visibility: "visible",
  opacity: "1",
  transform: "none",
  filter: "none",
  "clip-path": "none",
  contain: "none",
};

/** `mode` is "closed" except in tests, which need to look inside. */
export function createOverlay({ document, mode = "closed" }) {
  let host = null;
  let root = null;
  let sheet = null;

  function ensure() {
    if (!host) {
      host = document.createElement(HOST_TAG);
      host.setAttribute("data-pxxl-ui", "");
      for (const [prop, value] of Object.entries(HOST_STYLE)) host.style.setProperty(prop, value, "important");
      root = host.attachShadow({ mode });
      sheet = attachStylesheet(root, CSS, { label: "overlay" });
    }
    if (!host.isConnected) document.documentElement.append(host); // the page may have dropped it
    sheet.ensure();
    return root;
  }

  /** Make a node of class `className` (with `text`) in the layer. */
  function create(className, text = "") {
    const node = document.createElement("div");
    node.className = className;
    if (text) node.textContent = text;
    ensure().append(node);
    return node;
  }

  function remove(node) {
    node.remove();
    if (host && !root.querySelector("div")) {
      sheet.detach();
      host.remove();
      host = root = sheet = null;
    }
  }

  return { create, remove, ensure };
}

/** Put `node` (position:fixed) over `rect`. */
export function placeOver(node, rect) {
  Object.assign(node.style, { left: `${rect.left}px`, top: `${rect.top}px`, width: `${rect.width}px`, height: `${rect.height}px` });
}
