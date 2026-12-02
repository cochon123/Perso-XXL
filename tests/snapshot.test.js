// @vitest-environment happy-dom
import { beforeEach, describe, expect, it } from "vitest";
import { describeElement, findElements, isGeneratedToken, readPage, suggestSelectors } from "../extension/src/content/snapshot.js";

const card = (i) => `
  <ytd-rich-item-renderer class="style-scope css-1x2y3z">
    <div id="content" class="style-scope"><div class="wrap-a"><div class="wrap-b">
      <ytd-rich-grid-media class="sc-bdVaJa">
        <a id="thumbnail" href="https://www.youtube.com/watch?v=vid${i}" aria-label="Watch video ${i}"><img src="https://i.ytimg.com/vi/${i}/hq.jpg" alt=""></a>
        <div id="details">
          <h3><a id="video-title" href="/watch?v=vid${i}"><yt-formatted-string>Video number ${i} about cats</yt-formatted-string></a></h3>
          <ytd-channel-name><yt-formatted-string>Channel ${i % 3 === 0 ? "MrBeast" : "Other"}</yt-formatted-string></ytd-channel-name>
          <div class="meta"><span>${i}K views</span> <span>· ${i} days ago</span></div>
        </div>
      </ytd-rich-grid-media>
    </div></div></div>
  </ytd-rich-item-renderer>`;

const PAGE = `
  <script>window.secret = "SCRIPT-TEXT"</script>
  <style>.x{}</style>
  <ytd-masthead id="masthead"><button aria-label="Search"><svg><path d="M0"/></svg></button><input type="text" placeholder="Search"></ytd-masthead>
  <div data-pxxl-ui>PERSO-UI-TEXT</div>
  <div id="hidden-thing" style="display:none">HIDDEN-TEXT</div>
  <div hidden>ATTR-HIDDEN</div>
  <ytd-app>
    <div id="contents" class="style-scope ytd-rich-grid-renderer">
      ${Array.from({ length: 40 }, (_, i) => card(i + 1)).join("")}
    </div>
  </ytd-app>`;

beforeEach(() => {
  window.happyDOM.setURL("https://www.youtube.com/");
  document.title = "YouTube";
  document.body.innerHTML = PAGE;
});

describe("readPage", () => {
  it("starts with title and url and skips scripts, styles, hidden nodes and our own UI", () => {
    const out = readPage(document);
    expect(out.split("\n")[0]).toBe("# YouTube — https://www.youtube.com/");
    for (const noise of ["SCRIPT-TEXT", "x{}", "HIDDEN-TEXT", "ATTR-HIDDEN", "PERSO-UI-TEXT", "<path"]) expect(out).not.toContain(noise);
  });

  it("renders tag#id.class, roles, labels, hrefs and text", () => {
    const out = readPage(document);
    expect(out).toContain("ytd-masthead#masthead");
    expect(out).toContain("button [aria-label=Search]");
    expect(out).toContain("input [placeholder=Search] [type=text]");
    expect(out).toContain("a#video-title [href=/watch?v=vid1]");
    expect(out).toContain('"Video number 1 about cats"');
  });

  it("drops generated class names and caps class lists", () => {
    const out = readPage(document);
    expect(out).not.toContain("css-1x2y3z");
    expect(out).not.toContain("sc-bdVaJa");
    document.body.innerHTML = '<div id="k" class="a b c d e f">x</div>';
    expect(readPage(document)).toContain("div#k.a.b.c.d ");
  });

  it("collapses repeated siblings into a count", () => {
    const out = readPage(document, { maxChars: 40000 });
    const lines = out.split("\n");
    expect(lines.filter((l) => l.includes("ytd-rich-item-renderer") && !l.includes("more")).length).toBe(2);
    expect(out).toContain("… 38 more ytd-rich-item-renderer.style-scope like the above");
    expect(out).not.toContain("Video number 3 ");
  });

  it("collapses chains of single-child wrapper divs onto one line", () => {
    const out = readPage(document);
    expect(out).toContain("div.wrap-a > div.wrap-b > ytd-rich-grid-media");
  });

  it("honors maxChars and tells the agent how to zoom", () => {
    const out = readPage(document, { maxChars: 600 });
    expect(out.length).toBeLessThanOrEqual(600 + 200);
    expect(out).toContain("`selector`");
    expect(readPage(document, { maxChars: 600 }).split("\n").at(-1)).toMatch(/^…/);
    expect(readPage(document, { maxChars: 10_000_000 }).length).toBeLessThanOrEqual(40_000 + 200);
  });

  it("truncates long text", () => {
    document.body.innerHTML = `<p>${"word ".repeat(100)}</p>`;
    const line = readPage(document).split("\n").find((l) => l.trim().startsWith("p "));
    expect(line.length).toBeLessThan(100);
    expect(line).toContain("…");
  });

  it("zooms into a selector and reports bad input readably", () => {
    const out = readPage(document, { selector: "#masthead" });
    expect(out).toContain("ytd-masthead#masthead");
    expect(out).not.toContain("ytd-rich-item-renderer");
    expect(readPage(document, { selector: "#nope" })).toContain("No element matches");
    expect(readPage(document, { selector: "div[[" })).toContain("Invalid selector");
  });

  it("indents children under their parent", () => {
    document.body.innerHTML = '<ul id="menu"><li>One</li><li>Two</li></ul>';
    const lines = readPage(document).split("\n");
    expect(lines).toContain("body");
    expect(lines).toContain("  ul#menu");
    expect(lines).toContain('    li "One"');
  });

  it("keeps inline markup together on one line", () => {
    document.body.innerHTML = "<p>Posted by <b>MrBeast</b> today</p>";
    expect(readPage(document)).toContain('p "Posted by MrBeast today"');
  });
});

