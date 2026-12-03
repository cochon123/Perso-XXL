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

describe("markdown: regressions", () => {
  it("keeps hashes that are part of a heading's text", () => {
    expect(html("# Use C#")).toBe("<p><strong>Use C#</strong></p>");
    expect(html("## Title ##")).toBe("<p><strong>Title</strong></p>");
    expect(html("# Left" + " ".repeat(512) + "Right")).toBe(`<p><strong>Left${" ".repeat(512)}Right</strong></p>`);
  });

  it("only closes a fence on a line of backticks", () => {
    expect(html("```text\n```js\nexample\n```")).toBe("<pre><code>```js\nexample</code></pre>");
    expect(html("```a\n```b\nx")).toBe("<p>```a<br>```b<br>x</p>");
  });

  it("does not stack-overflow on a huge line of code spans", () => {
    const nodes = parseMarkdown("`x` ".repeat(75000));
    expect(nodes[0].children.length).toBe(150000 - 1);
  });

  it("leaves globs, paths and URLs alone", () => {
    expect(html("Use src/*.js and tests/*.js")).toBe("<p>Use src/*.js and tests/*.js</p>");
    expect(html("see **/*.js and *.ts, *.md")).toBe("<p>see **/*.js and *.ts, *.md</p>");
    expect(html("https://example.com/_assets_/index")).toBe("<p>https://example.com/_assets_/index</p>");
  });

  it("does not close emphasis inside a code span", () => {
    expect(html("**Use `foo**bar` now**")).toBe("<p><strong>Use <code>foo**bar</code> now</strong></p>");
  });

  it("applies flanking rules: no space inside the markers", () => {
    expect(html("2 * 3 * 4 and ** x **")).toBe("<p>2 * 3 * 4 and ** x **</p>");
    expect(html("*a *b* c*")).toBe("<p><em>a <em>b</em> c</em></p>");
  });

  it("honors the start number of an ordered list", () => {
    const box = document.createElement("div");
    box.append(markdownToDom("3. Restart\n4. Open"));
    expect(box.querySelector("ol").start).toBe(3);
    expect(box.querySelectorAll("li").length).toBe(2);
    box.replaceChildren(markdownToDom("1. a"));
    expect(box.querySelector("ol").hasAttribute("start")).toBe(false);
  });

  it("keeps a CSS rule that starts with * as text", () => {
    expect(html("* { color: red; }")).toBe("<p>* { color: red; }</p>");
    expect(html("* real item")).toBe("<ul><li>real item</li></ul>");
  });

  it("puts inline code in pre-wrap CSS (spaces survive)", () => {
    expect(html("`a   b`")).toBe("<p><code>a   b</code></p>");
  });
});

describe("markdown: second review", () => {
  it("applies the intraword rule to ** and protects dots in filenames and globs", () => {
    expect(html("foo**bar**baz")).toBe("<p>foo**bar**baz</p>");
    expect(html("**bold**text")).toBe("<p>**bold**text</p>");
    expect(html("file.*assets*.js")).toBe("<p>file.*assets*.js</p>");
    expect(html("It is *done*. Really **done**.")).toBe("<p>It is <em>done</em>. Really <strong>done</strong>.</p>");
  });

  it("keeps a mismatched closer literal so it cannot block the real one", () => {
    expect(html("**Retry now!*, then reopen.**")).toBe("<p><strong>Retry now!*, then reopen.</strong></p>");
    expect(html("a* b")).toBe("<p>a* b</p>");
  });

  it("closes a fence only on a line at least as wide as the opener", () => {
    expect(html("````markdown\n```js\nx\n```\n````\nafter")).toBe(
      "<pre><code>```js\nx\n```</code></pre><p>after</p>",
    );
    expect(html("````\n```\nx")).toBe("<p>````<br>```<br>x</p>"); // nothing wide enough closes it
    expect(html("```\na\n`````")).toBe("<pre><code>a</code></pre>"); // a wider closer is fine
  });

  it("accepts tabs after list markers, keeping the start number and the { exception", () => {
    const box = document.createElement("div");
    box.append(markdownToDom("3.\tRestart\n4.\tOpen"));
    expect(box.querySelector("ol").start).toBe(3);
    expect(box.querySelectorAll("li").length).toBe(2);
    expect(html("-\tx")).toBe("<ul><li>x</li></ul>");
    expect(html("*\t{ color: red; }")).toBe("<p>*\t{ color: red; }</p>");
  });
});

