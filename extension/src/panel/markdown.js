// A small, safe subset of markdown for assistant bubbles.
//
// parseMarkdown(text) is pure: it returns a tree of plain nodes.
//   block:  {type: "paragraph" | "heading", children: inline[]}
//           {type: "code", text}
//           {type: "list", ordered, start, items: inline[][]}
//   inline: {type: "text", text} | {type: "strong" | "em", children} | {type: "code", text} | {type: "br"}
//
// renderMarkdown(nodes, doc) builds DOM from that tree with createElement/createTextNode only. Model text never
// reaches innerHTML or an attribute, and links are not anchors: "[text](url)" shows as "text (url)" in plain text,
// so a prompt-injected page cannot make the agent put a clickable phishing link into this trusted UI.
// Anything that does not match stays literal text. Every pass is linear in the input: replies can be large and a
// hostile page can shape them.

const isWord = (ch) => ch !== undefined && /[\p{L}\p{N}]/u.test(ch);
const isSpace = (ch) => ch === undefined || /\s/.test(ch);

const MAX_NESTING = 6; // open emphasis levels; deeper openers stay literal, which keeps unwinding cheap

/**
 * One left-to-right pass over a line. Code spans are cut out first (their text is never read as emphasis), `*`/`_`
 * runs become opener/closer candidates by flanking rules, and a closer only ever looks at the innermost open frame,
 * so nothing is rescanned.
 */
function parseInline(s) {
  const stack = [{ marker: "", children: [] }];
  const add = (node) => {
    const { children } = stack.at(-1);
    const last = children.at(-1);
    if (node.type === "text" && last?.type === "text") last.text += node.text;
    else children.push(node);
  };
  const addText = (text) => add({ type: "text", text });

  let textStart = 0;
  let noMoreBackticks = false;
  let link = { close: -1, end: -1 }; // the "]" nearest after the cursor and whether "](url)" follows it

  for (let i = 0; i < s.length; ) {
    const ch = s[i];
    let next = i + 1; // where scanning resumes; > i + 1 only when this step consumed text

    if (ch === "`" && !noMoreBackticks) {
      const end = s.indexOf("`", i + 1);
      if (end === -1) noMoreBackticks = true;
      else {
        if (i > textStart) addText(s.slice(textStart, i));
        if (end > i + 1) add({ type: "code", text: s.slice(i + 1, end) });
        else addText("``");
        i = textStart = end + 1;
        continue;
      }
    } else if (ch === "[") {
      if (link.close < i) {
        const close = s.indexOf("]", i + 1);
        link = { close: close === -1 ? Infinity : close, end: -1 };
        if (close !== -1 && s[close + 1] === "(") {
          let end = close + 2;
          while (end < s.length && !" \t()".includes(s[end])) end++;
          if (s[end] === ")" && end > close + 2) link.end = end;
        }
      }
      if (link.end > 0 && link.close > i + 1) {
        if (i > textStart) addText(s.slice(textStart, i));
        addText(`${s.slice(i + 1, link.close)} (${s.slice(link.close + 2, link.end)})`);
        i = textStart = link.end + 1;
        continue;
      }
    } else if (ch === "*" || ch === "_") {
      let n = 1;
      while (s[i + n] === ch) n++;
      if (i > textStart) addText(s.slice(textStart, i));
      emphasis(ch, n, s[i - 1], s[i + n]);
      next = textStart = i + n;
    }
    i = next;
  }
  if (s.length > textStart) addText(s.slice(textStart));

  while (stack.length > 1) {
    const frame = stack.pop(); // never closed: its marker was literal text after all
    addText(frame.marker);
    for (const child of frame.children) add(child);
  }
  return stack[0].children;

  function emphasis(ch, n, prev, next) {
    const marker = ch.repeat(n);
    // Runs of three or more, and markers touching "/" (paths, URLs like /_assets_/), stay literal.
    if (n > 2 || prev === "/" || next === "/") return addText(marker);
    let canOpen = !isSpace(next);
    let canClose = !isSpace(prev);
    if (ch === "*") {
      if (next === ".") canOpen = false; // globs: *.js
      if (prev === ".") canClose = false;
    }
    if (ch === "_" || n === 1) {
      // Not inside words, so snake_case and 2*3*4 stay as written.
      if (isWord(prev)) canOpen = false;
      if (isWord(next)) canClose = false;
    }
    const frame = stack.at(-1);
    if (canClose && frame.marker === marker) {
      stack.pop();
      add({ type: n === 2 ? "strong" : "em", children: frame.children });
    } else if (canOpen && stack.length <= MAX_NESTING) stack.push({ marker, children: [] });
    else addText(marker);
  }
}

/** Inline content for several lines, with a break between lines. */
function parseLines(lines) {
  const out = [];
  lines.forEach((line, n) => {
    if (n) out.push({ type: "br" });
    for (const node of parseInline(line)) out.push(node); // not push(...): huge lines would overflow the stack
  });
  return out;
}

const isFenceOpen = (line) => line.length - line.trimStart().length <= 3 && line.trimStart().startsWith("```");
const isFenceClose = (line) => /^`{3,}$/.test(line.trim());
const ITEM = /^ {0,3}([-*]|\d{1,9}\.) +(\S.*)$/;

/** The text of an "# heading" line (1-6 hashes, then a space), or null. Closing hashes need a space before them. */
function headingText(line) {
  let i = 0;
  while (i < 3 && line[i] === " ") i++;
  let hashes = 0;
  while (line[i + hashes] === "#") hashes++;
  if (hashes < 1 || hashes > 6 || !/\s/.test(line[i + hashes] ?? "")) return null;
  let text = line.slice(i + hashes).trim();
  let end = text.length;
  while (end > 0 && text[end - 1] === "#") end--;
  if (end < text.length && (end === 0 || isSpace(text[end - 1]))) text = text.slice(0, end).trim();
  return text || null;
}

export function parseMarkdown(text) {
  const lines = String(text ?? "").replace(/\r\n?/g, "\n").split("\n");
  const blocks = [];
  let para = [];
  let fencesExhausted = false; // a scan that found no closing fence means no later one exists either
  const flush = () => {
    if (para.length) blocks.push({ type: "paragraph", children: parseLines(para) });
    para = [];
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    if (!fencesExhausted && isFenceOpen(line)) {
      let close = i + 1;
      while (close < lines.length && !isFenceClose(lines[close])) close++;
      if (close < lines.length) {
        flush();
        blocks.push({ type: "code", text: lines.slice(i + 1, close).join("\n") });
        i = close;
        continue;
      }
      fencesExhausted = true; // this one stays literal text
    }

    if (!line.trim()) {
      flush();
      continue;
    }

    const heading = headingText(line);
    if (heading) {
      flush();
      blocks.push({ type: "heading", children: parseInline(heading) });
      continue;
    }

    const item = ITEM.exec(line);
    // "* { color: red; }" is CSS, not a bullet.
    if (item && !(item[1].length === 1 && item[2].startsWith("{"))) {
      flush();
      const ordered = item[1].length > 1;
      const content = parseInline(item[2]);
      const last = blocks.at(-1);
      if (last?.type === "list" && last.ordered === ordered) last.items.push(content);
      else blocks.push({ type: "list", ordered, start: ordered ? parseInt(item[1], 10) : 1, items: [content] });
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
      if (node.ordered && node.start !== 1) list.start = node.start; // a parsed integer, not model text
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
