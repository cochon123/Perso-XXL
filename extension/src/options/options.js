// Settings page: choose the AI, connect agents, manage saved modifications.

import {
  AGENT_PROMPT,
  SETUP_COMMAND,
} from "../common/commands.js";
import { RPC } from "../common/messages.js";
import { requestDataConsent } from "../common/data-consent.js";
import { API_PROVIDERS, LOCAL_PROVIDERS, isLocalProvider, testProvider } from "../common/providers.js";
import { BANNER_WARNING, ROW_WARNING, createUnverified } from "../common/script-pending.js";
import { createStoreClient } from "../common/storage.js";

const store = createStoreClient();
const $ = (selector) => document.querySelector(selector);
const ALL_SITES = { origins: ["<all_urls>"] };
const HELPER_POLL_MS = 3000;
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
  $("#setup-prompt").textContent = AGENT_PROMPT;
  $("#setup-prompt-local").textContent = AGENT_PROMPT;
  $("#setup-command").textContent = SETUP_COMMAND;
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

// ---- helper status ----------------------------------------------------------------------------

let helper = { state: "idle", detail: "", agents: [] };

async function refreshHelper(reconnect = false) {
  try {
    const status = await chrome.runtime.sendMessage({ type: reconnect ? RPC.HELPER_RECONNECT : RPC.HELPER_STATUS });
    helper = status?.helper ?? { state: "idle", detail: "", agents: [] };
  } catch {
    helper = { state: "error", detail: "", agents: [] };
  }
  renderHelper();
}

const connected = () => helper.state === "connected";

function renderHelper() {
  const pill = $("#bridge-pill");
  pill.classList.toggle("on", connected());
  pill.textContent = {
    connected: `Helper connected${helper.agents.length ? ` · found ${helper.agents.join(", ")}` : ""}`,
    "not-installed": "Helper not installed yet. Tell your AI agent the sentence below.",
    forbidden: "The helper is installed for a different Perso XXL build. Run the setup again.",
    connecting: "Connecting to the helper…",
  }[helper.state] ?? `Helper not running${helper.detail ? `: ${helper.detail}` : ""}. Tell your AI agent the sentence below.`;
  renderLocalStatus();
}

function renderLocalStatus() {
  const provider = $('input[name="mode"]:checked')?.value;
  if (!isLocalProvider(provider)) return;
  const { agent, label } = LOCAL_PROVIDERS[provider];
  const short = label.replace(" on this computer", "");
  const found = connected() && helper.agents.includes(agent);
  const status = $("#local-status");
  status.className = found ? "ok" : "bad";
  status.textContent = found
    ? `${short} was found. You are all set.`
    : connected()
      ? `The helper is running but ${short} was not found on this computer.`
      : "The helper is not installed or not running yet.";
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
      refreshHelper(true);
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

// ---- JavaScript permissions ---------------------------------------------------------------------

function wireJavaScriptSettings() {
  const toggle = $("#javascript-enabled");
  const status = $("#javascript-status");
  const sites = $("#javascript-sites");
  const firefox = Boolean(globalThis.browser?.runtime?.getBrowserInfo);
  const help = firefox
    ? "Allow the browser’s user scripts permission to run JavaScript."
    : "Open your browser’s Extensions page, choose Perso XXL → Details, and turn on Allow user scripts. Requires Chrome or Chromium 135 or newer.";

  async function send(action, values = {}) {
    const reply = await chrome.runtime.sendMessage({ type: RPC.SCRIPT_SETTINGS, action, ...values });
    if (!reply || reply.error) throw new Error(reply?.error ?? "JavaScript settings did not respond.");
    return reply.result;
  }

  async function update(action = "status", values) {
    try {
      const config = await send(action, values);
      toggle.disabled = false;
      toggle.checked = config.enabled;
      status.textContent = config.enabled && !config.available ? help : "";
      if (config.sync?.pending) {
        status.textContent = "Your change is saved, but the browser has not applied it yet, so a script you turned off or deleted may still run on the next load. Perso XXL will retry; reload the page after.";
      }
      sites.replaceChildren(...Object.entries(config.sites).sort(([a], [b]) => a.localeCompare(b)).map(([origin, choice]) =>
        el(
          "li", { class: "row" },
          el("span", {}, `${origin} · ${choice === "always" ? "Always allow requests" : "Decline future requests"}`),
          el("button", { type: "button", onClick: () => update("forget", { origin }) }, "Ask again"),
        ),
      ));
    } catch (error) {
      status.textContent = error.message;
    }
  }

  toggle.addEventListener("change", async () => {
    try {
      if (toggle.checked && firefox && !(await chrome.permissions.request({ permissions: ["userScripts"] }))) {
        toggle.checked = false;
        status.textContent = help;
        return;
      }
      await update("enable", { enabled: toggle.checked });
    } catch (error) {
      toggle.checked = false;
      status.textContent = error.message;
    }
  });
  window.addEventListener("focus", () => update("retry"));
  // The background reports whether the browser applied the changes; follow it live.
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "local" && changes.javascriptSync) update();
  });
  update();
}

