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
/** CSS text of each stylesheet the engine adopted, in order. */
const sheets = () => document.adoptedStyleSheets.map((s) => [...s.cssRules].map((r) => r.cssText).join(" "));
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
  it("adopts one stylesheet per modification (immune to page CSP) and removes it again", () => {
    const before = html();
    engine.setModifications([mod({ css: ".card { color: red }" }), mod({ id: "m2", css: "aside { color: red }" })]);
    expect(sheets()).toHaveLength(2);
    expect(sheets()[0]).toContain(".card");
    expect(sheets()[1]).toContain("aside");
    expect(engine.report("m1").cssApplied).toBe(true);
    engine.setModifications([]);
    expect(sheets()).toHaveLength(0);
    expect(html()).toBe(before);
  });

  it("re-adopts its stylesheet when the page replaces document.adoptedStyleSheets", async () => {
    engine.setModifications([mod({ css: ".card { color: red }", rules: [{ action: "hide", selector: "#foot" }] })]);
    document.adoptedStyleSheets = [];
    document.getElementById("app").append(document.createElement("p")); // any mutation triggers a scan
    await wait();
    expect(sheets()).toHaveLength(1);
  });

  it("works before <head> exists", () => {
    document.head.remove();
    engine.setModifications([mod({ css: "a{color:red}" })]);
    expect(document.adoptedStyleSheets.length).toBe(1);
  });

  it("filters by scope and enabled flag", () => {
    engine.setModifications([
      mod({ css: "a.m1{}" }),
      mod({ id: "other-host", scope: { host: "other.com" }, css: "a.other-host{}" }),
      mod({ id: "other-path", scope: { host: "example.com", paths: ["/watch*"] }, css: "a.other-path{}" }),
      mod({ id: "feed-path", scope: { host: "*.example.com", paths: ["/feed"] }, css: "a.feed-path{}" }),
      mod({ id: "off", enabled: false, css: "a.off{}" }),
    ]);
    expect(sheets().map((css) => css.split(" ")[0])).toEqual(["a.m1", "a.feed-path"]);
  });

  it("refresh re-evaluates scopes after SPA navigation", () => {
    engine.setModifications([mod({ scope: { host: "example.com", paths: ["/watch*"] }, css: "a{}" })]);
    expect(sheets()).toHaveLength(0);
    window.happyDOM.setURL("https://example.com/watch?v=1");
    engine.refresh();
    expect(sheets()).toHaveLength(1);
  });

  it("skips invalid saved modifications and reports why", () => {
    engine.setModifications([{ id: "bad", title: "Bad", scope: { host: "example.com" }, css: "@import 'x';" }, mod({ css: "a{}" })]);
    expect(sheets()).toHaveLength(1);
    expect(engine.report("bad").errors[0]).toContain("@import");
  });
});

