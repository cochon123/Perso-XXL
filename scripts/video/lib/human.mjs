// Human-looking input: a visible pointer drawn into the page (top layer, above the extension's panel) that moves
// along eased curves, real mouse events at the same positions, typing with natural rhythm, and key-cap hints.
import { sleep } from "./cdp.mjs";

/** Runs in every page (before its scripts). Draws the pointer, click ripples and shortcut key-caps. */
export const POINTER_SCRIPT = `(() => {
  if (window.__pxc) return;
  const build = () => {
    const root = document.createElement("div");
    root.id = "pxc-cursor";
    root.setAttribute("popover", "manual");
    root.style.cssText = "position:fixed;inset:auto;left:0;top:0;width:0;height:0;margin:0;padding:0;border:0;background:none;overflow:visible;pointer-events:none;color:inherit";
    root.innerHTML = '<div id="pxc-ripple" style="position:absolute;left:-20px;top:-20px;width:40px;height:40px;border-radius:50%;border:3px solid #ff2d7a;opacity:0;pointer-events:none"></div>' +
      '<svg id="pxc-arrow" width="30" height="36" viewBox="0 0 30 36" style="position:absolute;left:-3px;top:-2px;filter:drop-shadow(0 3px 5px rgba(0,0,0,.45));transform-origin:4px 3px;transition:transform 90ms ease-out">' +
      '<path d="M4 3 L4 27 L10.2 21.4 L14.6 31.6 L19 29.7 L14.7 19.8 L23 19.4 Z" fill="#fff" stroke="#111" stroke-width="2" stroke-linejoin="round"/></svg>';
    document.documentElement.append(root);
    const keys = document.createElement("div");
    keys.id = "pxc-keys";
    keys.setAttribute("popover", "manual");
    keys.style.cssText = "position:fixed;inset:auto;left:50%;top:84px;transform:translateX(-50%);margin:0;padding:0;border:0;background:none;overflow:visible;pointer-events:none;display:flex;gap:8px";
    document.documentElement.append(keys);
    window.__pxc = {
      pos: { x: -60, y: -60 },
      show() { try { root.hidePopover(); } catch {} try { root.showPopover(); } catch {} try { keys.hidePopover(); } catch {} try { keys.showPopover(); } catch {} },
      move(x, y) { this.pos = { x, y }; root.style.transform = "translate(" + x + "px," + y + "px)"; },
      down() { document.getElementById("pxc-arrow").style.transform = "scale(.86)"; },
      up() { document.getElementById("pxc-arrow").style.transform = "scale(1)"; },
      ripple() {
        const r = document.getElementById("pxc-ripple");
        r.animate([{ opacity: .9, transform: "scale(.3)" }, { opacity: 0, transform: "scale(1.5)" }], { duration: 520, easing: "ease-out" });
      },
      keycaps(labels) {
        keys.innerHTML = labels.map((l) => '<span style="font:700 22px/1 system-ui,sans-serif;color:#fff;background:#18121b;border:2px solid #ff2d7a;border-bottom-width:5px;border-radius:10px;padding:10px 16px;box-shadow:0 10px 30px rgba(0,0,0,.4)">' + l + "</span>").join("");
        keys.style.opacity = labels.length ? "1" : "0";
        keys.style.transition = "opacity 160ms";
        this.show();
      },
    };
    window.__pxc.show();
    window.__pxc.move(-60, -60);
  };
  if (document.documentElement) build(); else document.addEventListener("DOMContentLoaded", build, { once: true });
})()`;

const ease = (t) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);
const rnd = (a, b) => a + Math.random() * (b - a);

