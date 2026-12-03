// The background is the only writer of storage: options page and panel send their writes here
// (see createStoreClient in common/storage.js), so they all go through one serialized queue.

import { RPC } from "../common/messages.js";
import { WRITE_METHODS } from "../common/storage.js";

export function listenForStoreWrites(store, onMessage = chrome.runtime.onMessage) {
  onMessage.addListener((message, _sender, sendResponse) => {
    if (message?.type !== RPC.STORE_WRITE) return false;
    if (!WRITE_METHODS.includes(message.method) || !Array.isArray(message.args)) {
      sendResponse({ error: `Unknown store write "${message.method}".` });
      return false;
    }
    store[message.method](...message.args).then(
      // `applied` is the reconcile verdict of a JavaScript change (not part of the data), so the dashboards can tell
      // "saved" from "the browser stopped it".
      (result) => sendResponse({ result, applied: result?.applied }),
      (error) => sendResponse({ error: error?.message ?? String(error) }),
    );
    return true;
  });
}
