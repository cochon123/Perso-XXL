// A small, safe subset of markdown for assistant bubbles.
//
// parseMarkdown(text) is pure: it returns a tree of plain nodes.
//   block:  {type: "paragraph" | "heading", children: inline[]}
//           {type: "code", text}
//           {type: "list", ordered, items: inline[][]}
//   inline: {type: "text", text} | {type: "strong" | "em", children} | {type: "code", text} | {type: "br"}
//
// renderMarkdown(nodes, doc) builds DOM from that tree with createElement/createTextNode only. Model text never
// reaches innerHTML or an attribute, and links are not anchors: "[text](url)" shows as "text (url)" in plain text,
// so a prompt-injected page cannot make the agent put a clickable phishing link into this trusted UI.
// Anything that does not match stays literal text.

const isWord = (ch) => ch !== undefined && /[\p{L}\p{N}]/u.test(ch);
const isSpace = (ch) => ch === undefined || /\s/.test(ch);

function pushText(out, text) {
  if (!text) return;
  const last = out.at(-1);
  if (last?.type === "text") last.text += text;
  else out.push({ type: "text", text });
}

/** Closing index of a single-char emphasis marker that opened at `open`, or -1. */
function findSingleClose(s, open, marker) {
  for (let j = open + 1; j < s.length; j++) {
    if (s[j] === "`") {
      const end = s.indexOf("`", j + 1);
      if (end === -1) return -1;
      j = end;
    } else if (s[j] === marker) {
      if (s[j + 1] === marker) {
        j++; // a doubled marker is not a closer
        continue;
      }
      if (isSpace(s[j - 1]) || s[j - 1] === marker) continue;
      if (isWord(s[j + 1])) continue; // inside a word
      return j;
    }
  }
  return -1;
}

function parseInline(s) {
  const out = [];
  let i = 0;
  while (i < s.length) {
    const ch = s[i];
    const prev = s[i - 1];

    if (ch === "`") {
      const end = s.indexOf("`", i + 1);
      if (end > i + 1) {
        out.push({ type: "code", text: s.slice(i + 1, end) });
        i = end + 1;
        continue;
      }
    } else if ((ch === "*" || ch === "_") && s[i + 1] === ch) {
      const marker = ch + ch;
      const end = s.indexOf(marker, i + 2);
      const inner = end === -1 ? "" : s.slice(i + 2, end);
      const wordOk = ch === "*" || (!isWord(prev) && !isWord(s[end + 2]));
      if (inner && wordOk && !isSpace(inner[0]) && !isSpace(inner.at(-1))) {
        out.push({ type: "strong", children: parseInline(inner) });
        i = end + 2;
        continue;
      }
      pushText(out, marker); // keep the pair together so "**" is never re-read as two italics
      i += 2;
      continue;
    } else if (ch === "*" || ch === "_") {
      if (!isWord(prev) && !isSpace(s[i + 1]) && s[i + 1] !== ch) {
        const end = findSingleClose(s, i, ch);
        if (end > i + 1) {
          out.push({ type: "em", children: parseInline(s.slice(i + 1, end)) });
          i = end + 1;
          continue;
        }
      }
    } else if (ch === "[") {
      const link = /^\[([^\]\n]+)\]\(([^()\s]+)\)/.exec(s.slice(i));
      if (link) {
        pushText(out, `${link[1]} (${link[2]})`);
        i += link[0].length;
        continue;
      }
    }
    pushText(out, ch);
    i++;
  }
  return out;
}

/** Inline content for several lines, with a break between lines. */
function parseLines(lines) {
  const out = [];
  lines.forEach((line, n) => {
    if (n) out.push({ type: "br" });
    out.push(...parseInline(line));
  });
  return out;
}

const FENCE = /^\s{0,3}```/;
const HEADING = /^\s{0,3}#{1,6}\s+(.*?)\s*#*\s*$/;
const ITEM = /^\s{0,3}([-*]|\d{1,9}\.)\s+(.*)$/;

export function parseMarkdown(text) {
  const lines = String(text ?? "").replace(/\r\n?/g, "\n").split("\n");
  const blocks = [];
  let para = [];
  const flush = () => {
    if (para.length) blocks.push({ type: "paragraph", children: parseLines(para) });
    para = [];
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    if (FENCE.test(line)) {
      const close = lines.findIndex((l, j) => j > i && FENCE.test(l));
      if (close !== -1) {
        flush();
        blocks.push({ type: "code", text: lines.slice(i + 1, close).join("\n") });
        i = close;
        continue;
      }
    }

    if (!line.trim()) {
      flush();
      continue;
    }

    const heading = HEADING.exec(line);
    if (heading && heading[1]) {
      flush();
      blocks.push({ type: "heading", children: parseInline(heading[1]) });
      continue;
    }

    const item = ITEM.exec(line);
    if (item) {
      flush();
      const ordered = item[1] !== "-" && item[1] !== "*";
      const last = blocks.at(-1);
      if (last?.type === "list" && last.ordered === ordered) last.items.push(parseInline(item[2]));
      else blocks.push({ type: "list", ordered, items: [parseInline(item[2])] });
      continue;
    }

    para.push(line.trim());
  }
  flush();
  return blocks;
}

function renderInline(nodes, doc, parent) {
  for (const node of nodes) {
    if (node.type === "text") parent.append(doc.createTextNode(node.text));
    else if (node.type === "br") parent.append(doc.createElement("br"));
    else if (node.type === "code") {
      const code = doc.createElement("code");
      code.append(doc.createTextNode(node.text));
      parent.append(code);
    } else {
      const el = doc.createElement(node.type === "strong" ? "strong" : "em");
      renderInline(node.children, doc, el);
      parent.append(el);
    }
  }
}

/** Build DOM for a parsed tree. Returns a DocumentFragment. */
export function renderMarkdown(nodes, doc = document) {
  const frag = doc.createDocumentFragment();
  for (const node of nodes) {
    if (node.type === "code") {
      const pre = doc.createElement("pre");
      const code = doc.createElement("code");
      code.append(doc.createTextNode(node.text));
      pre.append(code);
      frag.append(pre);
    } else if (node.type === "list") {
      const list = doc.createElement(node.ordered ? "ol" : "ul");
      for (const item of node.items) {
        const li = doc.createElement("li");
        renderInline(item, doc, li);
        list.append(li);
      }
      frag.append(list);
    } else {
      const p = doc.createElement("p");
      if (node.type === "heading") {
        const strong = doc.createElement("strong");
        renderInline(node.children, doc, strong);
        p.append(strong);
      } else renderInline(node.children, doc, p);
      frag.append(p);
    }
  }
  return frag;
}

/** Parse and render in one go. */
export const markdownToDom = (text, doc = document) => renderMarkdown(parseMarkdown(text), doc);
