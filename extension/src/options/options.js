// Settings page: choose the AI, connect agents, manage saved modifications.

import {
  CLAUDE_MCP_COMMAND,
  CODEX_MCP_COMMAND,
  MCP_JSON,
  PAIR_COMMAND_PREFIX,
  PAIRING_SETUP_PREFIX,
  SERVE_COMMAND,
} from "../common/commands.js";
import { RPC } from "../common/messages.js";
import { requestDataConsent } from "../common/data-consent.js";
import { API_PROVIDERS, LOCAL_PROVIDERS, isLocalProvider, testProvider } from "../common/providers.js";
import { createStoreClient } from "../common/storage.js";

const store = createStoreClient();
const $ = (selector) => document.querySelector(selector);
const ALL_SITES = { origins: ["<all_urls>"] };
const BRIDGE_POLL_MS = 3000;
const SAVE_DEBOUNCE_MS = 400;

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key === "class") node.className = value;
    else if (key.startsWith("on")) node.addEventListener(key.slice(2).toLowerCase(), value);
    else if (value !== false && value != null) node.setAttribute(key, value === true ? "" : value);
  }
  node.append(...children.flat().filter((c) => c != null));
  return node;
}

// ---- host permission (Firefox does not grant it at install) -----------------------------------

async function initPermission() {
  const banner = $("#permission");
  const update = async () => {
    banner.hidden = await chrome.permissions.contains(ALL_SITES);
  };
  // permissions.request must run straight from the click.
  $("#allow-sites").addEventListener("click", () => chrome.permissions.request(ALL_SITES).then(update));
  chrome.permissions.onAdded?.addListener(update);
  chrome.permissions.onRemoved?.addListener(update);
  await update();
}

// ---- copy buttons and static commands ---------------------------------------------------------

function initCommands() {
  $("#serve-command").textContent = SERVE_COMMAND;
  $("#claude-command").textContent = CLAUDE_MCP_COMMAND;
  $("#codex-command").textContent = CODEX_MCP_COMMAND;
  $("#mcp-json").textContent = MCP_JSON;
  for (const button of document.querySelectorAll("[data-copy]")) {
    button.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText($(button.dataset.copy).textContent);
        button.textContent = "Copied";
      } catch {
        button.textContent = "Select and copy";
      }
      setTimeout(() => (button.textContent = "Copy"), 1800);
    });
  }
}

// ---- bridge status ----------------------------------------------------------------------------

let bridges = [];
let unpaired = false;

async function refreshBridges(rescan = false) {
  try {
    const status = await chrome.runtime.sendMessage({ type: rescan ? RPC.BRIDGE_RESCAN : RPC.BRIDGE_STATUS });
    bridges = status?.bridges ?? [];
    unpaired = Boolean(status?.unpaired);
  } catch {
    bridges = [];
    unpaired = false;
  }
  renderBridges();
}

function renderBridges() {
  const pill = $("#bridge-pill");
  const agents = [...new Set(bridges.flatMap((b) => b.agents))];
  pill.classList.toggle("on", bridges.length > 0);
  pill.textContent = bridges.length
    ? `Connected${agents.length ? ` · found ${agents.join(", ")}` : ""}`
    : unpaired
      ? "Found a Perso XXL helper, but it isn't paired with this browser. Copy the command below and run it."
      : "Not connected — no helper is running yet";
  renderLocalStatus();
}

function renderLocalStatus() {
  const provider = $('input[name="mode"]:checked')?.value;
  if (!isLocalProvider(provider)) return;
  const { agent, label } = LOCAL_PROVIDERS[provider];
  const found = bridges.some((b) => b.agents.includes(agent));
  const status = $("#local-status");
  status.className = found ? "ok" : "bad";
  status.textContent = found
    ? `${label.replace(" on this computer", "")} was found. You are all set.`
    : bridges.length
      ? `The helper is running but ${label.replace(" on this computer", "")} was not found on this computer.`
      : unpaired
        ? 'A helper is running but it isn\'t paired with this browser yet. Under "Use from your AI agent" below, copy the command and run it once.'
        : "Waiting for the helper…";
}

// ---- pairing -----------------------------------------------------------------------------------

