// The chat panel UI. It runs in an extension-origin page (panel.html) that the content script embeds in an
// iframe, so the website can neither see its DOM nor its keystrokes. This page talks to the background and to
// storage directly; the only things it needs from the web page (the URL, picking elements) come through the
// content script, via the background (see RPC.PAGE_STATE and friends in common/messages.js).

import { scopeMatches } from "../../../shared/modification.js";
import { AGENT_PORT, RPC } from "../common/messages.js";
import { BANNER_WARNING, ROW_WARNING, createUnverified } from "../common/script-pending.js";
import { createStoreClient } from "../common/storage.js";
import { dataUrl, takeImages } from "./images.js";
import { markdownToDom } from "./markdown.js";

const LOGO_PATH = "../assets/logo.png";
const SUGGESTIONS = ["Hide the distracting parts", "Make this page dark", "Make the text bigger"];
const CONFIRM_DELETE_MS = 3000;
const NOTICE_MS = 7000;
const PICK_HINT = "Click an element on the page · Shift+click for several · Esc to cancel";
/** What is sent when the user attached images but wrote nothing. */
const IMAGE_ONLY_PROMPT = "Look at the attached image.";

// ---- tiny DOM helpers ------------------------------------------------------------------------

const SVG_NS = "http://www.w3.org/2000/svg";
const ICONS = {
  close: "M6 6l12 12M18 6L6 18",
  send: "M12 19V5M6 11l6-6 6 6",
  stop: "M7 7h10v10H7z",
  pick: "M5 4l5.5 15 2.2-6.3L19 10.5zM13 13l5 5",
  trash: "M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13",
  plus: "M12 5v14M5 12h14",
  copy: "M9 9h10v11H9zM5 15V4h10",
  clip: "M20 11l-8.5 8.5a5 5 0 01-7-7L13 4a3.3 3.3 0 014.7 4.7l-8.5 8.5a1.7 1.7 0 01-2.4-2.4L14.5 7",
  image: "M4 5h16v14H4zM4 16l4.5-4.5 3.5 3.5 3-3 5 5M15.5 9.5h.01",
};

function icon(name) {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS(SVG_NS, "path");
  path.setAttribute("d", ICONS[name]);
  svg.append(path);
  return svg;
}

function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key === "class") el.className = value;
    else if (key.startsWith("on")) el.addEventListener(key.slice(2).toLowerCase(), value);
    else if (value === true) el.setAttribute(key, "");
    else if (value !== false && value != null) el.setAttribute(key, value);
  }
  el.append(...children.flat().filter((c) => c != null && c !== false));
  return el;
}

const iconButton = (name, label, onClick, extra = {}) =>
  h("button", { type: "button", class: "icon-btn", "aria-label": label, title: label, onClick, ...extra }, icon(name));

// ---- panel -----------------------------------------------------------------------------------