describe("Perso XXL's own interface", () => {
  it("is never matched by a rule", () => {
    document.body.insertAdjacentHTML("beforeend", `<pxxl-overlay data-pxxl-ui id="ours"></pxxl-overlay><div data-pxxl-ui><b id="inner">x</b></div>`);
    engine.setModifications([mod({ rules: [{ action: "hide", selector: "pxxl-overlay, #inner, [data-pxxl-ui], #foot" }] })]);
    expect(document.getElementById("foot").style.display).toBe("none");
    expect(document.getElementById("ours").style.display).toBe("");
    expect(document.getElementById("inner").style.display).toBe("");
    expect(document.querySelector("div[data-pxxl-ui]").style.display).toBe("");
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
    expect(sheets()).toHaveLength(1);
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
    expect(document.adoptedStyleSheets.length).toBeGreaterThan(0);
    expect(document.getElementById("side").style.display).toBe("none");

    const second = engine.setPreview(mod({ id: undefined, rules: [{ action: "hide", selector: "#foot" }] }));
    expect(second.rules[0].matched).toBe(1);
    expect(document.adoptedStyleSheets.length).toBe(0);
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
    expect(sheets()).toHaveLength(0);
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

describe("preview lifetime", () => {
  it("is dropped by refresh (SPA navigation) while saved modifications stay", () => {
    engine.setModifications([mod({ rules: [{ action: "hide", selector: "aside" }] })]);
    engine.setPreview(mod({ id: undefined, css: ".card{color:red}" }));
    engine.refresh();
    expect(document.adoptedStyleSheets.length).toBe(0);
    expect(engine.report("preview")).toBeNull();
    expect(document.getElementById("side").style.display).toBe("none");
  });

  it("is replaced by nothing when the replacement is rejected", () => {
    engine.setPreview(mod({ rules: [{ action: "hide", selector: "#foot" }] }));
    expect(document.getElementById("foot").style.display).toBe("none");
    engine.setPreview({ title: "bad", scope: { host: "example.com" }, css: "@import 'x';" });
    expect(document.getElementById("foot").style.display).toBe("");
  });
});

describe("setText / setAttribute safety", () => {
  const risky = () => {
    document.body.insertAdjacentHTML(
      "beforeend",
      `<script id="s">1</script><style id="st">a{}</style><input id="in" value="v"><textarea id="ta">t</textarea>
       <object id="fr"></object><div id="plain">p</div><link id="ln" rel="stylesheet">
       <svg id="svg"><foreignObject id="fo"><p id="fp">x</p></foreignObject><text id="tx">t</text><script id="ss"></script></svg>`,
    );
  };

  it("refuses setText on active elements and form controls at the DOM write", () => {
    risky();
    // Selectors without an explicit tag get past the validator, so the engine itself must refuse.
    engine.setModifications([mod({ rules: [{ action: "setText", selector: "[id]:not(#app):not(#plain):not(#tx)", value: "pwned" }] })]);
    for (const id of ["s", "st", "in", "ta", "svg", "fo", "ss", "fr", "ln"]) {
      expect(document.getElementById(id).textContent, id).not.toBe("pwned");
    }
    expect(document.getElementById("s").textContent).toBe("1");
    expect(engine.report("m1").rules[0].error).toContain("refused");
  });

  it("still changes passive content, including SVG text", () => {
    risky();
    engine.setModifications([mod({ rules: [{ action: "setText", selector: "#plain, #tx", value: "ok" }] })]);
    for (const id of ["plain", "tx"]) expect(document.getElementById(id).textContent).toBe("ok");
    expect(engine.report("m1").rules[0].error).toBeUndefined();
  });

  it("restricts src and href to img, a, source and picture", () => {
    risky();
    document.body.insertAdjacentHTML("beforeend", '<img id="im"><a id="an">x</a>');
    engine.setModifications([mod({ rules: [{ action: "setAttribute", selector: "#plain, #im, #an, #ln", name: "src", value: "https://x.test/a.png" }] })]);
    expect(document.getElementById("im").getAttribute("src")).toBe("https://x.test/a.png");
    expect(document.getElementById("plain").hasAttribute("src")).toBe(false);
    expect(document.getElementById("ln").hasAttribute("src")).toBe(false);
  });

  it("refuses setAttribute on scripts and SVG script elements", () => {
    risky();
    engine.setModifications([mod({ rules: [{ action: "setAttribute", selector: "#s, #ss, #fo", name: "class", value: "x" }] })]);
    for (const id of ["s", "ss", "fo"]) expect(document.getElementById(id).hasAttribute("class")).toBe(false);
  });
});

describe("recycled elements", () => {
  const card = () => document.getElementById("c1");

  it("undoes the effect when the text no longer matches, and reapplies when it does again", async () => {
    engine.setModifications([mod({ rules: [{ action: "hide", selector: ".card", containing: "MrBeast", closest: ".card" }] })]);
    expect(card().style.display).toBe("none");
    card().querySelector(".chan").textContent = "Someone else";
    await wait();
    expect(card().style.display).toBe("");
    expect(card().getAttribute("style")).toBeNull();
    card().querySelector(".chan").textContent = "MrBeast again";
    await wait();
    expect(card().style.display).toBe("none");
  });

  it("follows closest mappings: the inner match is hidden through its card", async () => {
    engine.setModifications([mod({ rules: [{ action: "hide", selector: ".chan", containing: "mrbeast", closest: ".card" }] })]);
    expect(visible(".card").map((c) => c.id)).toEqual(["c2"]);
    card().querySelector(".chan").textContent = "Quiet";
    await wait();
    expect(visible(".card").map((c) => c.id)).toEqual(["c1", "c2"]);
  });

  it("reacts to class changes and keeps working when the selector depends on the attribute it sets", async () => {
    engine.setModifications([mod({ rules: [
      { action: "hide", selector: ".card.promo" },
      { action: "setAttribute", selector: ".old", name: "class", value: "new" },
    ] })]);
    document.getElementById("c2").className = "card promo";
    await wait();
    expect(document.getElementById("c2").style.display).toBe("none");
    document.getElementById("c2").className = "card";
    await wait();
    expect(document.getElementById("c2").style.display).toBe("");

    document.getElementById("c3").className = "old";
    await wait();
    expect(document.getElementById("c3").className).toBe("new");
    await wait();
    expect(document.getElementById("c3").className).toBe("new");
    engine.setModifications([]);
    expect(document.getElementById("c3").className).toBe("old");
  });

  it("keeps a setText replacement while the text filter would no longer match its own output", async () => {
    engine.setModifications([mod({ rules: [{ action: "setText", selector: ".chan", containing: "quiet", value: "Replaced" }] })]);
    const chan = document.querySelector("#c2 .chan");
    expect(chan.textContent).toBe("Replaced");
    document.getElementById("app").insertAdjacentHTML("beforeend", "<p>noise</p>");
    await wait();
    expect(chan.textContent).toBe("Replaced");
    chan.textContent = "Brand new video";
    await wait();
    expect(chan.textContent).toBe("Brand new video");
  });

  it("forgets removed elements", async () => {
    engine.setModifications([mod({ rules: [{ action: "insert", selector: ".card", html: "<hr>", position: "append" }] })]);
    card().remove();
    await wait();
    expect(document.querySelectorAll("[data-pxxl-owner]")).toHaveLength(2);
  });

  it("stays cheap on a big feed with constant mutations", async () => {
    const feed = document.getElementById("app");
    feed.innerHTML = Array.from({ length: 2000 }, (_, i) => `<div class="card"><span class="chan">Channel ${i}</span></div>`).join("");
    const scans = [];
    const realSetTimeout = window.setTimeout.bind(window);
    window.setTimeout = (fn, ms) => realSetTimeout(() => {
      const start = performance.now();
      fn();
      scans.push(performance.now() - start);
    }, ms);
    try {
      engine.setModifications([mod({ rules: [{ action: "hide", selector: ".chan", containing: "Channel 7", closest: ".card" }] })]);
      for (let i = 0; i < 10; i++) {
        feed.children[i].className = `card c${i}`;
        await wait(SCAN_WAIT_MS / 2);
      }
    } finally {
      window.setTimeout = realSetTimeout;
    }
    const worst = Math.max(...scans);
    console.info(`2000-card feed: ${scans.length} scans, worst ${worst.toFixed(1)} ms`);
    expect(scans.length).toBeGreaterThan(5);
    expect(worst).toBeLessThan(500);
  });
});

describe("structural rules", () => {
  it("rejects invalid placements, reports them, and keeps running the other rules", () => {
    engine.setModifications([mod({ rules: [
      { action: "insert", selector: "html", html: "<p>x</p>", position: "before" },
      { action: "insert", selector: "body", html: "<p>x</p>", position: "after" },
      { action: "insert", selector: "meta", html: "<p>x</p>", position: "append" },
      { action: "hide", selector: "#side" },
    ] })]);
    const report = engine.report("m1");
    expect(report.rules[0].error).toContain("cannot place");
    expect(report.rules[1].error).toContain("cannot place");
    expect(report.rules[3].error).toBeUndefined();
    expect(document.getElementById("side").style.display).toBe("none");
    expect(document.querySelectorAll("[data-pxxl-owner]")).toHaveLength(0);
  });

  it("refuses void-element children and unmovable elements, and succeeds once the page allows it", async () => {
    document.getElementById("app").insertAdjacentHTML("beforeend", "<br id='br'>");
    engine.setModifications([mod({ rules: [{ action: "insert", selector: "br", html: "<b>x</b>", position: "append" }] })]);
    expect(engine.report("m1").rules[0].error).toContain("cannot have children");
    engine.setModifications([mod({ rules: [{ action: "move", selector: "head", to: "#app", position: "append" }] })]);
    expect(engine.report("m1").rules[0].error).toContain("cannot move");
    expect(document.head.parentNode).toBe(document.documentElement);
  });

  it("marks a target handled only after success, so a failed one is retried", async () => {
    engine.setModifications([mod({ rules: [{ action: "insert", selector: ".late", html: "<b>x</b>", position: "append" }] })]);
    document.getElementById("app").insertAdjacentHTML("beforeend", "<img class='late' id='img'>");
    await wait();
    expect(engine.report("m1").rules[0].error).toContain("cannot have children");
    document.getElementById("img").replaceWith(Object.assign(document.createElement("div"), { className: "late", id: "div" }));
    await wait();
    expect(engine.report("m1").rules[0].error).toBeUndefined();
    expect(document.querySelectorAll("#div [data-pxxl-owner]")).toHaveLength(1);
  });
});