async function showPairing(type) {
  const pairing = await chrome.runtime.sendMessage({ type });
  $("#setup-command").textContent = PAIRING_SETUP_PREFIX + pairing.code;
  $("#pair-command").textContent = PAIR_COMMAND_PREFIX + pairing.code;
}

function initPairing() {
  showPairing(RPC.PAIRING_GET);
  const reset = $("#reset-pairing");
  reset.addEventListener("click", async () => {
    if (!reset.classList.contains("danger")) {
      reset.classList.add("danger");
      reset.textContent = "Really reset? Paired helpers will need the new command";
      setTimeout(() => {
        reset.classList.remove("danger");
        reset.textContent = "Reset pairing";
      }, 5000);
      return;
    }
    reset.classList.remove("danger");
    reset.textContent = "Reset pairing";
    await showPairing(RPC.PAIRING_RESET);
    refreshBridges(true);
  });
}

// ---- "Your AI" ---------------------------------------------------------------------------------

let settings = null; // effective settings: the stored ones with the default provider filled in
let pendingPatch = {}; // changes not yet sent to the background
let saveTimer = null;

const modeOf = (provider) => (isLocalProvider(provider) ? provider : "api");

function initProviderSelect() {
  const select = $("#provider");
  for (const [id, preset] of Object.entries(API_PROVIDERS)) select.append(el("option", { value: id }, preset.label));
}

function renderSettings() {
  const mode = modeOf(settings.provider);
  $(`input[name="mode"][value="${mode}"]`).checked = true;
  $("#api-fields").hidden = mode !== "api";
  $("#local-fields").hidden = mode === "api";
  if (mode === "api") {
    const id = settings.provider;
    const preset = API_PROVIDERS[id];
    $("#provider").value = id;
    $("#data-provider").textContent = preset.label;
    $("#base-url-field").hidden = id !== "custom";
    $("#base-url").value = settings.baseUrl;
    $("#api-key").value = settings.apiKey;
    $("#model").value = settings.model;
    $("#model").placeholder = preset.model || "model name";
    $("#key-link").hidden = !preset.keyUrl;
    $("#key-link").href = preset.keyUrl || "#";
  }
  renderLocalStatus();
}

function scheduleSave(patch) {
  settings = { ...settings, ...patch };
  pendingPatch = { ...pendingPatch, ...patch };
  clearTimeout(saveTimer);
  saveTimer = setTimeout(async () => {
    const patchToSend = pendingPatch;
    pendingPatch = {};
    await store.saveSettings(patchToSend);
    $("#saved").textContent = "Saved.";
    setTimeout(() => ($("#saved").textContent = ""), 1500);
  }, SAVE_DEBOUNCE_MS);
}

function initSettingsForm() {
  for (const radio of document.querySelectorAll('input[name="mode"]')) {
    radio.addEventListener("change", () => {
      if (radio.value === "api") requestDataConsent();
      // A key must never be sent to a provider it was not made for, so switching clears it.
      scheduleSave(radio.value === "api" ? { provider: "openrouter", apiKey: "", model: "", baseUrl: "" } : { provider: radio.value });
      renderSettings();
      refreshBridges(true);
    });
  }
  $("#provider").addEventListener("change", (e) => {
    requestDataConsent();
    scheduleSave({ provider: e.target.value, apiKey: "", model: "", baseUrl: "" });
    renderSettings();
  });
  for (const [selector, field] of [["#base-url", "baseUrl"], ["#api-key", "apiKey"], ["#model", "model"]]) {
    $(selector).addEventListener("input", (e) => scheduleSave({ [field]: e.target.value }));
  }
  $("#test").addEventListener("click", runTest);
}

async function runTest() {
  const result = $("#test-result");
  result.className = "";
  result.textContent = "Testing…";
  const outcome = await testProvider(settings);
  result.className = outcome.ok ? "ok" : "bad";
  result.textContent = outcome.message;
  const list = $("#model-list");
  list.replaceChildren(...outcome.models.map((m) => el("option", { value: m })));
}

// ---- "Your changes" ----------------------------------------------------------------------------

function groupBySite(mods) {
  const sites = new Map();
  for (const mod of mods) sites.set(mod.scope.host, [...(sites.get(mod.scope.host) ?? []), mod]);
  return [...sites].sort(([a], [b]) => a.localeCompare(b));
}

