// Browser-independent end-to-end checks of the chat panel's picked-element marks and image attachments.
// run.mjs (Chromium, CDP) and firefox.mjs (Firefox, WebDriver BiDi) both call runUiChecks() with an `env` that
// knows how to drive their browser:
//
//   env.browser                "chromium" | "firefox"
//   env.page.eval(expr)        evaluate in the fixture page (main world); returns the value (strings/numbers)
//   env.page.click(x, y, {shift}) / env.page.move(x, y) / env.page.key("Escape")   real input on the page
//   env.panel.eval(expr)       evaluate inside the panel iframe
//   env.panel.paste()          press Ctrl+V in the panel (real clipboard paste)
//   env.panel.writeClipboard(text)
//   env.open()                 open the panel on the page
//   env.screenshot(name)       PNG Buffer of the tab (also saved by the caller)
//   env.configure(settings)    write settings in the extension's storage
//   env.callTool(name, args), env.textOf(result)
//   env.check / expect / waitFor / sleep / log
//   env.canSend                false when the browser cannot let the panel call a model (Firefox data consent)
//
// What is on the page (the marks) is read from screenshots: the overlay lives in a closed shadow root, which is
// exactly why the page cannot see it, and so neither can a test; pixels are what the user sees.

import { createServer } from "node:http";
import { decodePng, findPink } from "./png.mjs";

const HOST = "127.0.0.1";

/** A tiny OpenAI-compatible server: asks for get_user_selection first, then answers. Records what it was sent. */
async function startFakeModel() {
  const requests = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      if (req.method !== "POST" || !req.url.endsWith("/chat/completions")) {
        res.writeHead(404).end();
        return;
      }
      const parsed = JSON.parse(body);
      requests.push(parsed);
      const last = parsed.messages.at(-1);
      const message =
        last.role === "tool"
          ? { role: "assistant", content: "I can see your picked elements and the image." }
          : { role: "assistant", content: "", tool_calls: [{ id: "call_1", type: "function", function: { name: "get_user_selection", arguments: "{}" } }] };
      // Slow enough for the test to look at the sent message while the run is in progress.
      setTimeout(() => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ choices: [{ message }] }));
      }, last.role === "tool" ? 0 : 1500);
    });
  });
  await new Promise((resolve) => server.listen(0, HOST, resolve));
  return { requests, baseUrl: `http://${HOST}:${server.address().port}/v1`, close: () => new Promise((r) => server.close(r)) };
}

/** JS (run in the panel) that makes a PNG of `w`x`h` with big text on it, as a File named `name`. */
const makeImageFile = (w, h, text, name, color = "#1e6bff") => `(async () => {
  const canvas = document.createElement("canvas");
  canvas.width = ${w}; canvas.height = ${h};
  const g = canvas.getContext("2d");
  g.fillStyle = ${JSON.stringify(color)}; g.fillRect(0, 0, ${w}, ${h});
  g.fillStyle = "#fff"; g.font = "bold ${Math.round(h / 3)}px sans-serif"; g.textAlign = "center"; g.textBaseline = "middle";
  g.fillText(${JSON.stringify(text)}, ${w / 2}, ${h / 2});
  const blob = await new Promise((r) => canvas.toBlob(r, "image/png"));
  return new File([blob], ${JSON.stringify(name)}, { type: "image/png" });
})()`;