export function createHuman({ page, browser, getPanelSession, viewport }) {
  let pos = { x: viewport.width * 0.6, y: viewport.height * 0.7 };

  const setCursor = (x, y) => page.eval(`window.__pxc && window.__pxc.move(${x.toFixed(1)}, ${y.toFixed(1)})`).catch(() => {});

  const human = {
    get pos() {
      return pos;
    },
    async setup() {
      await page.send("Page.addScriptToEvaluateOnNewDocument", { source: POINTER_SCRIPT });
      await page.eval(POINTER_SCRIPT).catch(() => {});
      await page.eval(`window.__pxc && window.__pxc.show()`);
      await human.teleport(pos.x, pos.y);
    },
    /** Re-assert top-layer order after the panel opened or the page re-rendered. */
    reshow: () => page.eval(`window.__pxc && window.__pxc.show(), window.__pxc && window.__pxc.move(${pos.x}, ${pos.y})`).catch(() => {}),
    async teleport(x, y) {
      pos = { x, y };
      await Promise.all([setCursor(x, y), page.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y })]);
    },
    /** Move along a gently curved, eased path. */
    async moveTo(x, y, ms) {
      const from = pos;
      const dist = Math.hypot(x - from.x, y - from.y);
      const dur = ms ?? Math.min(1400, 320 + dist * 1.1);
      const bend = Math.min(80, dist * 0.12) * (Math.random() < 0.5 ? -1 : 1);
      const nx = -(y - from.y) / (dist || 1), ny = (x - from.x) / (dist || 1);
      const cx = (from.x + x) / 2 + nx * bend, cy = (from.y + y) / 2 + ny * bend;
      const t0 = Date.now();
      for (;;) {
        const k = Math.min(1, (Date.now() - t0) / dur);
        const e = ease(k);
        const px = (1 - e) * (1 - e) * from.x + 2 * (1 - e) * e * cx + e * e * x;
        const py = (1 - e) * (1 - e) * from.y + 2 * (1 - e) * e * cy + e * e * y;
        pos = { x: px, y: py };
        await Promise.all([setCursor(px, py), page.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: px, y: py })]);
        if (k >= 1) break;
        await sleep(8);
      }
    },
    async click({ shift = false, hold = 90 } = {}) {
      const { x, y } = pos;
      const modifiers = shift ? 8 : 0;
      await page.eval(`window.__pxc.down(), window.__pxc.ripple()`).catch(() => {});
      await page.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1, modifiers });
      await sleep(hold);
      await page.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1, modifiers });
      await page.eval(`window.__pxc.up()`).catch(() => {});
    },
    async clickAt(x, y, opts) {
      await human.moveTo(x, y);
      await sleep(rnd(120, 260));
      await human.click(opts);
    },
    /** Eased scroll in 16 ms steps. Done with scrollBy: raw mouseWheel events make headless Chromium die when it runs with a temp HOME. */
    async scroll(dy, ms = 900) {
      const steps = Math.max(1, Math.round(ms / 16));
      let done = 0;
      for (let i = 1; i <= steps; i++) {
        const target = Math.round(dy * ease(i / steps));
        if (target !== done) await page.eval(`window.scrollBy(0, ${target - done})`);
        done = target;
        await sleep(16);
      }
    },
    /** Type into whatever has focus in the panel iframe, with a human rhythm. */
    async type(text, { cps = 11 } = {}) {
      const session = getPanelSession();
      let prev = "";
      for (const ch of text) {
        const base = 1000 / cps;
        let d = rnd(base * 0.55, base * 1.45);
        if (ch === " ") d *= 1.15;
        if (/[,.]/.test(prev)) d += rnd(90, 220);
        if (Math.random() < 0.04) d += rnd(150, 350); // a small hesitation
        await browser.send("Input.dispatchKeyEvent", { type: "keyDown", key: ch, text: ch, unmodifiedText: ch }, session);
        await browser.send("Input.dispatchKeyEvent", { type: "keyUp", key: ch }, session);
        prev = ch;
        await sleep(d);
      }
    },
    async key(key, { code = key, vk, modifiers = 0, commands } = {}) {
      const session = getPanelSession();
      const base = { key, code, windowsVirtualKeyCode: vk, modifiers, ...(commands && { commands }) };
      await browser.send("Input.dispatchKeyEvent", { type: "keyDown", ...base }, session);
      await browser.send("Input.dispatchKeyEvent", { type: "keyUp", ...base }, session);
    },
    keycaps: (labels) => page.eval(`window.__pxc.keycaps(${JSON.stringify(labels)})`).catch(() => {}),
  };
  return human;
}