function modRow(mod) {
  const details = el("pre", { hidden: true }, JSON.stringify({ scope: mod.scope, css: mod.css, rules: mod.rules }, null, 2));
  const switchBtn = el("button", {
    type: "button",
    class: "switch",
    role: "switch",
    "aria-checked": String(mod.enabled),
    "aria-label": `${mod.title}: ${mod.enabled ? "on" : "off"}`,
    onClick: () => store.setEnabled(mod.id, !mod.enabled),
  });
  const viewBtn = el("button", { type: "button", onClick: () => {
    details.hidden = !details.hidden;
    viewBtn.textContent = details.hidden ? "View" : "Hide";
  } }, "View");
  const deleteBtn = el("button", { type: "button", onClick: () => {
    if (deleteBtn.classList.contains("danger")) return store.remove(mod.id);
    deleteBtn.classList.add("danger");
    deleteBtn.textContent = "Really delete?";
    setTimeout(() => {
      deleteBtn.classList.remove("danger");
      deleteBtn.textContent = "Delete";
    }, 3000);
  } }, "Delete");
  return el(
    "div",
    { class: `mod${mod.enabled ? "" : " off"}` },
    switchBtn,
    el("div", { class: "mod-text" }, el("strong", {}, mod.title), mod.request ? el("span", { class: "mod-request" }, mod.request) : null),
    viewBtn,
    deleteBtn,
    details,
  );
}

function renderMods(mods) {
  const container = $("#mods");
  if (!mods.length) {
    container.replaceChildren(el("p", { class: "hint" }, "Nothing yet. Open a website, click the Perso XXL button, and ask for a change."));
    return;
  }
  const open = new Set([...container.querySelectorAll("details.site[open]")].map((d) => d.dataset.host));
  container.replaceChildren(
    ...groupBySite(mods).map(([host, list]) =>
      el(
        "details",
        { class: "site", "data-host": host, open: open.size ? open.has(host) : true },
        el("summary", {}, host, el("small", {}, `${list.length} change${list.length === 1 ? "" : "s"}`)),
        list.map(modRow),
      ),
    ),
  );
}

function initTransfer() {
  const result = $("#transfer-result");
  const say = (text, bad = false) => {
    result.className = bad ? "bad" : "ok";
    result.textContent = text;
  };

  $("#export").addEventListener("click", async () => {
    const mods = await store.list();
    const blob = new Blob([JSON.stringify({ format: "perso-xxl", version: 1, modifications: mods }, null, 2)], { type: "application/json" });
    const link = el("a", { href: URL.createObjectURL(blob), download: "perso-xxl-changes.json" });
    link.click();
    URL.revokeObjectURL(link.href);
    say(`Exported ${mods.length} change${mods.length === 1 ? "" : "s"}.`);
  });

  $("#import").addEventListener("click", () => $("#import-file").click());
  $("#import-file").addEventListener("change", async (e) => {
    const [file] = e.target.files;
    e.target.value = "";
    if (!file) return;
    try {
      const data = JSON.parse(await file.text());
      const items = Array.isArray(data) ? data : data?.modifications;
      if (!Array.isArray(items)) throw new Error("This file does not contain a list of changes.");
      const { imported, problems } = await store.importAll(items);
      const skipped = problems.map((p) => `“${p.title}”: ${p.message}`).join(" · ");
      say(`Imported ${imported}.${problems.length ? ` Skipped ${problems.length} — ${skipped}` : ""}`, problems.length > 0 && imported === 0);
    } catch (error) {
      say(`Could not import: ${error.message}`, true);
    }
  });
}

// ---- boot --------------------------------------------------------------------------------------

async function init() {
  initCommands();
  initPairing();
  initProviderSelect();
  initSettingsForm();
  initTransfer();
  $("#rescan").addEventListener("click", () => refreshBridges(true));

  settings = await store.getSettings();
  renderSettings();
  renderMods(await store.list());
  store.watch(renderMods);

  initPermission();
  refreshBridges(true);
  // While nothing is connected, look for helpers on every tick so a freshly pasted pairing command shows up at once.
  setInterval(() => refreshBridges(bridges.length === 0), BRIDGE_POLL_MS);
}

init();
