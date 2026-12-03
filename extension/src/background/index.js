// Background entry (service worker in Chrome, event page in Firefox).
// Listeners are registered synchronously at top level so a restarted worker handles the event that woke it.

import { AGENT_PORT, RPC } from "../common/messages.js";
import { sanitizeImages } from "../../../shared/images.js";
import { isConfigured } from "../common/providers.js";
import { createQueue, createIntentState } from "../common/script-intent.js";
import { createStore } from "../common/storage.js";
import { createAgentRunner } from "./agent-runner.js";
import { createDispatcher } from "./dispatcher.js";
import { createHistory } from "./history.js";
import { createNativeClient } from "./native-client.js";
import { PANEL_PAGE, createPanelRelay } from "./panel-relay.js";
import { createSiteScripts } from "./site-scripts.js";
import { listenForStoreWrites } from "./store-writes.js";
import { createTabMessenger, isWebUrl } from "./tab-messaging.js";

/** Wakes the worker now and then so a helper installed (or fixed) after the browser started gets connected. */
const RECONNECT_ALARM = "pxxl-reconnect";
const RECONNECT_PERIOD_MINUTES = 0.5;
/** Never keep the settings page waiting on a connection attempt. */
const CONNECT_WAIT_MS = 1500;

const manifest = chrome.runtime.getManifest();
// Browser-registered user scripts follow storage. One queue serializes every change to them and every reconcile;
// the store and the scripts subsystem share it and the intent record (see common/script-intent.js).
const queue = createQueue();
const intent = createIntentState({ area: chrome.storage.local });
let scripts;
const store = createStore({ queue, intent, afterWrite: () => scripts.reconcileHeld() });
scripts = createSiteScripts({ browser: globalThis.browser ?? chrome, store, queue, intent });
const dispatcher = createDispatcher({ browser: chrome, store, scripts });
const messenger = createTabMessenger(chrome);
const panelRelay = createPanelRelay({ tabs: chrome.tabs, panelUrl: chrome.runtime.getURL(PANEL_PAGE) });
const history = createHistory();
const helper = createNativeClient({
  dispatcher,
  extensionVersion: manifest.version,
  browserName: globalThis.browser?.runtime?.getBrowserInfo ? "firefox" : "chrome",
});
const runner = createAgentRunner({ store, history, dispatcher, helper });

listenForStoreWrites(store);

const reconnectBriefly = async () => {
  await helper.ensureConnected();
  await helper.connectedWithin(CONNECT_WAIT_MS);
};

async function togglePanel(tab) {
  try {
    if (!isWebUrl(tab?.url)) throw new Error("not a website");
    await messenger.send(tab.id, { type: RPC.TOGGLE_PANEL });
  } catch {
    // Browser pages cannot host the panel; the settings page is the next best place.
    chrome.runtime.openOptionsPage();
  }
}

chrome.action.onClicked.addListener(togglePanel);

chrome.commands.onCommand.addListener(async (command) => {
  if (command !== "toggle-panel") return;
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (tab) togglePanel(tab);
});

// Registered user scripts live in the browser: check them against storage whenever the background starts.
const reconcileScripts = () => scripts.sync();
// While an earlier update of the browser's user scripts failed, try again whenever the background has a reason to run.
const retryScripts = () => scripts.retry().catch(() => {});

chrome.runtime.onInstalled.addListener(({ reason }) => {
  reconcileScripts();
  if (reason === "install") chrome.runtime.openOptionsPage();
});
chrome.runtime.onStartup.addListener(reconcileScripts);

chrome.alarms.get(RECONNECT_ALARM).then((alarm) => {
  if (!alarm) chrome.alarms.create(RECONNECT_ALARM, { periodInMinutes: RECONNECT_PERIOD_MINUTES });
});
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === RECONNECT_ALARM) {
    helper.ensureConnected();
    retryScripts();
  }
});

chrome.tabs.onRemoved.addListener((tabId) => history.clear(tabId));
chrome.tabs.onActivated.addListener(retryScripts);
chrome.tabs.onUpdated.addListener((_tabId, change) => {
  if (change.status === "complete") retryScripts();
});

const helperStatus = () => ({ helper: helper.status() });

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (panelRelay.handleState(message, sender)) return false;
  if (panelRelay.handle(message, sender, sendResponse)) return true;
  switch (message?.type) {
    case RPC.PANEL_OPENED:
      helper.ensureConnected();
      store.getSettings().then((settings) =>
        sendResponse({
          configured: isConfigured(settings) && Boolean(settings.provider),
          provider: settings.provider,
          tab: panelRelay.tabOf(sender),
          ...helperStatus(),
        }),
      );
      return true;
    case RPC.PAGE_LOADED:
      if (sender.id === chrome.runtime.id && sender.tab) retryScripts();
      return false;
    case RPC.SCRIPT_SETTINGS:
    case RPC.SCRIPT_APPROVAL:
      Promise.resolve().then(() =>
        message.type === RPC.SCRIPT_SETTINGS ? scripts.settingsMessage(message, sender) : scripts.approvalMessage(message, sender),
      ).then((result) => sendResponse({ result }), (error) => sendResponse({ error: error.message }));
      return true;
    case RPC.HELPER_RECONNECT:
      reconnectBriefly().then(() => sendResponse(helperStatus()));
      return true;
    case RPC.HELPER_STATUS:
      sendResponse(helperStatus());
      return false;
    case RPC.CLEAR_CHAT:
      if (sender.tab) history.clear(sender.tab.id);
      return false;
    case RPC.OPEN_OPTIONS:
      chrome.runtime.openOptionsPage();
      return false;
    default:
      return false;
  }
});

// One port per chat message, opened by the panel page (an extension iframe in the tab: `port.sender.tab` is that tab
// in Chrome and Firefox, which is how the agent knows which tab the chat belongs to). The panel posts
// {type:"run", text, images?: [{mimeType, data}]} or {type:"cancel"}; events stream back. The iframe is not trusted:
// the images are validated here again.
chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== AGENT_PORT || !port.sender?.tab) return;
  const tab = port.sender.tab;
  const abort = new AbortController();
  const emit = (event) => {
    try {
      port.postMessage(event);
    } catch {
      abort.abort();
    }
  };
  port.onDisconnect.addListener(() => abort.abort());
  port.onMessage.addListener((message) => {
    if (message?.type === "cancel") abort.abort();
    else if (message?.type === "run" && typeof message.text === "string") {
      const { images, error } = sanitizeImages(message.images);
      if (error) emit({ kind: "error", message: error });
      else runner.run({ tab, text: message.text, images, signal: abort.signal, emit });
    }
  });
});

reconcileScripts();
helper.connect();