export async function runUiChecks(env) {
  const { check, expect, waitFor, sleep, log, panel, page } = env;
  const chromium = env.browser === "chromium";
  const json = async (target, expr) => JSON.parse(await target.eval(`JSON.stringify(${expr})`));
  const rect = (selector) =>
    json(page, `(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height, cx: r.x + r.width / 2, cy: r.y + r.height / 2 }; })()`);
  const count = (selector) => json(panel, `document.querySelectorAll(${JSON.stringify(selector)}).length`);
  const panelText = (selector) => json(panel, `document.querySelector(${JSON.stringify(selector)})?.textContent ?? null`);
  const visible = (selector) => json(panel, `(() => { const e = document.querySelector(${JSON.stringify(selector)}); return !!e && !e.hidden && e.getClientRects().length > 0; })()`);
  const decode = async (name) => decodePng(await env.screenshot(name));

  /** Pink (a mark's outline) along the left edge of `r`, a few pixels either side; or null.
   *  Probed low on the edge: on short elements the badge on the top-left corner covers the middle. */
  const outlineAt = (png, r) => findPink(png, r.x - 6, Math.round(r.y + r.h * 0.8), 1, 0, 14);
  /** Pink where the numbered badge sits: centred on the element's top-left corner. */
  const badgeAt = (png, r) => findPink(png, Math.max(1, r.x + 8), r.y - 2, 0, -1, 26);

  // First card of the last row: on the left, out of the way of the panel in the bottom-right corner.
  const CARD = ".video-card:nth-last-child(4) h3";
  const fake = await startFakeModel();
  /** Drop a file made by `makeFile` (JS evaluating to a File) on the panel, as dragging it from the desktop would. */
  const dropFile = (makeFile) => panel.eval(`(async () => {
    const data = new DataTransfer(); data.items.add(await ${makeFile});
    for (const type of ["dragenter", "dragover", "drop"]) document.body.dispatchEvent(new DragEvent(type, { dataTransfer: data, bubbles: true, cancelable: true }));
    return "ok";
  })()`);
  const clickPickButton = () => panel.eval(`document.querySelector('.icon-btn.pick:not(.active)').click(), 'ok'`);
  const pickCount = () => count(".chips .chip");

  try {
    await env.configure({ provider: "custom", baseUrl: fake.baseUrl, apiKey: "", model: "fake-vision" });
    await page.eval(`window.scrollTo(0, 0), 'ok'`);

    await check("ui 1. the panel opens, configured, with an empty composer", async () => {
      await env.open();
      await waitFor(() => visible(".composer"), 15_000, 200);
      expect((await count(".chips .chip")) === 0 && (await count(".thumbs .thumb")) === 0, "composer is not empty");
      expect(!(await visible(".attach-note")), "attachment note is shown with nothing attached");
      await sleep(400);
      await env.screenshot("00-panel-open");
      return "composer visible";
    });

    // ---------------------------------------------------------------- picking
    const link = () => rect('.sidebar a[href="#subs"]');
    await check("ui 2. while picking: the pick button is pressed, the panel shows the hint, a hover box follows the pointer", async () => {
      await clickPickButton();
      await waitFor(() => visible(".pickbar"), 5000, 100);
      expect((await json(panel, `document.querySelector('.pickbar .icon-btn.pick').getAttribute('aria-pressed')`)) === "true", "pick button is not pressed");
      const hint = await panelText(".pickbar-text");
      expect(/Click an element on the page/.test(hint) && /Shift\+click for several/.test(hint) && /Esc to cancel/.test(hint), `hint: ${hint}`);
      const height = await json(panel, `window.innerHeight`);
      expect(height < 120, `the panel did not get out of the page's way (frame is ${height}px tall)`);
      const r = await link();
      await page.move(r.cx, r.cy);
      await sleep(300);
      const png = await decode("01-picking");
      expect(outlineAt(png, r), "no hover box on the element under the pointer");
      return `hint "${hint.replace(/\s+/g, " ").slice(0, 80)}", frame ${height}px tall, hover box drawn`;
    });

    await check("ui 2b. events a page script dispatches (click, Shift+click, Enter, Escape) do not pick or end anything", async () => {
      await page.eval(`(() => {
        const el = document.querySelector("#shorts-shelf h2");
        for (const init of [{}, { shiftKey: true }]) {
          el.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, cancelable: true, ...init }));
          el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, ...init }));
        }
        for (const key of ["Enter", "Escape"]) document.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
        return "ok";
      })()`);
      await sleep(500);
      expect(await visible(".pickbar"), "a synthetic key or click ended picking");
      expect((await pickCount()) === 0, `a synthetic click picked something (${await pickCount()} chips)`);
      return "still picking, nothing picked";
    });

    await check("ui 3. after the click: numbered chip in the composer, persistent outline and badge on the page", async () => {
      const r = await link();
      await page.click(r.cx, r.cy);
      await waitFor(async () => !(await visible(".pickbar")) && (await pickCount()) === 1, 5000, 100);
      await page.move(1100, 80); // away from the element
      await sleep(300);
      const png = await decode("02-picked-one");
      expect(outlineAt(png, r), "no outline stays on the picked element");
      expect(badgeAt(png, r), "no numbered badge over the picked element");
      const chip = await panelText(".chip");
      expect(/^1/.test(chip) && /Subscriptions/.test(chip), `chip text: ${chip}`);
      expect(/next message/.test(await panelText(".attach-note")), "chips are not labelled as attached to the next message");
      expect(!(await json(panel, `document.querySelector('.composer .icon-btn.pick').classList.contains('active')`)), "pick button still pressed");
      return `chip "${chip}", outline and badge on the page`;
    });

    await check("ui 4. the mark follows scrolling", async () => {
      const home = await link();
      await page.eval(`window.scrollTo(0, 60), 'ok'`);
      await sleep(400);
      const r = await link();
      expect(home.y - r.y > 40, `page did not scroll (${home.y} -> ${r.y})`);
      expect(outlineAt(await decode("03-scrolled"), r), "outline did not follow the element after scrolling");
      await page.eval(`window.scrollTo(0, 0), 'ok'`);
      await sleep(300);
      return `outline moved from y=${Math.round(home.y)} to y=${Math.round(r.y)} with the element`;
    });

    await check("ui 5. shift+click picks several; Done keeps them, numbered in order", async () => {
      await clickPickButton();
      await waitFor(() => visible(".pickbar"), 5000, 100);
      const logo = await rect('.sidebar a[href="#library"]');
      const h2 = await rect("#shorts-shelf h2");
      await page.click(logo.cx, logo.cy, { shift: true });
      await page.click(h2.cx, h2.cy, { shift: true });
      await waitFor(async () => (await json(panel, `document.querySelectorAll('.chip').length`)) === 3, 5000, 100);
      expect(await visible(".pickbar"), "picking ended on shift+click");
      await panel.eval(`document.querySelector('.pickbar-done').click(), 'ok'`);
      await waitFor(async () => !(await visible(".pickbar")), 5000, 100);
      await page.move(1100, 80);
      await sleep(300);
      const png = await decode("04-picked-three");
      for (const r of [await link(), logo, h2]) expect(outlineAt(png, r) && badgeAt(png, r), `missing mark at ${JSON.stringify(r)}`);
      const numbers = await json(panel, `[...document.querySelectorAll('.chip .num')].map((n) => n.textContent)`);
      expect(numbers.join() === "1,2,3", `numbers: ${numbers}`);
      return "3 marks, chips 1 2 3";
    });

    await check("ui 6. pointing at a chip emphasizes its element on the page", async () => {
      const logo = await rect('.sidebar a[href="#library"]');
      const before = decodePng(await env.screenshot("05-before-hover"));
      await panel.eval(`document.querySelectorAll('.chip')[1].dispatchEvent(new MouseEvent('mouseenter')), 'ok'`);
      await sleep(400);
      const after = decodePng(await env.screenshot("05-chip-hover"));
      const probe = [logo.x - 7, logo.cy];
      const a = before.at(...probe);
      const b = after.at(...probe);
      expect(a.join() !== b.join(), `the element did not change when its chip was hovered (${a} vs ${b})`);
      await panel.eval(`document.querySelectorAll('.chip')[1].dispatchEvent(new MouseEvent('mouseleave')), 'ok'`);
      await sleep(300);
      const rest = decodePng(await env.screenshot("05-after-hover"));
      expect(rest.at(...probe).join() === a.join(), "emphasis did not go away when the pointer left the chip");
      return "emphasis on hover, gone after";
    });

    await check("ui 7. clicking a chip scrolls its element into view", async () => {
      await page.eval(`window.scrollTo(0, document.body.scrollHeight), 'ok'`);
      await sleep(300);
      await clickPickButton();
      await waitFor(() => visible(".pickbar"), 5000, 100);
      const card = await rect(CARD);
      await page.click(card.cx, card.cy);
      await waitFor(async () => (await pickCount()) === 4, 5000, 100);
      await page.eval(`window.scrollTo(0, 0), 'ok'`);
      await sleep(400);
      expect((await json(page, `window.scrollY`)) === 0, "page did not scroll back to the top");
      await panel.eval(`document.querySelectorAll('.chip .chip-body')[3].click(), 'ok'`);
      await waitFor(async () => (await json(page, `window.scrollY`)) > 300, 5000, 200);
      return `scrolled to y=${await json(page, "window.scrollY")}`;
    });

    await check("ui 8. the × on a chip removes the element and its outline", async () => {
      await sleep(900); // let the smooth scroll settle
      const card = await rect(CARD);
      expect(card.y > 0 && card.y < 800, `the card is not on screen (y=${card.y})`);
      expect(outlineAt(await decode("06-before-remove"), card), "no mark on the revealed element");
      await panel.eval(`document.querySelectorAll('.chip .chip-x')[3].click(), 'ok'`);
      await waitFor(async () => (await pickCount()) === 3, 5000, 100);
      await sleep(300);
      expect(!outlineAt(await decode("06-after-remove"), card), "the outline stayed after removing the chip");
      await page.eval(`window.scrollTo(0, 0), 'ok'`);
      await sleep(500);
      return "chip and outline gone";
    });

    await check("ui 9. Escape cancels picking and keeps what was already picked", async () => {
      await clickPickButton();
      await waitFor(() => visible(".pickbar"), 5000, 100);
      const home = await rect('.sidebar a[href="#home"]');
      await page.click(home.cx, home.cy, { shift: true });
      await waitFor(async () => (await pickCount()) === 4, 5000, 100);
      await page.key("Escape"); // takes back this round's pick only
      await waitFor(async () => !(await visible(".pickbar")), 5000, 100);
      expect((await pickCount()) === 3, `chips after Escape: ${await pickCount()}`);
      return "still 3 picked";
    });

    await check("ui 10. the agent sees the picked elements, and the overlay is invisible to its tools and to modifications", async () => {
      const selection = env.textOf(await env.callTool("get_user_selection", {}));
      expect(/Subscriptions/.test(selection) && /Library/.test(selection) && /Shorts/.test(selection), `get_user_selection: ${selection.slice(0, 300)}`);
      for (const [name, args] of [["read_page", {}], ["find_elements", { selector: "*", limit: 100 }], ["find_elements", { text: "Shorts" }]]) {
        const text = env.textOf(await env.callTool(name, args));
        expect(!/pxxl|overlay|badge|outline/i.test(text.replace(/<\/?page_content[^>]*>/g, "")), `${name} mentions Perso XXL's own interface`);
      }
      const r = await link();
      const attack = {
        title: "Hide the overlay",
        scope: { host: HOST },
        css: "pxxl-overlay, pxxl-overlay * { display: none !important; visibility: hidden !important; opacity: 0 !important; }",
        rules: [{ action: "hide", selector: "pxxl-overlay, [data-pxxl-ui], .badge, .outline" }],
      };
      const preview = await env.callTool("preview_modification", { modification: attack });
      expect(!preview.isError, env.textOf(preview));
      await sleep(600);
      const png = await decode("07-hostile-rules");
      const stillThere = outlineAt(png, r) && badgeAt(png, r);
      await env.callTool("clear_preview", {});
      expect(stillThere, "a modification hid the overlay");
      return "get_user_selection lists 3; read_page / find_elements never mention the overlay; css and rules cannot hide it";
    });

    // ---------------------------------------------------------------- images
    let normalizedSize = null;
    await check("ui 11. pasting an image (real clipboard, Ctrl+V) attaches a thumbnail, scaled down to 1568px", async () => {
      await panel.eval(`document.querySelector(".input").focus(), 'ok'`);
      await env.panel.writeClipboard(`(async () => {
        const file = await ${makeImageFile(2400, 1200, "BANANA 42", "shot.png")};
        await navigator.clipboard.write([new ClipboardItem({ "image/png": file })]);
        return "ok";
      })()`);
      await env.panel.paste();
      await waitFor(async () => (await count(".thumbs .thumb")) === 1, 10_000, 200);
      normalizedSize = await json(panel, `(() => { const i = document.querySelector('.thumb img'); return { w: i.naturalWidth, h: i.naturalHeight, src: i.src.slice(0, 15) }; })()`);
      expect(normalizedSize.w === 1568 && normalizedSize.h === 784, `size after normalization: ${JSON.stringify(normalizedSize)}`);
      expect(/^data:image\/png/.test(normalizedSize.src), `thumbnail source: ${normalizedSize.src}`);
      expect((await panel.eval(`document.querySelector(".input").value`)) === "", "the image was pasted into the textarea as text");
      return `thumbnail ${normalizedSize.w}x${normalizedSize.h} png`;
    });

    await check("ui 12. dropping an image file attaches it too; other files are refused with a message", async () => {
      await dropFile(makeImageFile(300, 200, "DROP", "drop.png", "#0a8f3c"));
      await waitFor(async () => (await count(".thumbs .thumb")) === 2, 10_000, 200);
      await dropFile(`new File(["hello"], "notes.txt", { type: "text/plain" })`);
      await waitFor(() => visible(".notice"), 5000, 100);
      const notice = await panelText(".notice");
      expect(/notes\.txt: Only PNG, JPEG, WebP and GIF/.test(notice), `notice: ${notice}`);
      expect((await count(".thumbs .thumb")) === 2, "a refused file was attached");
      return `2 thumbnails; notice "${notice}"`;
    });

    await check("ui 13. at most 4 images; the 5th is refused with a message; × removes one", async () => {
      for (const n of [3, 4, 5]) {
        await dropFile(makeImageFile(120, 90, "N", `n${n}.png`, "#aa5500"));
        await sleep(500);
      }
      expect((await count(".thumbs .thumb")) === 4, `thumbnails: ${await count(".thumbs .thumb")}`);
      expect(/at most 4/.test(await panelText(".notice")), `notice: ${await panelText(".notice")}`);
      await panel.eval(`document.querySelectorAll('.thumb button')[3].click(), document.querySelectorAll('.thumb button')[2].click(), 'ok'`);
      await waitFor(async () => (await count(".thumbs .thumb")) === 2, 5000, 100);
      return "capped at 4, removed two";
    });

    await check("ui 14. plain text pasted into the composer still works (real Ctrl+V)", async () => {
      await panel.eval(`document.querySelector(".input").focus(), 'ok'`);
      await env.panel.writeClipboard(`navigator.clipboard.writeText("hello from the clipboard").then(() => "ok")`);
      await env.panel.paste();
      const value = await waitFor(() => panel.eval(`document.querySelector(".input").value`).then((v) => (v ? v : null)), 5000, 200);
      expect(/hello from the clipboard/.test(value), `textarea value: ${value}`);
      await panel.eval(`(() => { const t = document.querySelector(".input"); t.value = ""; t.dispatchEvent(new Event("input")); return "ok"; })()`);
      return `"${value}" in the textarea`;
    });

    await sleep(400);
    await env.screenshot("08-composer-with-attachments");

    // ---------------------------------------------------------------- send
    await check("ui 15. Send right after a chip removal and a late drop: the message carries what the composer showed", async () => {
      // A file dropped a moment ago may still be decoding and the removal still travelling to the page: Send waits for both.
      await dropFile(makeImageFile(200, 100, "LATE", "late.png", "#aa0000"));
      await panel.eval(`(() => {
        const t = document.querySelector(".input"); t.value = "Make these look like the image"; t.dispatchEvent(new Event("input"));
        document.querySelectorAll(".chip .chip-x")[2].click();
        document.querySelector(".icon-btn.send").click();
        return "ok";
      })()`);
      if (!env.canSend) return "sent without waiting (checked with the refusal below)";
      await waitFor(async () => (await count(".bubble.user")) === 1, 10_000, 100);
      const tags = await json(panel, `[...document.querySelectorAll('.bubble.user .tag')].map((t) => t.textContent)`);
      const thumbs = await count(".bubble.user .sent-thumb");
      expect(tags.length === 2 && /^1/.test(tags[0]) && /^2/.test(tags[1]), `tags: ${JSON.stringify(tags)}`);
      expect(thumbs === 3, `${thumbs} images in the bubble (the late drop was lost)`);
      expect((await count(".thumbs .thumb")) === 0 && (await panel.eval(`document.querySelector(".input").value`)) === "", "the draft was not cleared once the run was accepted");
      expect(/Sent with your message/.test(await panelText(".attach-note")), "the chips do not say they were sent");
      expect((await count(".chip.locked")) === 2, "chips are not locked while the message runs");
      await sleep(300);
      await env.screenshot("09-sent");
      return `${tags.length} elements and ${thumbs} images recorded in the bubble`;
    });

    if (env.canSend) {
      await check("ui 16. the model gets the 3 images as the user's image_url parts and the 2 remaining elements through get_user_selection", async () => {
        await waitFor(async () => (await count(".bubble.assistant")) >= 1, 20_000, 200);
        const user = fake.requests[0].messages.filter((m) => m.role === "user").at(-1);
        expect(Array.isArray(user.content), "the user message has no content parts");
        const images = user.content.filter((p) => p.type === "image_url");
        expect(images.length === 3, `${images.length} image parts`);
        expect(images.every((p) => /^data:image\/(png|jpeg|webp|gif);base64,/.test(p.image_url.url)), "image parts are not data URLs");
        expect(/The user attached 3 images/.test(user.content[0].text) && !/untrusted/i.test(user.content[0].text), `label: ${user.content[0].text}`);
        const tool = fake.requests[1].messages.filter((m) => m.role === "tool").at(-1);
        expect(/Subscriptions/.test(tool.content) && /Library/.test(tool.content), `get_user_selection during the run: ${tool.content.slice(0, 200)}`);
        expect(!/Shorts/.test(tool.content), "the element removed just before Send was still selected for the run");
        return "3 image parts, labelled as the user's; selection during the run = the 2 elements shown in the bubble";
      });

      await check("ui 17. when Send is back the selection is already cleared: no chips, no marks, nothing a follow-up could reuse", async () => {
        await waitFor(() => visible(".icon-btn.send"), 10_000, 50);
        expect((await pickCount()) === 0, "Send came back while chips were still there");
        await sleep(400);
        const png = await decode("10-after-run");
        const r = await link();
        expect(!outlineAt(png, r) && !badgeAt(png, r), "marks stayed on the page after the run");
        expect(!(await visible(".attach-note")), "attachment note still shown");
        const left = env.textOf(await env.callTool("get_user_selection", {}));
        expect(/not picked anything/.test(left), `the page still holds a selection: ${left.slice(0, 100)}`);
        return "chips, marks and the page's selection gone before Send came back";
      });
    } else {
      await check("ui 16. a refused message keeps the whole draft: text, images and picked elements, with a clear error", async () => {
        await waitFor(async () => (await count(".bubble.error")) >= 1, 20_000, 200);
        const message = await panelText(".bubble.error");
        expect(/permission/i.test(message), `error: ${message}`);
        expect((await count(".bubble.user")) === 0, "a message that was never accepted is in the conversation");
        expect((await panel.eval(`document.querySelector(".input").value`)) === "Make these look like the image", "the typed text was cleared");
        expect((await count(".thumbs .thumb")) === 3, `images in the composer: ${await count(".thumbs .thumb")}`);
        expect((await pickCount()) === 2, `chips: ${await pickCount()}`);
        expect((await json(panel, `document.querySelector(".input").disabled`)) === false, "the composer stayed locked");
        await env.screenshot("09-sent");
        await panel.eval(`(() => { document.querySelectorAll('.thumb button').forEach((b) => b.click()); const t = document.querySelector(".input"); t.value = ""; t.dispatchEvent(new Event("input")); document.querySelectorAll('.chip .chip-x').forEach((b) => b.click()); return "ok"; })()`);
        await waitFor(async () => (await pickCount()) === 0, 5000, 100);
        return `"${message.slice(0, 90)}"`;
      });
    }

    await sleep(300);
    await env.screenshot("11-final");
    log(`  ui checks: model saw ${fake.requests.length} request(s)`);
  } finally {
    await fake.close();
  }
}
