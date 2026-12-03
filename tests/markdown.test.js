// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import { markdownToDom, parseMarkdown } from "../extension/src/panel/markdown.js";

const html = (text) => {
  const box = document.createElement("div");
  box.append(markdownToDom(text));
  return box.innerHTML;
};

describe("markdown: blocks", () => {
  it("makes paragraphs and turns single newlines into line breaks", () => {
    expect(html("one\ntwo\n\nthree")).toBe("<p>one<br>two</p><p>three</p>");
  });

  it("renders headings as a bold line", () => {
    expect(html("## Title\ntext")).toBe("<p><strong>Title</strong></p><p>text</p>");
    expect(html("#nospace")).toBe("<p>#nospace</p>");
  });

  it("renders fenced code as pre/code and leaves its content alone", () => {
    expect(html("a\n```js\nconst x = **1**;\n  <b>y</b>\n```\nb")).toBe(
      "<p>a</p><pre><code>const x = **1**;\n  &lt;b&gt;y&lt;/b&gt;</code></pre><p>b</p>",
    );
  });

  it("keeps an unclosed fence as text", () => {
    expect(html("```js\ncode")).toBe("<p>```js<br>code</p>");
  });

  it("renders unordered and ordered lists", () => {
    expect(html("- a\n* b\n\n1. c\n2. d")).toBe("<ul><li>a</li><li>b</li></ul><ol><li>c</li><li>d</li></ol>");
  });

  it("does not read bold text starting a line as a bullet", () => {
    expect(html("**Note** here")).toBe("<p><strong>Note</strong> here</p>");
  });

  it("renders bold inside list items", () => {
    expect(html("- hide **Reaction Lab** now\n- `x` and *y*")).toBe(
      "<ul><li>hide <strong>Reaction Lab</strong> now</li><li><code>x</code> and <em>y</em></li></ul>",
    );
  });
});

describe("markdown: inline", () => {
  it("renders bold with ** and __", () => {
    expect(html("videos from **Reaction Lab** and __Pranks Inc__ are hidden")).toBe(
      "<p>videos from <strong>Reaction Lab</strong> and <strong>Pranks Inc</strong> are hidden</p>",
    );
  });

  it("renders italic with * and _", () => {
    expect(html("*a* and _b_")).toBe("<p><em>a</em> and <em>b</em></p>");
  });

  it("renders inline code, literally", () => {
    expect(html("use `a **b** c` now")).toBe("<p>use <code>a **b** c</code> now</p>");
  });

  it("nests italic in bold", () => {
    expect(html("**a *b* c**")).toBe("<p><strong>a <em>b</em> c</strong></p>");
  });

  it("leaves snake_case and in-word markers alone", () => {
    expect(html("set my_var_name and snake_case_ok, 2*3*4")).toBe("<p>set my_var_name and snake_case_ok, 2*3*4</p>");
    expect(html("foo__bar__baz stays")).toBe("<p>foo__bar__baz stays</p>");
  });

  it("keeps unclosed markers as they are", () => {
    for (const text of ["**bold", "*it", "_it", "`code", "a ** b ** c", "[x](", "[x]"]) {
      expect(html(text)).toBe(`<p>${text}</p>`);
    }
  });

  it("shows links as text followed by the URL, never as anchors", () => {
    const box = document.createElement("div");
    box.append(markdownToDom("see [the docs](https://example.com/a?b=1) now"));
    expect(box.innerHTML).toBe("<p>see the docs (https://example.com/a?b=1) now</p>");
    expect(box.querySelector("a")).toBeNull();
    expect(html("[click](javascript:alert)")).not.toContain("<a");
  });
});

describe("markdown: safety", () => {
  it("keeps HTML and script tags as literal text", () => {
    const box = document.createElement("div");
    box.append(markdownToDom("<script>alert(1)</script> <img src=x onerror=alert(1)>\n- <b>x</b>"));
    expect(box.querySelector("script, img, b")).toBeNull();
    expect(box.textContent).toContain("<script>alert(1)</script>");
    expect(box.textContent).toContain("<img src=x onerror=alert(1)>");
    expect(box.textContent).toContain("<b>x</b>");
    expect([...box.querySelectorAll("*")].every((el) => el.attributes.length === 0)).toBe(true);
  });

  it("returns a plain node tree and survives empty input", () => {
    expect(parseMarkdown("hi")).toEqual([{ type: "paragraph", children: [{ type: "text", text: "hi" }] }]);
    expect(parseMarkdown("")).toEqual([]);
    expect(parseMarkdown(undefined)).toEqual([]);
  });
});
