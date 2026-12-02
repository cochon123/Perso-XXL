// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createEngine } from "../extension/src/content/engine.js";

const SCAN_WAIT_MS = 400; // engine throttles scans to ~150 ms

const FEED = `
  <div id="app">
    <div class="card" id="c1"><span class="chan">MrBeast</span><a class="title" href="/a">Big video</a></div>
    <div class="card" id="c2"><span class="chan">Quiet Channel</span><a class="title" href="/b">Small video</a></div>
    <div class="card" id="c3"><span class="chan">mrbeast gaming</span><a class="title" href="/c">Other video</a></div>
    <aside id="side" style="color: blue">Side</aside>
    <footer id="foot">Foot</footer>
  </div>`;

const wait = (ms = SCAN_WAIT_MS) => new Promise((r) => setTimeout(r, ms));
const html = () => document.documentElement.outerHTML;
const visible = (sel) => [...document.querySelectorAll(sel)].filter((e) => e.style.display !== "none");
const mod = (extra = {}) => ({ id: "m1", title: "T", scope: { host: "example.com" }, ...extra });

let engine;

beforeEach(() => {
  window.happyDOM.setURL("https://example.com/feed");
  document.documentElement.innerHTML = `<head></head><body>${FEED}</body>`;
  engine = createEngine({ document, window });
});

afterEach(() => engine.destroy());

describe("css", () => {
  it("injects one style element per modification under <html> and removes it again", () => {
    const before = html();
    engine.setModifications([mod({ css: ".card { color: red }" }), mod({ id: "m2", css: "aside { color: red }" })]);
    const styles = [...document.documentElement.querySelectorAll("style[data-pxxl]")];
    expect(styles.map((s) => s.getAttribute("data-pxxl"))).toEqual(["m1", "m2"]);
    expect(styles[0].parentNode).toBe(document.documentElement);
    expect(engine.report("m1").cssApplied).toBe(true);
    engine.setModifications([]);
    expect(html()).toBe(before);
  });

  it("works before <head> exists", () => {
    document.head.remove();
    engine.setModifications([mod({ css: "a{color:red}" })]);
    expect(document.querySelector("style[data-pxxl=m1]")).not.toBeNull();
  });

  it("filters by scope and enabled flag", () => {
    engine.setModifications([
      mod({ css: "a{}" }),
      mod({ id: "other-host", scope: { host: "other.com" }, css: "a{}" }),
      mod({ id: "other-path", scope: { host: "example.com", paths: ["/watch*"] }, css: "a{}" }),
      mod({ id: "feed-path", scope: { host: "*.example.com", paths: ["/feed"] }, css: "a{}" }),
      mod({ id: "off", enabled: false, css: "a{}" }),
    ]);
    const ids = [...document.querySelectorAll("style[data-pxxl]")].map((s) => s.getAttribute("data-pxxl"));
    expect(ids).toEqual(["m1", "feed-path"]);
  });

  it("refresh re-evaluates scopes after SPA navigation", () => {
    engine.setModifications([mod({ scope: { host: "example.com", paths: ["/watch*"] }, css: "a{}" })]);
    expect(document.querySelector("style[data-pxxl]")).toBeNull();
    window.happyDOM.setURL("https://example.com/watch?v=1");
    engine.refresh();
    expect(document.querySelector("style[data-pxxl]")).not.toBeNull();
  });

  it("skips invalid saved modifications and reports why", () => {
    engine.setModifications([{ id: "bad", title: "Bad", scope: { host: "example.com" }, css: "@import 'x';" }, mod({ css: "a{}" })]);
    expect(document.querySelectorAll("style[data-pxxl]")).toHaveLength(1);
    expect(engine.report("bad").errors[0]).toContain("@import");
  });
});

