// A small, safe subset of markdown for assistant bubbles.
//
// parseMarkdown(text) is pure: it returns a tree of plain nodes.
//   block:  {type: "paragraph" | "heading", children: inline[]}
//           {type: "code", text}
//           {type: "list", ordered, start, items: [{children: inline[], lists: list[]}]}  (lists = nested lists)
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
 * so nothing is rescanned. `tick(n)` reports the characters looked at, so tests can check the work stays linear.
 */
function parseInline(s, tick) {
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
    tick(1);
    let next = i + 1; // where scanning resumes; > i + 1 only when this step consumed text

    if (ch === "`" && !noMoreBackticks) {
      const end = s.indexOf("`", i + 1);
      tick((end === -1 ? s.length : end) - i);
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
        tick((close === -1 ? s.length : close) - i);
        link = { close: close === -1 ? Infinity : close, end: -1 };
        if (close !== -1 && s[close + 1] === "(") {
          let end = close + 2;
          while (end < s.length && !" \t()".includes(s[end])) end++;
          tick(end - close);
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
      tick(n);
      if (i > textStart) addText(s.slice(textStart, i));
      emphasis(ch, n, s[i - 1], s[i + n], s[i + n + 1]);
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

  function emphasis(ch, n, prev, next, after) {
    const marker = ch.repeat(n);
    // Runs of three or more, and markers touching "/" (paths, URLs like /_assets_/), stay literal.
    if (n > 2 || prev === "/" || next === "/") return addText(marker);
    // An opener follows a space or an opening bracket/quote and precedes text: never inside a word, and not
    // next to a "." (file.*x*.js, *.js). A closer follows text and is not followed by a word character or by
    // ".word" (*done*. closes, *x*.js does not).
    const canOpen = !isSpace(next) && next !== "." && (isSpace(prev) || "([{\"'".includes(prev));
    const canClose = !isSpace(prev) && !isWord(next) && !(next === "." && isWord(after));
    const frame = stack.at(-1);
    if (canClose && frame.marker === marker) {
      stack.pop();
      add({ type: n === 2 ? "strong" : "em", children: frame.children });
    } else if (canOpen && !canClose && stack.length <= MAX_NESTING) stack.push({ marker, children: [] });
    else addText(marker); // including a closer that matches nothing: it must not start a frame
  }
}

/** Inline content for several lines, with a break between lines. */
function parseLines(lines, tick) {
  const out = [];
  lines.forEach((line, n) => {
    if (n) out.push({ type: "br" });
    for (const node of parseInline(line, tick)) out.push(node); // not push(...): huge lines would overflow the stack
  });
  return out;
}

/** Width of a fence opener line (3+ backticks, indented at most 3), or 0. */
function fenceOpenWidth(line) {
  const t = line.trimStart();
  if (line.length - t.length > 3) return 0;
  let n = 0;
  while (t[n] === "`") n++;
  return n >= 3 ? n : 0;
}

/** Width of a fence closer line (only backticks and whitespace), or 0. */
const fenceCloseWidth = (line) => (/^`{3,}$/.test(line.trim()) ? line.trim().length : 0);

const ITEM = /^([ \t]*)([-*]|\d{1,9}\.)[ \t]+(\S.*)$/;
const MAX_LIST_DEPTH = 8; // deeper items stay at the deepest level, which keeps indentation lookups constant

/** Width of leading whitespace: a tab counts as four spaces. */
function indentWidth(lead) {
  let width = 0;
  for (const ch of lead) width += ch === "\t" ? 4 : 1;
  return width;
}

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

/** `stats`, when given, receives `steps`: characters and lines examined (lets tests check the work is linear). */
export function parseMarkdown(text, stats) {
  const tick = stats ? (n) => (stats.steps += n) : () => {};
  if (stats) stats.steps = 0;
  const lines = String(text ?? "").replace(/\r\n?/g, "\n").split("\n");
  const blocks = [];
  let para = [];
  let levels = []; // the open lists, outermost first: {list, indent (of its markers), into (the array that holds it)}
  const newList = (into, ordered, start) => {
    const list = { type: "list", ordered, start, items: [] };
    into.push(list);
    return list;
  };
  // widest[i]: the widest closing fence on lines i.., so an opener nothing can close is rejected without scanning.
  const widest = new Array(lines.length + 1).fill(0);
  for (let i = lines.length - 1; i >= 0; i--) widest[i] = Math.max(widest[i + 1], fenceCloseWidth(lines[i]));
  tick(lines.length);
  const flush = () => {
    if (para.length) blocks.push({ type: "paragraph", children: parseLines(para, tick) });
    para = [];
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    const width = fenceOpenWidth(line);
    if (width && widest[i + 1] >= width) {
      let close = i + 1;
      while (fenceCloseWidth(lines[close]) < width) close++; // one exists; the lines scanned are consumed
      tick(close - i);
      flush();
      levels = [];
      blocks.push({ type: "code", text: lines.slice(i + 1, close).join("\n") });
      i = close;
      continue;
    }

    if (!line.trim()) {
      flush();
      continue;
    }

    const heading = headingText(line);
    if (heading) {
      flush();
      levels = [];
      blocks.push({ type: "heading", children: parseInline(heading, tick) });
      continue;
    }

    const item = ITEM.exec(line);
    const indent = item ? indentWidth(item[1]) : indentWidth(line.slice(0, line.length - line.trimStart().length));
    tick(1);
    // "* { color: red; }" is CSS, not a bullet. Indented four or more with no list open is not an item either.
    if (item && !(item[2].length === 1 && item[3].startsWith("{")) && (levels.length || indent <= 3)) {
      flush();
      const ordered = item[2].length > 1;
      const start = ordered ? parseInt(item[2], 10) : 1;
      while (levels.length > 1 && indent < levels.at(-1).indent) levels.pop();
      let level = levels.at(-1);
      if (level && indent >= level.indent + 2 && levels.length < MAX_LIST_DEPTH) {
        const into = level.list.items.at(-1).lists; // nested: hangs off the item above
        level = { list: newList(into, ordered, start), indent, into };
        levels.push(level);
      } else if (!level || level.list.ordered !== ordered) {
        const into = level ? level.into : blocks; // same depth, other kind of list
        level = { list: newList(into, ordered, start), indent: level ? level.indent : indent, into };
        levels[Math.max(levels.length - 1, 0)] = level;
      }
      level.list.items.push({ children: parseInline(item[3], tick), lists: [] });
      continue;
    }

    if (levels.length && indent >= 2) {
      // An indented line without a marker continues the text of the item it sits under.
      let k = levels.length - 1;
      while (k > 0 && levels[k].indent >= indent) k--;
      const { children } = levels[k].list.items.at(-1);
      children.push({ type: "br" });
      for (const node of parseInline(line.trim(), tick)) children.push(node);
      continue;
    }

    levels = [];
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

function renderList(node, doc) {
  const list = doc.createElement(node.ordered ? "ol" : "ul");
  if (node.ordered && node.start !== 1) list.start = node.start; // a parsed integer, not model text
  for (const item of node.items) {
    const li = doc.createElement("li");
    renderInline(item.children, doc, li);
    for (const nested of item.lists) li.append(renderList(nested, doc));
    list.append(li);
  }
  return list;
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
      frag.append(renderList(node, doc));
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
