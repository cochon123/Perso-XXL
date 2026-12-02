// The in-page chat panel. Lives in a closed shadow root on a <pxxl-ui data-pxxl-ui> element so the
// page cannot style it and DOM snapshots skip it.

import { scopeMatches } from "../../../shared/modification.js";
import { AGENT_PORT, RPC } from "../common/messages.js";
import { createPicker } from "./picker.js";
import styles from "./panel.css";

const HOST_TAG = "pxxl-ui";
const FONT_FAMILY = "Perso XXL Chewy";
const FONT_PATH = "assets/Chewy-Regular.ttf";
const LOGO_PATH = "assets/logo.png";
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

export function createPanel({ store }) {
  let root = null; // built on first open
  let ui = {};
  let open = false;
  let running = false;
  let configured = null; // unknown until the background answers
  let port = null;
  let activity = null; // the tool line still in progress
  let lastAssistantText = "";
  let pageMods = [];
  const picked = [];
  let picker = null;
  let pendingDelete = null;

  const assetUrl = (path) => chrome.runtime.getURL(path);

  // ---- mounting
  function mount() {
    const host = document.createElement(HOST_TAG);
    host.setAttribute("data-pxxl-ui", "");
    root = host.attachShadow({ mode: "closed" });
    root.append(h("style", {}, styles), buildPanel());
    document.documentElement.append(host);
    loadFont();
    store.watch((mods) => setPageMods(mods));
    store.list().then(setPageMods);
    store.watchSettings(refreshStatus);
    renderEmptyState();
  }

  // Shadow roots cannot declare @font-face, so register the font on the page. Loading the bytes
  // ourselves keeps it working under strict page CSP rules.
  async function loadFont() {
    try {
      const data = await (await fetch(assetUrl(FONT_PATH))).arrayBuffer();
      const face = new FontFace(FONT_FAMILY, data);
      await face.load();
      document.fonts.add(face);
    } catch {
      // The wordmark falls back to a cursive system font.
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
      { class: "header", onDblclick: resetPosition },
      h("img", { class: "logo", src: assetUrl(LOGO_PATH), alt: "" }),
      h("span", { class: "wordmark" }, "Perso XXL"),
      h("span", { class: "spacer" }),
      iconButton("plus", "New chat", newChat),
      iconButton("close", "Close (Esc)", () => setOpen(false)),
    );
    ui.header.addEventListener("pointerdown", startDrag);

    ui.panel = h(
      "section",
      {
        class: "panel",
        role: "dialog",
        "aria-label": "Perso XXL",
        hidden: true,
        // Keep typing away from site keyboard shortcuts.
        onKeydown: (e) => {
          e.stopPropagation();
          if (e.key === "Escape") setOpen(false);
        },
        onKeyup: (e) => e.stopPropagation(),
        onKeypress: (e) => e.stopPropagation(),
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

  // ---- open / close
  function setOpen(next) {
    if (next && !root) mount();
    open = next;
    ui.panel.hidden = !next;
    if (next) {
      refreshStatus();
      ui.input.focus();
    } else {
      picker?.stop();
    }
  }

  async function refreshStatus() {
    try {
      const status = await chrome.runtime.sendMessage({ type: RPC.PANEL_OPENED });
      configured = Boolean(status?.configured);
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
    const hint = picked.length
      ? `\n\n[The user picked ${picked.length} element(s) on the page with the picker. Call get_user_selection to see them.]`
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

  // ---- picked elements
  function startPicking() {
    picker ??= createPicker({
      document,
      window,
      onPick: (el, { additive }) => {
        picked.push(el);
        renderChips();
        // Shift+click keeps the picker running, so the panel stays out of the way until it ends.
        if (!additive) reveal();
      },
      onCancel: reveal,
    });
    ui.panel.style.visibility = "hidden";
    picker.start();
  }

  function reveal() {
    ui.panel.style.visibility = "";
    ui.input.focus();
  }

  const describePicked = (el) => {
    const text = (el.textContent ?? "").trim().replace(/\s+/g, " ").slice(0, 24);
    return `${el.tagName.toLowerCase()}${text ? ` “${text}”` : ""}`;
  };

  function renderChips() {
    ui.chips.replaceChildren(
      ...picked.map((el) =>
        h(
          "span",
          { class: "chip" },
          describePicked(el),
          h("button", { type: "button", "aria-label": `Remove ${describePicked(el)}`, onClick: () => { picked.splice(picked.indexOf(el), 1); renderChips(); } }, "×"),
        ),
      ),
    );
  }

  // ---- "This page" list
  function setPageMods(allMods) {
    pageMods = allMods.filter((m) => scopeMatches(m.scope, location.href));
    renderPageMods();
  }

  function renderPageMods() {
    if (!root) return;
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

  // ---- dragging
  function startDrag(event) {
    if (event.target.closest("button")) return;
    const rect = ui.panel.getBoundingClientRect();
    const dx = event.clientX - rect.left;
    const dy = event.clientY - rect.top;
    ui.header.setPointerCapture(event.pointerId);
    const move = (e) => {
      const left = Math.min(Math.max(0, e.clientX - dx), window.innerWidth - rect.width);
      const top = Math.min(Math.max(0, e.clientY - dy), window.innerHeight - 48);
      Object.assign(ui.panel.style, { left: `${left}px`, top: `${top}px`, right: "auto", bottom: "auto" });
    };
    const end = () => {
      ui.header.removeEventListener("pointermove", move);
      ui.header.removeEventListener("pointerup", end);
    };
    ui.header.addEventListener("pointermove", move);
    ui.header.addEventListener("pointerup", end);
  }

  const resetPosition = () => Object.assign(ui.panel.style, { left: "", top: "", right: "", bottom: "" });

  return {
    toggle: () => setOpen(!open),
    /** The page URL changed (single-page navigation): the "This page" list depends on it. */
    refresh() {
      store.list().then(setPageMods);
    },
    /** Elements the user picked that are still on the page. */
    pickedElements() {
      for (let i = picked.length - 1; i >= 0; i -= 1) if (!picked[i].isConnected) picked.splice(i, 1);
      if (root) renderChips();
      return [...picked];
    },
  };
}