describe("rule actions are applied and fully reverted", () => {
  const cases = {
    hide: { action: "hide", selector: ".card", containing: "quiet" },
    style: { action: "style", selector: "aside", style: { color: "red", "font-size": "20px" } },
    setText: { action: "setText", selector: "#foot", value: "New footer" },
    setAttribute: { action: "setAttribute", selector: "a.title", name: "href", value: "/changed" },
    setAttributeNew: { action: "setAttribute", selector: "#foot", name: "title", value: "hello" },
    insert: { action: "insert", selector: "#c1", html: "<b>Hi</b> there", position: "after" },
    insertText: { action: "insert", selector: "#c1", html: "plain text", position: "prepend" },
    move: { action: "move", selector: "#foot", to: "#c1", position: "before" },
  };

  for (const [name, rule] of Object.entries(cases)) {
    it(name, () => {
      const before = html();
      engine.setModifications([mod({ rules: [rule] })]);
      expect(html()).not.toBe(before);
      expect(engine.report("m1").rules[0]).toMatchObject({ index: 0, action: rule.action, selector: rule.selector });
      expect(engine.report("m1").rules[0].error).toBeUndefined();
      engine.setModifications([]);
      expect(html()).toBe(before);
    });
  }

  it("hide uses display:none !important and keeps an existing inline value on undo", () => {
    const side = document.getElementById("side");
    side.style.display = "block";
    engine.setModifications([mod({ rules: [{ action: "hide", selector: "aside" }] })]);
    expect(side.style.getPropertyValue("display")).toBe("none");
    expect(side.style.getPropertyPriority("display")).toBe("important");
    engine.setModifications([]);
    expect(side.style.getPropertyValue("display")).toBe("block");
    expect(side.style.getPropertyValue("color")).toBe("blue");
  });

  it("style and setText apply the expected effect", () => {
    engine.setModifications([mod({ rules: [
      { action: "style", selector: "aside", style: { color: "red" } },
      { action: "setText", selector: "#foot", value: "New footer" },
    ] })]);
    expect(document.getElementById("side").style.getPropertyValue("color")).toBe("red");
    expect(document.getElementById("side").style.getPropertyPriority("color")).toBe("important");
    expect(document.getElementById("foot").textContent).toBe("New footer");
  });

  it("insert places sanitized html relative to the anchor and marks it", () => {
    engine.setModifications([mod({ rules: [{ action: "insert", selector: "#c1", html: '<b onclick="x()">Hi</b><script>alert(1)</script>', position: "after" }] })]);
    const inserted = document.getElementById("c1").nextElementSibling;
    expect(inserted.tagName).toBe("B");
    expect(inserted.getAttribute("data-pxxl-owner")).toBe("m1");
    expect(inserted.hasAttribute("onclick")).toBe(false);
    expect(document.querySelector("script")).toBeNull();
  });

  it("move relocates the element next to the destination", () => {
    engine.setModifications([mod({ rules: [{ action: "move", selector: "#foot", to: "#c1", position: "before" }] })]);
    expect(document.getElementById("c1").previousElementSibling.id).toBe("foot");
  });

  it("undoes several rules touching the same element in the right order", () => {
    const before = html();
    engine.setModifications([mod({ rules: [
      { action: "style", selector: "aside", style: { color: "red" } },
      { action: "hide", selector: "aside" },
      { action: "style", selector: "aside", style: { color: "green" } },
      { action: "setAttribute", selector: "aside", name: "title", value: "t" },
    ] })]);
    engine.setModifications([]);
    expect(html()).toBe(before);
  });

  it("undoes only its own property when the page changed inline styles meanwhile", () => {
    const side = document.getElementById("side");
    engine.setModifications([mod({ rules: [{ action: "hide", selector: "aside" }] })]);
    side.style.setProperty("width", "10px");
    engine.setModifications([]);
    expect(side.style.getPropertyValue("display")).toBe("");
    expect(side.style.getPropertyValue("width")).toBe("10px");
    expect(side.style.getPropertyValue("color")).toBe("blue");
  });

  it("destroy reverts everything", () => {
    const before = html();
    engine.setModifications([mod({ css: ".card{color:red}", rules: [{ action: "hide", selector: ".card" }, { action: "insert", selector: "#c1", html: "<i>x</i>", position: "append" }] })]);
    engine.destroy();
    expect(html()).toBe(before);
  });
});

