// Stylesheets that survive strict page CSPs.
// Firefox applies the page's `style-src` to <style> elements a content script inserts (Chrome
// exempts them), so on such sites a <style> would silently do nothing. Constructable stylesheets
// adopted by the document or a shadow root are not subject to CSP, so prefer them.

/**
 * Attach `css` to `root` (a Document or ShadowRoot).
 * Returns `{ ensure(), detach() }`: `ensure` re-attaches it if the page dropped it.
 */
export function attachStylesheet(root, css, { label = "" } = {}) {
  const doc = root.ownerDocument ?? root;
  const view = doc.defaultView;
  if (view?.CSSStyleSheet && "adoptedStyleSheets" in root) {
    try {
      return adopt(root, view, css);
    } catch {
      // Some engines refuse constructed sheets from another realm; fall back below.
    }
  }
  return insertStyleElement(root, doc, css, label);
}

function adopt(root, view, css) {
  const sheet = new view.CSSStyleSheet();
  sheet.replaceSync(css);
  const ensure = () => {
    // Pages may assign their own array to document.adoptedStyleSheets; keep ours in it, last.
    if (!root.adoptedStyleSheets.includes(sheet)) root.adoptedStyleSheets = [...root.adoptedStyleSheets, sheet];
  };
  ensure();
  return {
    ensure,
    detach() {
      root.adoptedStyleSheets = root.adoptedStyleSheets.filter((s) => s !== sheet);
    },
  };
}

function insertStyleElement(root, doc, css, label) {
  const el = doc.createElement("style");
  if (label) el.setAttribute("data-pxxl", label);
  el.textContent = css;
  const parent = () => (root.nodeType === 9 ? root.documentElement : root);
  const ensure = () => {
    // Some sites strip foreign nodes from <html> when they re-render; put it back.
    if (!el.isConnected) parent()?.appendChild(el);
  };
  ensure();
  return { ensure, detach: () => el.remove() };
}