describe("markdown: nested lists", () => {
  it("nests indented items under their parent and keeps the outer numbering", () => {
    expect(html("1. Open Settings\n   1. Select Privacy\n   2. Turn off tracking\n2. Reload")).toBe(
      "<ol><li>Open Settings<ol><li>Select Privacy</li><li>Turn off tracking</li></ol></li><li>Reload</li></ol>",
    );
  });

  it("mixes unordered inside ordered and the other way round", () => {
    expect(html("1. Steps\n   - one\n   - two\n2. Done\n   * x")).toBe(
      "<ol><li>Steps<ul><li>one</li><li>two</li></ul></li><li>Done<ul><li>x</li></ul></li></ol>",
    );
    expect(html("- a\n  1. b\n  2. c")).toBe("<ul><li>a<ol><li>b</li><li>c</li></ol></li></ul>");
  });

  it("goes three levels deep and comes back out", () => {
    expect(html("- a\n  - b\n    - c\n  - d\n- e")).toBe(
      "<ul><li>a<ul><li>b<ul><li>c</li></ul></li><li>d</li></ul></li><li>e</li></ul>",
    );
  });

  it("gives each nested ordered list its own start number", () => {
    const box = document.createElement("div");
    box.append(markdownToDom("1. a\n   5. b\n   6. c\n2. d"));
    const [outer, inner] = box.querySelectorAll("ol");
    expect(outer.hasAttribute("start")).toBe(false);
    expect(inner.start).toBe(5);
  });

  it("nests with a tab", () => {
    expect(html("- a\n\t- b")).toBe("<ul><li>a<ul><li>b</li></ul></li></ul>");
  });

  it("continues an item's text on an indented line without a marker", () => {
    expect(html("- first\n  more of first\n- second")).toBe("<ul><li>first<br>more of first</li><li>second</li></ul>");
    expect(html("1. a\n   - b\n     tail")).toBe("<ol><li>a<ul><li>b<br>tail</li></ul></li></ol>");
  });

  it("ends the list on an unindented paragraph", () => {
    expect(html("- a\n  - b\ntext\n- c")).toBe("<ul><li>a<ul><li>b</li></ul></li></ul><p>text</p><ul><li>c</li></ul>");
  });
});

describe("markdown: work grows linearly", () => {
  const steps = (text) => {
    const stats = {};
    parseMarkdown(text, stats);
    return stats.steps;
  };
  const N = 20_000;
  const inputs = {
    "unmatched [": (n) => "[a ".repeat(n),
    "nested [ with a far ]": (n) => "[".repeat(n) + "](" + "a".repeat(n),
    "unmatched ]": (n) => "a] ".repeat(n),
    "unmatched backticks": (n) => "`a ".repeat(n),
    "unmatched *name": (n) => "*name ".repeat(n),
    "stars": (n) => "*".repeat(n),
    "unclosed fences": (n) => "```a\n".repeat(n),
    "wide opener, narrow closers": (n) => "````a\n```\n".repeat(n),
    "heading spaces": (n) => `# a${" ".repeat(n)}b`,
    "deep nesting going up and down": (n) => Array.from({ length: n }, (_, i) => `${"  ".repeat(i % 12)}- a\n`).join(""),
    "deep nesting with continuations": (n) => "- a\n  - b\n    - c\n".repeat(n / 3) + "  tail\n".repeat(n),
    "ever-deeper ordered list": (n) => Array.from({ length: n }, (_, i) => `${" ".repeat(Math.min(i, 40) * 2)}1. a\n`).join(""),
  };
  for (const [name, make] of Object.entries(inputs)) {
    it(`${name}: doubling the input roughly doubles the steps`, () => {
      const small = steps(make(N));
      const big = steps(make(2 * N));
      expect(small).toBeGreaterThan(0);
      expect(big / small).toBeLessThan(2.5); // quadratic work would give ~4
      expect(big).toBeLessThan(40 * 2 * N);
    });
  }
});

describe("markdown: performance (100 KB adversarial inputs)", () => {
  const KB100 = 100_000;
  const repeat = (unit) => unit.repeat(Math.ceil(KB100 / unit.length));
  const inputs = {
    "long space runs in headings": `# Left${" ".repeat(KB100)}Right`,
    "many headings with spaces": repeat("#" + " ".repeat(50) + "x" + " ".repeat(50) + "#\n"),
    "unmatched *name": repeat("*name "),
    "unmatched _name": repeat("_name "),
    "unmatched **name": repeat("**name "),
    "unmatched [": repeat("[a "),
    "nested [[[": "[".repeat(KB100),
    "[ with a far ]": "[".repeat(KB100) + "](" + "a".repeat(KB100),
    "unmatched backticks": repeat("`a "),
    "backtick runs": "`".repeat(KB100),
    "stars": "*".repeat(KB100),
    "unclosed fences": repeat("```a\n"),
    "paired fences": repeat("```\nx\n```\n"),
    "alternating fence info": repeat("```text\n```js\n"),
    "huge line of spans": repeat("`x` "),
    "list items": repeat("- *a **b\n"),
  };

  for (const [name, text] of Object.entries(inputs)) {
    it(`parses ${name} quickly`, () => {
      const start = performance.now();
      parseMarkdown(text);
      expect(performance.now() - start).toBeLessThan(250);
    });
  }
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