describe("filters", () => {
  it("containing is case-insensitive on normalized text", () => {
    engine.setModifications([mod({ rules: [{ action: "hide", selector: ".chan", containing: "MRBEAST" }] })]);
    expect(visible(".chan").map((e) => e.textContent)).toEqual(["Quiet Channel"]);
    expect(engine.report("m1").rules[0].matched).toBe(2);
  });

  it("containing collapses whitespace", () => {
    document.body.insertAdjacentHTML("beforeend", "<p id='ws'>hello \n   big   world</p>");
    engine.setModifications([mod({ rules: [{ action: "hide", selector: "#ws", containing: "hello big world" }] })]);
    expect(document.getElementById("ws").style.display).toBe("none");
  });

  it("matching uses a case-insensitive regex", () => {
    engine.setModifications([mod({ rules: [{ action: "hide", selector: ".chan", matching: "^mrbeast$" }] })]);
    expect(visible(".chan").map((e) => e.textContent)).toEqual(["Quiet Channel", "mrbeast gaming"]);
  });

  it("containing and matching must both pass", () => {
    engine.setModifications([mod({ rules: [{ action: "hide", selector: ".chan", containing: "mrbeast", matching: "gaming$" }] })]);
    expect(visible(".chan")).toHaveLength(2);
    expect(engine.report("m1").rules[0].matched).toBe(1);
  });

  it("closest redirects the action to the ancestor, deduped, dropping nulls", () => {
    engine.setModifications([mod({ rules: [{ action: "hide", selector: ".chan, .title", containing: "mrbeast", closest: ".card" }] })]);
    expect(visible(".card").map((e) => e.id)).toEqual(["c2"]);
    expect(engine.report("m1").rules[0].matched).toBe(2);
    expect(visible(".chan")).toHaveLength(3);

    engine.setModifications([mod({ rules: [{ action: "hide", selector: ".chan", closest: ".nothing" }] })]);
    expect(engine.report("m1").rules[0].matched).toBe(0);
  });

  it("ignores nodes the engine inserted when reading text", () => {
    engine.setModifications([mod({ rules: [
      { action: "insert", selector: "#c2", html: "<em>INSERTED-MARK</em>", position: "append" },
      { action: "hide", selector: "#c2", containing: "INSERTED-MARK" },
    ] })]);
    expect(document.getElementById("c2").style.display).toBe("");
  });
});

describe("error reporting", () => {
  it("records an invalid selector without throwing and keeps other rules working", () => {
    engine.setModifications([mod({ rules: [{ action: "hide", selector: "div[[" }, { action: "hide", selector: "#foot", closest: "((" }, { action: "hide", selector: "aside" }] })]);
    const { rules } = engine.report("m1");
    expect(rules[0].error).toMatch(/invalid selector/);
    expect(rules[1].error).toMatch(/invalid selector/);
    expect(rules[2]).toMatchObject({ matched: 1 });
    expect(rules[2].error).toBeUndefined();
    expect(document.getElementById("side").style.display).toBe("none");
  });

  it("reports zero matches and a missing move destination", () => {
    engine.setModifications([mod({ rules: [{ action: "hide", selector: ".nope" }, { action: "move", selector: "#foot", to: ".missing", position: "after" }] })]);
    const { rules } = engine.report("m1");
    expect(rules[0].matched).toBe(0);
    expect(rules[1].error).toContain("matched nothing");
    expect(document.getElementById("foot").parentElement.id).toBe("app");
  });
});