describe("generated-token detection", () => {
  it.each(["css-1x2y3z", "sc-bdVaJa", "_a8f3", "styles_container__3xK9a", "dBdrCu", "a1b2c3d4", "jsx-12345"])("flags class %s", (c) => {
    expect(isGeneratedToken(c)).toBe(true);
  });
  it.each(["card", "video-title", "ytd-rich-grid-media", "col-md-6", "text-2xl", "mainContent", "style-scope"])("keeps class %s", (c) => {
    expect(isGeneratedToken(c)).toBe(false);
  });
  it("flags numbered and react ids only as ids", () => {
    expect(isGeneratedToken(":r1:", { id: true })).toBe(true);
    expect(isGeneratedToken("ember12345", { id: true })).toBe(true);
    expect(isGeneratedToken("masthead", { id: true })).toBe(false);
    expect(isGeneratedToken("item-2", { id: false })).toBe(false);
  });
});

describe("suggestSelectors", () => {
  it("prefers a unique stable id, then data attributes, aria-label, custom tags, classes", () => {
    document.body.innerHTML = `
      <div id="main"><button id="save" data-testid="save-btn" aria-label="Save" class="btn css-9z8y7x">Save</button></div>
      <button data-testid="other" class="btn">Other</button>`;
    const sels = suggestSelectors(document.getElementById("save"), document);
    expect(sels.map((s) => s.selector)).toEqual(['#save', '[data-testid="save-btn"]', 'button[aria-label="Save"]', "button.btn"]);
    expect(sels.map((s) => s.count)).toEqual([1, 1, 1, 2]);
  });

  it("uses custom element names and reports their counts", () => {
    const first = document.querySelector("ytd-rich-item-renderer");
    const sels = suggestSelectors(first, document);
    expect(sels).toContainEqual({ selector: "ytd-rich-item-renderer", count: 40 });
    expect(sels.some((s) => /css-|sc-/.test(s.selector))).toBe(false);
  });

  it("skips generated ids and classes and falls back to anchored paths", () => {
    document.body.innerHTML = '<div id="feed"><section><p class="css-1abcde sc-xyz123">a</p><p class="css-1abcde">b</p></section></div>';
    const sels = suggestSelectors(document.querySelector("p"), document);
    expect(sels.map((s) => s.selector)).toEqual(["#feed p"]);
    expect(sels[0].count).toBe(2);
  });

  it("uses :nth-child only when nothing else exists", () => {
    document.body.innerHTML = "<div><div><span>a</span><span>b</span></div></div>";
    const sels = suggestSelectors(document.querySelectorAll("span")[1], document);
    expect(sels).toHaveLength(1);
    expect(sels[0].selector).toContain(":nth-child(2)");
    expect(sels[0].count).toBe(1);
  });

  it("ignores duplicate ids", () => {
    document.body.innerHTML = '<div id="dup" class="box">a</div><div id="dup" class="box">b</div>';
    const sels = suggestSelectors(document.querySelector("div"), document);
    expect(sels.every((s) => s.count > 0)).toBe(true);
    expect(sels.map((s) => s.selector)).toContain("div.box");
  });

  it("escapes awkward class names", () => {
    document.body.innerHTML = '<div class="lg:flex w-1/2">a</div>';
    const [first] = suggestSelectors(document.querySelector("div"), document);
    expect(first.count).toBe(1);
  });
});

describe("findElements and describeElement", () => {
  it("returns the smallest elements containing the text, case-insensitively", () => {
    const found = findElements(document, { text: "mrbeast" });
    expect(found.length).toBeGreaterThan(0);
    expect(found.every((f) => f.tag === "yt-formatted-string")).toBe(true);
    expect(found).toHaveLength(10);
  });

  it("respects limit, selector and visibility", () => {
    expect(findElements(document, { text: "Video number", limit: 3 })).toHaveLength(3);
    expect(findElements(document, { text: "HIDDEN-TEXT" })).toHaveLength(0);
    expect(findElements(document, { text: "PERSO-UI-TEXT" })).toHaveLength(0);
    expect(findElements(document, { text: "SCRIPT-TEXT" })).toHaveLength(0);
    expect(findElements(document, { selector: "ytd-rich-item-renderer", limit: 50 })).toHaveLength(40);
    expect(findElements(document, { selector: "ytd-channel-name", text: "beast" })).toHaveLength(0);
    expect(() => findElements(document, { selector: "div[[" })).toThrow(/Invalid selector/);
  });

  it("describes an element with ancestors, rect, text and selectors", () => {
    const [match] = findElements(document, { text: "Video number 7 about" });
    expect(match).toMatchObject({ tag: "yt-formatted-string", text: "Video number 7 about cats" });
    expect(match.ancestors[0]).toBe("a#video-title");
    expect(match.ancestors.length).toBeLessThanOrEqual(6);
    expect(match.ancestors).toContain("ytd-rich-grid-media");
    expect(match.rect).toEqual({ x: 0, y: 0, width: 0, height: 0 });
    expect(match.selectors.length).toBeGreaterThan(0);
    for (const { selector, count } of match.selectors) expect(document.querySelectorAll(selector)).toHaveLength(count);
  });

  it("truncates described text to 200 chars", () => {
    document.body.innerHTML = `<p id="long">${"x".repeat(500)}</p>`;
    expect(describeElement(document.getElementById("long"), document).text.length).toBeLessThanOrEqual(200);
  });
});