function createPanel({ store }) {
  let ui = {};
  let open = false;
  let running = false;
  let configured = null; // unknown until the background answers
  let port = null;
  let activity = null; // the tool line still in progress
  let lastAssistantText = "";
  let allMods = [];
  let pageMods = [];
  let pageUrl = "";
  let tabId = null; // the tab this panel sits in; learned from the background
  let chips = []; // elements picked on the page: [{id, label}], owned by the content script
  let picking = false; // the picker is running in the page
  let attachments = []; // images for the next message: [{mimeType, data, name}]
  let attaching = Promise.resolve(); // pasted/dropped files are processed one batch at a time, in order
  let attachingCount = 0;
  let selectionOps = Promise.resolve(); // changes to the picked elements the page has not acknowledged yet
  const removing = new Set(); // picked-element ids removed here whose removal the page has not confirmed in its state
  let submitTurn = 0; // bumped by Stop/new chat so a send that is still waiting for pending work gives up
  let run = null; // the message being sent or answered: {text, picks, images, committed}
  let noticeTimer = 0;
  let pendingDelete = null;
  const unverified = createUnverified(); // turned off or deleted here, not yet verified stopped by the browser

  /** Resolves with the content script's answer once it handled the request (undefined when it cannot be reached). */
  const sendToPage = (type, extra = {}) => chrome.runtime.sendMessage({ type, ...extra }).catch(() => {});

  function mount() {
    document.body.append(buildPanel());
    store.watch((mods) => setMods(mods));
    store.list().then(setMods);
    store.watchSettings(refreshStatus);
    watchScriptSync();
    chrome.runtime.onMessage.addListener(onPageMessage);
    // Keyboard shortcuts and the picker hand focus back here.
    window.addEventListener("focus", () => ui.chatView.hidden || ui.input.focus());
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape") sendToPage(picking ? RPC.PICKER_CANCEL : RPC.PANEL_CLOSE);
    });
    listenForDrops();
    renderEmptyState();
    ui.input.focus();
    refreshStatus().then(() => sendToPage(RPC.PANEL_READY));
  }

  // Only the content script of our own tab may tell us about the page.
  function onPageMessage(message, sender) {
    if (message?.type !== RPC.PAGE_STATE) return;
    // Relayed by the background, which checked that it came from the top frame of this very tab.
    if (sender.id !== chrome.runtime.id || sender.tab || tabId == null || message.tabId !== tabId) return;
    pageUrl = String(message.url ?? "");
    const incoming = Array.isArray(message.chips) ? message.chips : [];
    // A removal made here shows up in the page's state a moment later; until then do not bring the chip back.
    for (const id of [...removing]) if (!incoming.some((chip) => chip.id === id)) removing.delete(id);
    chips = incoming.filter((chip) => !removing.has(chip.id));
    picking = Boolean(message.picking);
    renderPicking();
    renderChips();
    setMods(allMods);
    const opened = Boolean(message.open) && !open;
    open = Boolean(message.open);
    if (opened) {
      refreshStatus();
      ui.input.focus();
    }
  }

  function buildPanel() {
    ui.messages = h("div", { class: "messages", role: "log", "aria-live": "polite", "aria-label": "Conversation" });
    ui.setup = buildSetupCard();
    ui.input = h("textarea", {
      class: "input",
      rows: 1,
      placeholder: "What should change on this page?",
      "aria-label": "Describe a change",
      onInput: autosize,
      onPaste: pasteIntoComposer,
      onKeydown: (e) => {
        if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
          e.preventDefault();
          submit();
        }
      },
    });
    ui.attachNote = h("div", { class: "attach-note", hidden: true }, icon("clip"), h("span", {}));
    ui.chips = h("div", { class: "chips" });
    ui.thumbs = h("div", { class: "thumbs" });
    ui.notice = h("div", { class: "notice", role: "status", hidden: true });
    ui.pickBtn = iconButton("pick", "Pick an element on the page", startPicking, { class: "icon-btn pick", "aria-pressed": "false" });
    ui.sendBtn = iconButton("send", "Send", submit, { class: "icon-btn send" });
    ui.stopBtn = iconButton("stop", "Stop", cancelRun, { class: "icon-btn stop", hidden: true });
    ui.composer = h(
      "div",
      { class: "composer" },
      ui.attachNote,
      ui.chips,
      ui.thumbs,
      ui.notice,
      h("div", { class: "composer-row" }, ui.pickBtn, ui.input, ui.sendBtn, ui.stopBtn),
    );
    ui.chatView = h("div", { class: "view chat" }, ui.messages, ui.setup, ui.composer);

    ui.pageList = h("ul", { class: "mods" });
    ui.pageEmpty = h("p", { class: "empty" }, "Nothing has been changed on this page yet. Ask for something in the chat.");
    ui.scriptNotice = h("p", { class: "empty script-notice", role: "status", hidden: true });
    ui.pageView = h("div", { class: "view page", hidden: true }, ui.scriptNotice, ui.pageEmpty, ui.pageList);

    ui.tabChat = h("button", { type: "button", role: "tab", "aria-selected": "true", onClick: () => setView("chat") }, "Chat");
    ui.tabPage = h("button", { type: "button", role: "tab", "aria-selected": "false", onClick: () => setView("page") }, "This page");
    ui.tabs = h("div", { class: "tabs", role: "tablist" }, ui.tabChat, ui.tabPage);

    ui.header = h(
      "header",
      { class: "header" },
      h("img", { class: "logo", src: LOGO_PATH, alt: "" }),
      h("span", { class: "wordmark" }, "Perso XXL"),
      h("span", { class: "spacer" }),
      iconButton("plus", "New chat", newChat),
      iconButton("close", "Close (Esc)", () => sendToPage(RPC.PANEL_CLOSE)),
    );

    // While the picker runs the frame shrinks to just this strip, so the page stays in view.
    ui.pickDone = h("button", { type: "button", class: "pickbar-done", onClick: () => sendToPage(RPC.PICKER_DONE), hidden: true }, "Done");
    ui.pickbar = h(
      "div",
      { class: "pickbar", role: "status", hidden: true },
      iconButton("pick", "Stop picking", () => sendToPage(RPC.PICKER_CANCEL), { class: "icon-btn pick active", "aria-pressed": "true" }),
      h("div", { class: "pickbar-text" }, h("strong", {}, "Pick elements"), h("span", {}, PICK_HINT)),
      ui.pickDone,
      h("button", { type: "button", class: "pickbar-cancel", onClick: () => sendToPage(RPC.PICKER_CANCEL) }, "Cancel"),
    );

    ui.drop = h("div", { class: "drop", hidden: true }, icon("image"), h("span", {}, "Drop images to attach them"));

    ui.panel = h(
      "section",
      {
        class: "panel",
        role: "dialog",
        "aria-label": "Perso XXL",
      },
      ui.pickbar,
      ui.header,
      ui.tabs,
      ui.chatView,
      ui.pageView,
      ui.drop,
    );
    return ui.panel;
  }

  function buildSetupCard() {
    return h(
      "div",
      { class: "setup", hidden: true },
      h("strong", {}, "One quick step"),
      h("p", {}, "Choose what Perso XXL should use to think: your own API key, or Claude Code / Codex if you have them on this computer."),
      h("button", { type: "button", class: "primary", onClick: () => chrome.runtime.sendMessage({ type: RPC.OPEN_OPTIONS }) }, "Open settings"),
    );
  }

  // ---- status
  async function refreshStatus() {
    try {
      const status = await chrome.runtime.sendMessage({ type: RPC.PANEL_OPENED });
      configured = Boolean(status?.configured);
      if (status?.tab) {
        tabId = status.tab.id;
        pageUrl ||= status.tab.url ?? "";
        setMods(allMods);
      }
    } catch {
      configured = true; // let the first message surface the real problem
    }
    ui.setup.hidden = configured;
    ui.composer.hidden = !configured;
    ui.messages.hidden = !configured;
  }

  function setView(next) {
    ui.chatView.hidden = next !== "chat";
    ui.pageView.hidden = next !== "page";
    ui.tabChat.setAttribute("aria-selected", String(next === "chat"));
    ui.tabPage.setAttribute("aria-selected", String(next === "page"));
    if (next === "chat") ui.input.focus();
  }

  // ---- conversation
  function renderEmptyState() {
    ui.messages.replaceChildren(
      h(
        "div",
        { class: "welcome" },
        h("p", { class: "welcome-title" }, "What would you like to change?"),
        h(
          "div",
          { class: "suggestions" },
          SUGGESTIONS.map((text) =>
            h("button", { type: "button", onClick: () => { ui.input.value = text; autosize(); ui.input.focus(); } }, text),
          ),
        ),
      ),
    );
  }

  function addMessage(node) {
    ui.messages.querySelector(".welcome")?.remove();
    ui.messages.append(node);
    ui.messages.scrollTop = ui.messages.scrollHeight;
    return node;
  }

  const addBubble = (role, text) =>
    addMessage(
      role === "assistant"
        ? h("div", { class: "bubble assistant markdown" }, markdownToDom(text))
        : h("div", { class: `bubble ${role}` }, text),
    );

  /** The user's bubble keeps what was attached: numbered picked elements and image thumbnails. */
  function addUserBubble(text, { picks, images }) {
    const picked = picks.map(({ label }, i) => h("span", { class: "tag" }, h("span", { class: "num" }, String(i + 1)), label));
    const pictures = images.map((image) => h("img", { class: "sent-thumb", src: dataUrl(image), alt: image.name || "Attached image" }));
    addMessage(
      h(
        "div",
        { class: "bubble user" },
        text ? h("div", {}, text) : null,
        picked.length || pictures.length
          ? h("div", { class: "sent" }, picked.length ? h("div", { class: "tags" }, picked) : null, pictures.length ? h("div", { class: "sent-thumbs" }, pictures) : null)
          : null,
      ),
    );
  }

  function addActivity(label) {
    finishActivity();
    activity = addMessage(h("div", { class: "activity running" }, h("span", { class: "dot", "aria-hidden": "true" }), h("span", { class: "label" }, label)));
  }

  function finishActivity(label) {
    if (!activity) return;
    activity.classList.remove("running");
    if (label) activity.querySelector(".label").textContent = label;
    activity = null;
  }

  function addError(message, command) {
    const copy = h("button", { type: "button", class: "copy", onClick: () => copyText(command, copy) }, icon("copy"), "Copy");
    addBubble("error", message);
    if (command) addMessage(h("div", { class: "command" }, h("code", {}, command), copy));
  }

  async function copyText(text, button) {
    try {
      await navigator.clipboard.writeText(text);
      button.lastChild.textContent = "Copied";
    } catch {
      button.lastChild.textContent = "Select and copy";
    }
  }

  function setRunning(next) {
    running = next;
    ui.sendBtn.hidden = next;
    ui.stopBtn.hidden = !next;
    ui.input.disabled = next;
    ui.pickBtn.disabled = next;
    renderChips();
    if (!next) ui.input.focus();
  }

  function autosize() {
    ui.input.style.height = "auto";
    ui.input.style.height = `${Math.min(ui.input.scrollHeight, 120)}px`;
  }

  /**
   * Send the draft. Nothing is cleared until the background accepted the run (event "accepted"): a refusal (no
   * helper, bad image, no consent...) leaves text, images and picked elements where they were.
   */
  async function submit() {
    if (running || configured === false) return;
    if (!ui.input.value.trim() && !attachments.length && !attachingCount) return;
    setRunning(true); // locks the draft while it is completed
    const turn = ++submitTurn;
    // Pending work first: files still being decoded and picked-element changes the page has not acknowledged.
    await attaching;
    await selectionOps;
    if (turn !== submitTurn) return; // Stop (or a new chat) while waiting
    const text = ui.input.value.trim();
    if (!text && !attachments.length) return setRunning(false);
    run = { text, picks: chips.slice(), images: attachments.slice(), committed: false };
    const hint = run.picks.length
      ? `\n\n[The user picked ${run.picks.length} element(s) on the page with the picker. Call get_user_selection to see them.]`
      : "";
    startRun((text || IMAGE_ONLY_PROMPT) + hint, run.images);
  }

  /** The background took the message: now it belongs to the conversation, not the draft. */
  function commitRun() {
    if (!run || run.committed) return;
    run.committed = true;
    ui.input.value = "";
    autosize();
    attachments = [];
    renderAttachments();
    showNotice([]);
    addUserBubble(run.text, run);
  }

  function startRun(prompt, images) {
    lastAssistantText = "";
    const current = chrome.runtime.connect({ name: AGENT_PORT });
    port = current;
    current.onMessage.addListener(onAgentEvent);
    current.onDisconnect.addListener(() => {
      if (port !== current) return;
      port = null;
      if (running) {
        finishActivity();
        const kept = run && !run.committed;
        endRun({ clear: false });
        addError(kept ? "Lost the connection to Perso XXL. Your message is still in the box; send it again." : "Lost the connection to Perso XXL. Please send your message again.");
      }
    });
    current.postMessage({ type: "run", text: prompt, images: images.map(({ mimeType, data }) => ({ mimeType, data })) });
  }

  function onAgentEvent(event) {
    if (event.kind !== "error" && !(event.kind === "done" && event.cancelled)) commitRun(); // "accepted", or anything that implies it
    switch (event.kind) {
      case "text":
        finishActivity();
        lastAssistantText = event.text;
        addBubble("assistant", event.text);
        break;
      case "tool":
        addActivity(event.label);
        break;
      case "tool_result":
        finishActivity(event.label ?? undefined);
        break;
      case "done":
        if (event.cancelled) {
          addMessage(h("div", { class: "note" }, "Stopped."));
          endRun({ clear: false });
        } else {
          if (event.text && event.text !== lastAssistantText) addBubble("assistant", event.text);
          // The picked elements belonged to the message that has now been answered (the agent may have asked for
          // them at any point during the run, so not earlier). Only that message's elements go; Send stays locked
          // until the page has dropped them, so a follow-up cannot pick them up again.
          endRun({ clear: true });
        }
        break;
      case "error":
        endRun({ clear: false });
        if (event.code === "not_configured") refreshStatus();
        else addError(event.message, event.command);
        break;
    }
  }

  /** Close the port and unlock the composer (after the selection of an answered message has been cleared). */
  async function endRun({ clear }) {
    finishActivity();
    const finished = port;
    port = null;
    finished?.disconnect();
    const finishedRun = run;
    if (clear && finishedRun?.picks.length) await dropChips(finishedRun.picks.map(({ id }) => id), { all: true });
    if (run === finishedRun) run = null;
    setRunning(false);
  }

  function cancelRun() {
    if (!port && running && !run) {
      submitTurn += 1;
      setRunning(false);
    }
    port?.postMessage({ type: "cancel" });
  }

  function newChat() {
    cancelRun();
    chrome.runtime.sendMessage({ type: RPC.CLEAR_CHAT });
    renderEmptyState();
  }

  // ---- picked elements (the picker itself runs in the page; the page draws a numbered mark over each one)
  const startPicking = () => sendToPage(RPC.PICKER_START);

  function renderPicking() {
    ui.panel.classList.toggle("picking", picking);
    ui.pickbar.hidden = !picking;
    ui.pickDone.hidden = !chips.length;
    ui.pickBtn.classList.toggle("active", picking);
    ui.pickBtn.setAttribute("aria-pressed", String(picking));
  }

  function chipNode({ id, label }, index) {
    const locked = running; // sent with the message that is being answered
    const point = (on) => sendToPage(RPC.PICKER_HIGHLIGHT, on ? { id } : {});
    return h(
      "span",
      { class: `chip${locked ? " locked" : ""}`, onMouseenter: () => point(true), onMouseleave: () => point(false) },
      h(
        "button",
        {
          type: "button",
          class: "chip-body",
          title: "Show it on the page",
          "aria-label": `Element ${index + 1}: ${label}. Show it on the page`,
          onClick: () => sendToPage(RPC.PICKER_REVEAL, { id }),
          onFocus: () => point(true),
          onBlur: () => point(false),
        },
        h("span", { class: "num" }, String(index + 1)),
        h("span", { class: "chip-label" }, label),
      ),
      locked ? null : h("button", { type: "button", class: "chip-x", "aria-label": `Remove element ${index + 1}`, onClick: () => dropChips([id]) }, "×"),
    );
  }

  /**
   * Take picked elements out of the selection, here at once and in the page in order. `all`: these are every element
   * a finished message used (one request); otherwise a single chip's ×.
   */
  function dropChips(ids, { all = false } = {}) {
    ids.forEach((id) => removing.add(id));
    chips = chips.filter((chip) => !ids.includes(chip.id));
    renderChips();
    selectionOps = selectionOps.then(() => (all ? sendToPage(RPC.PICKER_CLEAR, { ids }) : sendToPage(RPC.PICKER_REMOVE, { id: ids[0] })));
    return selectionOps;
  }

  function renderChips() {
    ui.chips.replaceChildren(...chips.map(chipNode));
    renderAttachNote();
  }

  function renderAttachNote() {
    const any = chips.length > 0 || attachments.length > 0;
    ui.attachNote.hidden = !any;
    ui.attachNote.classList.toggle("sent", running);
    ui.attachNote.lastChild.textContent = running ? "Sent with your message" : "Attached to your next message";
  }

  // ---- images (pasted or dropped)
  function renderAttachments() {
    ui.thumbs.replaceChildren(
      ...attachments.map((image, index) =>
        h(
          "span",
          { class: "thumb" },
          h("img", { src: dataUrl(image), alt: image.name || `Image ${index + 1}` }),
          h("button", { type: "button", "aria-label": `Remove image ${index + 1}`, title: "Remove", onClick: () => removeAttachment(image) }, "×"),
        ),
      ),
    );
    renderAttachNote();
  }

  function removeAttachment(image) {
    attachments = attachments.filter((a) => a !== image);
    renderAttachments();
  }

  function showNotice(messages) {
    clearTimeout(noticeTimer);
    ui.notice.textContent = messages.join(" ");
    ui.notice.hidden = messages.length === 0;
    if (messages.length) noticeTimer = setTimeout(() => showNotice([]), NOTICE_MS);
  }

  /** Batches run one after the other, so quotas are checked against everything already attached. */
  function attachFiles(files) {
    if (running || !files.length) return attaching;
    attachingCount += 1;
    attaching = attaching.then(async () => {
      try {
        const { images, errors } = await takeImages(files, attachments);
        attachments = [...attachments, ...images];
        renderAttachments();
        showNotice(errors);
      } catch {
        showNotice(["Could not read that image."]);
      } finally {
        attachingCount -= 1;
      }
    });
    return attaching;
  }

  /** Images on the clipboard (a screenshot, "copy image") are attached; anything with text is pasted as text as usual. */
  function pasteIntoComposer(event) {
    const data = event.clipboardData;
    const files = [...(data?.files ?? [])];
    if (!files.length || data.getData("text/plain")) return;
    event.preventDefault();
    attachFiles(files);
  }

  function listenForDrops() {
    const carriesFiles = (e) => [...(e.dataTransfer?.types ?? [])].includes("Files");
    let depth = 0;
    const setDropping = (on) => {
      ui.drop.hidden = !on;
    };
    document.addEventListener("dragenter", (e) => {
      if (!carriesFiles(e)) return;
      depth += 1;
      setDropping(!running);
    });
    document.addEventListener("dragleave", (e) => {
      if (!carriesFiles(e)) return;
      depth = Math.max(0, depth - 1);
      if (!depth) setDropping(false);
    });
    // Without preventDefault on dragover the browser would open the dropped file in this frame.
    document.addEventListener("dragover", (e) => {
      if (carriesFiles(e)) e.preventDefault();
    });
    document.addEventListener("drop", (e) => {
      if (!carriesFiles(e)) return;
      e.preventDefault();
      depth = 0;
      setDropping(false);
      attachFiles([...e.dataTransfer.files]);
    });
  }

  // ---- "This page" list
  /** Shows when the browser could not yet remove or update a script (the background keeps retrying). */
  function watchScriptSync() {
    const show = (state) => {
      ui.scriptNotice.hidden = !state?.pending;
      ui.scriptNotice.textContent = state?.pending ? BANNER_WARNING : "";
      if (!state?.pending && unverified.clear()) renderPageMods();
    };
    try {
      chrome.storage.local.get("javascriptSync").then((stored) => show(stored.javascriptSync), () => {});
      chrome.storage.onChanged.addListener((changes, area) => {
        if (area === "local" && changes.javascriptSync) show(changes.javascriptSync.newValue);
      });
    } catch {}
  }

  function setMods(mods) {
    allMods = mods;
    pageMods = pageUrl ? mods.filter((m) => scopeMatches(m.scope, pageUrl)) : [];
    renderPageMods();
  }

  function renderPageMods() {
    ui.tabPage.textContent = pageMods.length ? `This page (${pageMods.length})` : "This page";
    ui.pageEmpty.hidden = pageMods.length > 0;
    const removed = unverified.deleted().filter((gone) => !pageMods.some((mod) => mod.id === gone.id));
    ui.pageList.replaceChildren(
      ...removed.map((gone) => h("li", { class: "mod off" }, h("div", { class: "mod-text" }, h("span", { class: "mod-title" }, gone.title), h("span", { class: "mod-request" }, ROW_WARNING)))),
      ...pageMods.map(modRow),
    );
  }

  const turnOff = async (mod) => {
    const turningOff = mod.enabled;
    const updated = await store.setEnabled(mod.id, !mod.enabled);
    if (turningOff && updated && unverified.note(mod, updated.applied)) renderPageMods();
  };
  const remove = async (mod) => {
    const removed = await store.remove(mod.id);
    // null: another delete of the same change already went through (and reported its own verdict).
    if (removed && unverified.note(mod, removed.applied, { deleted: true })) renderPageMods();
  };

  function modRow(mod) {
    const confirming = pendingDelete === mod.id;
    return h(
      "li",
      { class: `mod${mod.enabled ? "" : " off"}` },
      h(
        "button",
        {
          type: "button",
          class: "switch",
          role: "switch",
          "aria-checked": String(mod.enabled),
          "aria-label": `${mod.title}: ${mod.enabled ? "on" : "off"}`,
          onClick: () => turnOff(mod),
        },
        h("span", { class: "knob" }),
      ),
      h("div", { class: "mod-text" }, h("span", { class: "mod-title" }, mod.title), mod.javascript ? h("span", { class: "script-badge", title: "Starts on the next page load. Turning it off or deleting it does not stop a copy already running until you reload." }, "JavaScript") : null, mod.request ? h("span", { class: "mod-request" }, mod.request) : null, unverified.warns(mod.id) ? h("span", { class: "mod-request" }, ROW_WARNING) : null),
      confirming
        ? h("button", { type: "button", class: "danger", onClick: () => remove(mod) }, "Delete?")
        : iconButton("trash", `Delete ${mod.title}`, () => askDelete(mod.id)),
    );
  }

  function askDelete(id) {
    pendingDelete = id;
    renderPageMods();
    setTimeout(() => {
      if (pendingDelete !== id) return;
      pendingDelete = null;
      renderPageMods();
    }, CONFIRM_DELETE_MS);
  }

  return { mount };
}

createPanel({ store: createStoreClient() }).mount();