describe("mutations", () => {
  it("applies rules to nodes added later, but not css", async () => {
    engine.setModifications([mod({ css: "x{}", rules: [{ action: "hide", selector: ".card", containing: "mrbeast" }] })]);
    document.getElementById("app").insertAdjacentHTML("beforeend", '<div class="card" id="c4"><span>MrBeast again</span></div><div class="card" id="c5">fine</div>');
    expect(document.getElementById("c4").style.display).toBe("");
    await wait();
    expect(document.getElementById("c4").style.display).toBe("none");
    expect(document.getElementById("c5").style.display).toBe("");
    expect(document.querySelectorAll("style[data-pxxl]")).toHaveLength(1);
  });

  it("applies when text arrives after the element", async () => {
    engine.setModifications([mod({ rules: [{ action: "hide", selector: ".card", containing: "late-text" }] })]);
    document.getElementById("app").insertAdjacentHTML("beforeend", '<div class="card" id="c6"></div>');
    await wait();
    expect(document.getElementById("c6").style.display).toBe("");
    document.getElementById("c6").textContent = "now late-text";
    await wait();
    expect(document.getElementById("c6").style.display).toBe("none");
  });

  it("is idempotent: inserts once per anchor even across many mutations", async () => {
    engine.setModifications([mod({ rules: [{ action: "insert", selector: ".card", html: "<hr>", position: "append" }] })]);
    expect(document.querySelectorAll("[data-pxxl-owner]")).toHaveLength(3);
    for (let i = 0; i < 3; i++) {
      document.getElementById("app").insertAdjacentHTML("beforeend", `<p>noise ${i}</p>`);
      await wait(200);
    }
    expect(document.querySelectorAll("[data-pxxl-owner]")).toHaveLength(3);
    document.getElementById("app").insertAdjacentHTML("beforeend", '<div class="card">new</div>');
    await wait();
    expect(document.querySelectorAll("[data-pxxl-owner]")).toHaveLength(4);
  });

  it("does not loop on its own changes", async () => {
    engine.setModifications([mod({ rules: [{ action: "insert", selector: ".card", html: "<hr>", position: "after" }] })]);
    const count = document.body.querySelectorAll("*").length;
    await wait(700);
    expect(document.body.querySelectorAll("*").length).toBe(count);
  });

  it("reverts effects on nodes added after setModifications", async () => {
    const before = html();
    engine.setModifications([mod({ rules: [{ action: "hide", selector: ".card" }] })]);
    document.getElementById("app").insertAdjacentHTML("beforeend", '<div class="card" id="late"></div>');
    await wait();
    expect(document.getElementById("late").style.display).toBe("none");
    document.getElementById("late").remove();
    engine.setModifications([]);
    expect(html()).toBe(before);
  });

  it("stops observing after destroy", async () => {
    engine.setModifications([mod({ rules: [{ action: "hide", selector: ".card" }] })]);
    engine.destroy();
    document.getElementById("app").insertAdjacentHTML("beforeend", '<div class="card" id="late"></div>');
    await wait();
    expect(document.getElementById("late").style.display).toBe("");
  });
});

describe("preview", () => {
  it("applies on top of saved modifications and is replaced by the next preview", () => {
    engine.setModifications([mod({ rules: [{ action: "hide", selector: "aside" }] })]);
    const first = engine.setPreview(mod({ id: undefined, css: ".card{color:red}" }));
    expect(first).toMatchObject({ id: "preview", cssApplied: true });
    expect(document.querySelector("style[data-pxxl=preview]")).not.toBeNull();
    expect(document.getElementById("side").style.display).toBe("none");

    const second = engine.setPreview(mod({ id: undefined, rules: [{ action: "hide", selector: "#foot" }] }));
    expect(second.rules[0].matched).toBe(1);
    expect(document.querySelector("style[data-pxxl=preview]")).toBeNull();
    expect(document.getElementById("foot").style.display).toBe("none");
    expect(document.getElementById("side").style.display).toBe("none");

    expect(engine.setPreview(null)).toBeNull();
    expect(document.getElementById("foot").style.display).toBe("");
    expect(document.getElementById("side").style.display).toBe("none");
  });

  it("applies nothing and reports errors when invalid, clearing the previous preview", () => {
    engine.setPreview(mod({ css: "a{}" }));
    const report = engine.setPreview({ title: "x", scope: { host: "example.com" }, rules: [{ action: "move", selector: "a", position: "after" }] });
    expect(report.errors.join()).toContain("rules[0]: action 'move' needs `to`");
    expect(document.querySelector("style[data-pxxl]")).toBeNull();
    expect(engine.report("preview")).toBeNull();
  });

  it("warns when the previewed scope does not match this page", () => {
    const report = engine.setPreview(mod({ scope: { host: "other.com" }, css: "a{}" }));
    expect(report.warnings.join()).toContain("scope does not match");
    expect(report.cssApplied).toBe(true);
  });

  it("survives setModifications and is listed in report()", () => {
    engine.setPreview(mod({ css: "a{}" }));
    engine.setModifications([mod({ id: "saved", css: "b{}" })]);
    expect(engine.report().map((r) => r.id)).toEqual(["saved", "preview"]);
  });
});
