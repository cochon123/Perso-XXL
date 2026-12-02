// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import { sanitizeHtml } from "../extension/src/content/sanitize.js";

function clean(html) {
  const host = document.createElement("div");
  host.appendChild(sanitizeHtml(html, document));
  return host;
}
const out = (html) => clean(html).innerHTML;

describe("sanitizeHtml", () => {
  it("keeps allowed markup and attributes", () => {
    const host = clean('<section class="a" id="x" aria-label="L" role="note" data-x="1"><p title="t">Hi <strong>there</strong></p><img src="https://a.com/i.png" alt="i" width="10"></section>');
    expect(host.querySelector("section").getAttribute("class")).toBe("a");
    expect(host.querySelector("section").hasAttribute("data-x")).toBe(false);
    expect(host.querySelector("section").getAttribute("aria-label")).toBe("L");
    expect(host.querySelector("p").textContent).toBe("Hi there");
    expect(host.querySelector("img").getAttribute("src")).toBe("https://a.com/i.png");
  });

  it("removes scripts and active content entirely", () => {
    for (const tag of ["script", "style", "iframe", "object", "form", "textarea", "select", "button", "svg", "math", "noscript"]) {
      expect(out(`<p>a</p><${tag}>evil</${tag}><p>b</p>`), tag).toBe("<p>a</p><p>b</p>");
    }
    // Void elements have no subtree to drop.
    expect(out('<input value="x"><embed src="https://a.com/x"><p>ok</p>')).toBe("<p>ok</p>");
    expect(out("<svg><g>t</g></svg>x")).toBe("x");
  });

  it("strips event handlers", () => {
    const host = clean('<img src="https://a.com/x.png" onerror="alert(1)" onload="x()"><div onclick="x()" onmouseover="y()">t</div>');
    expect(host.innerHTML).not.toMatch(/on\w+=/i);
    expect(host.querySelector("div").textContent).toBe("t");
  });

  it("filters URLs", () => {
    expect(clean('<a href="javascript:alert(1)">x</a>').querySelector("a").hasAttribute("href")).toBe(false);
    expect(clean('<a href=" jAvAsCrIpT:alert(1)">x</a>').querySelector("a").hasAttribute("href")).toBe(false);
    expect(clean('<a href="data:text/html,<script>alert(1)</script>">x</a>').querySelector("a").hasAttribute("href")).toBe(false);
    expect(clean('<a href="/ok#x">x</a>').querySelector("a").getAttribute("href")).toBe("/ok#x");
    expect(clean('<img src="http://a.com/x.png">').querySelector("img").hasAttribute("src")).toBe(false);
    expect(clean('<img src="javascript:alert(1)">').querySelector("img").hasAttribute("src")).toBe(false);
    expect(clean('<img src="data:image/png;base64,AAAA">').querySelector("img").hasAttribute("src")).toBe(true);
  });

  it("forces rel on target=_blank", () => {
    const a = clean('<a href="https://a.com" target="_blank" rel="opener">x</a>').querySelector("a");
    expect(a.getAttribute("rel")).toBe("noopener noreferrer");
    expect(clean('<a href="/x" target="frame1">x</a>').querySelector("a").hasAttribute("target")).toBe(false);
  });

  it("sanitizes inline styles per declaration", () => {
    const style = clean('<div style="color: red; background: url(javascript:alert(1)); width: expression(alert(1)); padding: 5px !important; behavior: url(x)">x</div>').querySelector("div").style;
    expect(style.getPropertyValue("color")).toBe("red");
    expect(style.getPropertyValue("padding")).toBe("5px");
    expect(style.getPropertyValue("background")).toBe("");
    expect(style.getPropertyValue("width")).toBe("");
  });

  it("keeps text of unknown harmless tags and drops comments", () => {
    expect(out("<blink>hello</blink><!-- secret --><custom-el><b>x</b></custom-el>")).toBe("hello<b>x</b>");
  });

  it("does not execute anything or touch the live document", () => {
    window.__pwned = false;
    clean('<img src="x" onerror="window.__pwned=true"><script>window.__pwned=true</script>');
    expect(window.__pwned).toBe(false);
    expect(document.querySelector("script")).toBeNull();
  });
});
