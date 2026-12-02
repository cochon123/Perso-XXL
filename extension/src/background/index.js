// Background entry (service worker in Chrome, event page in Firefox).
// Listeners are registered synchronously at top level so a restarted worker handles the event that woke it.

import { AGENT_PORT, RPC } from "../common/messages.js";
import { sanitizeImages } from "../../../shared/images.js";
import { formatPairCode } from "../../../shared/pairing.js";
import { createPairingStore } from "../common/pairing.js";
import { isConfigured } from "../common/providers.js";
import { createStore } from "../common/storage.js";
import { createAgentRunner } from "./agent-runner.js";
import { createBridgeClient } from "./bridge-client.js";
import { createDispatcher } from "./dispatcher.js";
import { createHistory } from "./history.js";
import { PANEL_PAGE, createPanelRelay } from "./panel-relay.js";
import { listenForStoreWrites } from "./store-writes.js";
import { createTabMessenger, isWebUrl } from "./tab-messaging.js";

const RESCAN_ALARM = "pxxl-rescan";
const RESCAN_PERIOD_MINUTES = 0.5;
/** Never keep a panel waiting on a slow bridge scan. */
const SCAN_WAIT_MS = 1500;

const manifest = chrome.runtime.getManifest();
const store = createStore();
const dispatcher = createDispatcher({ browser: chrome, store });
const messenger = createTabMessenger(chrome);
const panelRelay = createPanelRelay({ tabs: chrome.tabs, panelUrl: chrome.runtime.getURL(PANEL_PAGE) });
const history = createHistory();
const pairing = createPairingStore();
const bridges = createBridgeClient({
  dispatcher,
  pairing,
  extensionVersion: manifest.version,
  browserName: globalThis.browser?.runtime?.getBrowserInfo ? "firefox" : "chrome",
});
const runner = createAgentRunner({ store, history, dispatcher, bridges });

listenForStoreWrites(store);

const scanBriefly = () => Promise.race([bridges.scan(), new Promise((resolve) => setTimeout(resolve, SCAN_WAIT_MS))]);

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

chrome.runtime.onInstalled.addListener(({ reason }) => {
  if (reason === "install") chrome.runtime.openOptionsPage();
});

chrome.alarms.get(RESCAN_ALARM).then((alarm) => {
  if (!alarm) chrome.alarms.create(RESCAN_ALARM, { periodInMinutes: RESCAN_PERIOD_MINUTES });
});
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === RESCAN_ALARM) bridges.scan();
});

chrome.tabs.onRemoved.addListener((tabId) => history.clear(tabId));

// A newly started agent's bridge is otherwise found only on the 30 s alarm; also look whenever
// the user moves around the browser (throttled: a scan opens one socket per port).
const ACTIVITY_SCAN_MIN_GAP_MS = 5000;
let lastActivityScan = 0;
function scanOnActivity() {
  if (Date.now() - lastActivityScan < ACTIVITY_SCAN_MIN_GAP_MS) return;
  lastActivityScan = Date.now();
  bridges.scan();
}
chrome.tabs.onActivated.addListener(scanOnActivity);
chrome.tabs.onUpdated.addListener((_tabId, change) => {
  if (change.status === "complete") scanOnActivity();
});
chrome.windows.onFocusChanged.addListener(scanOnActivity);

const bridgeStatus = () => ({ bridges: bridges.status(), unpaired: bridges.isUnpaired() });
const pairingInfo = ({ secret, keyId }) => ({ code: formatPairCode(secret), keyId });

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (panelRelay.handleState(message, sender)) return false;
  if (panelRelay.handle(message, sender)) {
    sendResponse({ ok: true });
    return false;
  }
  switch (message?.type) {
    case RPC.PANEL_OPENED:
      bridges.scan();
      store.getSettings().then((settings) =>
        sendResponse({
          configured: isConfigured(settings) && Boolean(settings.provider),
          provider: settings.provider,
          tab: panelRelay.tabOf(sender),
          ...bridgeStatus(),
        }),
      );
      return true;
    case RPC.BRIDGE_RESCAN:
      scanBriefly().then(() => sendResponse(bridgeStatus()));
      return true;
    case RPC.BRIDGE_STATUS:
      sendResponse(bridgeStatus());
      return false;
    // The secret is for the settings page only, never for content scripts (whose sender.url is a website).
    case RPC.PAIRING_GET:
      if (!sender.url?.startsWith(chrome.runtime.getURL(""))) return false;
      pairing.get().then((current) => sendResponse(pairingInfo(current)));
      return true;
    case RPC.PAIRING_RESET:
      if (!sender.url?.startsWith(chrome.runtime.getURL(""))) return false;
      pairing.rotate().then(async (current) => {
        await bridges.reconnectAll();
        sendResponse(pairingInfo(current));
      });
      return true;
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

bridges.scan();
