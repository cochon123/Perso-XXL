// The chat panel UI. It runs in an extension-origin page (panel.html) that the content script embeds in an
// iframe, so the website can neither see its DOM nor its keystrokes. This page talks to the background and to
// storage directly; the only things it needs from the web page (the URL, picking elements) come through the
// content script, via the background (see RPC.PAGE_STATE and friends in common/messages.js).

import { scopeMatches } from "../../../shared/modification.js";
import { AGENT_PORT, RPC } from "../common/messages.js";
import { createStoreClient } from "../common/storage.js";

const LOGO_PATH = "../assets/logo.png";
const SUGGESTIONS = ["Hide the distracting parts", "Make this page dark", "Make the text bigger"];
const CONFIRM_DELETE_MS = 3000;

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
  let pendingDelete = null;

  const sendToPage = (type, extra = {}) => chrome.runtime.sendMessage({ type, ...extra }).catch(() => {});

  function mount() {
    document.body.append(buildPanel());
    store.watch((mods) => setMods(mods));
    store.list().then(setMods);
    store.watchSettings(refreshStatus);
    chrome.runtime.onMessage.addListener(onPageMessage);
    // Keyboard shortcuts and the picker hand focus back here.
    window.addEventListener("focus", () => ui.chatView.hidden || ui.input.focus());
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape") sendToPage(RPC.PANEL_CLOSE);
    });
    renderEmptyState();
    ui.input.focus();
    refreshStatus().then(() => sendToPage(RPC.PANEL_READY));
  }

  // Only the content script of our own tab may tell us about the page.
  function onPageMessage(message, sender) {
    if (message?.type !== RPC.PAGE_STATE) return;
    if (sender.id !== chrome.runtime.id || sender.frameId !== 0 || tabId == null || sender.tab?.id !== tabId) return;
    pageUrl = String(message.url ?? "");
    chips = Array.isArray(message.chips) ? message.chips : [];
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
      onKeydown: (e) => {
        if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
          e.preventDefault();
          submit();
        }
      },
    });
    ui.chips = h("div", { class: "chips" });
    ui.pickBtn = iconButton("pick", "Pick an element on the page", startPicking, { class: "icon-btn pick" });
    ui.sendBtn = iconButton("send", "Send", submit, { class: "icon-btn send" });
    ui.stopBtn = iconButton("stop", "Stop", cancelRun, { class: "icon-btn stop", hidden: true });
    ui.composer = h(
      "div",
      { class: "composer" },
      ui.chips,
      h("div", { class: "composer-row" }, ui.pickBtn, ui.input, ui.sendBtn, ui.stopBtn),
    );
    ui.chatView = h("div", { class: "view chat" }, ui.messages, ui.setup, ui.composer);

    ui.pageList = h("ul", { class: "mods" });
    ui.pageEmpty = h("p", { class: "empty" }, "Nothing has been changed on this page yet. Ask for something in the chat.");
    ui.pageView = h("div", { class: "view page", hidden: true }, ui.pageEmpty, ui.pageList);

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

    ui.panel = h(
      "section",
      {
        class: "panel",
        role: "dialog",
        "aria-label": "Perso XXL",
      },
      ui.header,
      ui.tabs,
      ui.chatView,
      ui.pageView,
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

  const addBubble = (role, text) => addMessage(h("div", { class: `bubble ${role}` }, text));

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
    if (!next) ui.input.focus();
  }

  function autosize() {
    ui.input.style.height = "auto";
    ui.input.style.height = `${Math.min(ui.input.scrollHeight, 120)}px`;
  }

  function submit() {
    const text = ui.input.value.trim();
    if (!text || running || configured === false) return;
    ui.input.value = "";
    autosize();
    addBubble("user", text);
    const hint = chips.length
      ? `\n\n[The user picked ${chips.length} element(s) on the page with the picker. Call get_user_selection to see them.]`
      : "";
    startRun(text + hint);
  }

  function startRun(prompt) {
    lastAssistantText = "";
    setRunning(true);
    const current = chrome.runtime.connect({ name: AGENT_PORT });
    port = current;
    current.onMessage.addListener(onAgentEvent);
    current.onDisconnect.addListener(() => {
      if (port !== current) return;
      port = null;
      if (running) {
        finishActivity();
        setRunning(false);
        addError("Lost the connection to Perso XXL. Please send your message again.");
      }
    });
    current.postMessage({ type: "run", text: prompt });
  }

  function onAgentEvent(event) {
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
        finishRun();
        if (event.cancelled) addMessage(h("div", { class: "note" }, "Stopped."));
        else if (event.text && event.text !== lastAssistantText) addBubble("assistant", event.text);
        break;
      case "error":
        finishRun();
        if (event.code === "not_configured") refreshStatus();
        else addError(event.message, event.command);
        break;
    }
  }

  function finishRun() {
    finishActivity();
    setRunning(false);
    const finished = port;
    port = null;
    finished?.disconnect();
  }

  function cancelRun() {
    port?.postMessage({ type: "cancel" });
  }

  function newChat() {
    cancelRun();
    chrome.runtime.sendMessage({ type: RPC.CLEAR_CHAT });
    renderEmptyState();
  }

  // ---- picked elements (the picker itself runs in the page)
  const startPicking = () => sendToPage(RPC.PICKER_START);

  function renderChips() {
    ui.chips.replaceChildren(
      ...chips.map(({ id, label }) =>
        h(
          "span",
          { class: "chip" },
          label,
          h("button", { type: "button", "aria-label": `Remove ${label}`, onClick: () => sendToPage(RPC.PICKER_REMOVE, { id }) }, "×"),
        ),
      ),
    );
  }

  // ---- "This page" list
  function setMods(mods) {
    allMods = mods;
    pageMods = pageUrl ? mods.filter((m) => scopeMatches(m.scope, pageUrl)) : [];
    renderPageMods();
  }

  function renderPageMods() {
    ui.tabPage.textContent = pageMods.length ? `This page (${pageMods.length})` : "This page";
    ui.pageEmpty.hidden = pageMods.length > 0;
    ui.pageList.replaceChildren(...pageMods.map(modRow));
  }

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
          onClick: () => store.setEnabled(mod.id, !mod.enabled),
        },
        h("span", { class: "knob" }),
      ),
      h("div", { class: "mod-text" }, h("span", { class: "mod-title" }, mod.title), mod.request ? h("span", { class: "mod-request" }, mod.request) : null),
      confirming
        ? h("button", { type: "button", class: "danger", onClick: () => store.remove(mod.id) }, "Delete?")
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