// ---- "Your changes" ----------------------------------------------------------------------------

function groupBySite(mods) {
  const sites = new Map();
  for (const mod of mods) {
    const site = mod.scope.origin ?? mod.scope.host;
    sites.set(site, [...(sites.get(site) ?? []), mod]);
  }
  return [...sites].sort(([a], [b]) => a.localeCompare(b));
}

const unverified = createUnverified();
let shownMods = [];

function showMods(mods) {
  shownMods = mods;
  renderMods(mods);
}

/** The banner at the top follows `javascriptSync.pending`; when nothing is pending any more the row warnings go too. */
function watchScriptBanner() {
  const banner = $("#script-banner");
  const show = (state) => {
    banner.hidden = !state?.pending;
    banner.textContent = state?.pending ? BANNER_WARNING : "";
    if (!state?.pending && unverified.clear()) renderMods(shownMods);
  };
  chrome.storage.local.get("javascriptSync").then((stored) => show(stored.javascriptSync), () => {});
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "local" && changes.javascriptSync) show(changes.javascriptSync.newValue);
  });
}

function modRow(mod) {
  const details = el("pre", { hidden: true }, mod.javascript ?? JSON.stringify({ scope: mod.scope, css: mod.css, rules: mod.rules }, null, 2));
  const switchBtn = el("button", {
    type: "button",
    class: "switch",
    role: "switch",
    "aria-checked": String(mod.enabled),
    "aria-label": `${mod.title}: ${mod.enabled ? "on" : "off"}`,
    onClick: async () => {
      const turningOff = mod.enabled;
      const updated = await store.setEnabled(mod.id, !mod.enabled);
      if (turningOff && updated && unverified.note(mod, updated.applied)) renderMods(shownMods);
    },
  });
  const viewBtn = el("button", { type: "button", onClick: () => {
    details.hidden = !details.hidden;
    viewBtn.textContent = details.hidden ? "View" : "Hide";
  } }, "View");
  const deleteBtn = el("button", { type: "button", onClick: () => {
    if (deleteBtn.classList.contains("danger")) {
      return store.remove(mod.id).then((removed) => {
        // null: another delete of the same change already went through (and reported its own verdict).
        if (removed && unverified.note(mod, removed.applied, { deleted: true })) renderMods(shownMods);
      });
    }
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
    el("div", { class: "mod-text" }, el("strong", {}, mod.title), mod.javascript ? el("span", { class: "pill", title: "Starts on the next page load. Turning it off or deleting it does not stop a copy already running until you reload." }, "JavaScript") : null, mod.request ? el("span", { class: "mod-request" }, mod.request) : null),
    viewBtn,
    deleteBtn,
    details,
    unverified.warns(mod.id) ? el("p", { class: "mod-warning", role: "status" }, ROW_WARNING) : null,
  );
}

/** A deleted JavaScript change the browser has not verified gone stays visible, with its warning. */
function removedRow(mod) {
  return el("div", { class: "mod off" }, el("div", { class: "mod-text" }, el("strong", {}, mod.title), el("span", { class: "pill" }, "Deleted"), el("p", { class: "mod-warning", role: "status" }, ROW_WARNING)));
}

function renderMods(mods) {
  const container = $("#mods");
  const removed = unverified.deleted().filter((gone) => !mods.some((mod) => mod.id === gone.id)).map(removedRow);
  if (!mods.length) {
    container.replaceChildren(...removed, ...(removed.length ? [] : [el("p", { class: "hint" }, "Nothing yet. Open a website, click the Perso XXL button, and ask for a change.")]));
    return;
  }
  const open = new Set([...container.querySelectorAll("details.site[open]")].map((d) => d.dataset.host));
  container.replaceChildren(
    ...removed,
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
  initProviderSelect();
  initSettingsForm();
  initTransfer();
  $("#rescan").addEventListener("click", () => refreshHelper(true));

  settings = await store.getSettings();
  renderSettings();
  showMods(await store.list());
  store.watch(showMods);
  watchScriptBanner();

  initPermission();
  refreshHelper(true);
  // While not connected, try again on every tick so a freshly installed helper shows up at once.
  setInterval(() => refreshHelper(!connected()), HELPER_POLL_MS);
}

init();

wireJavaScriptSettings();
