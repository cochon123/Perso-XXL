// The chat panel is an extension page inside an iframe in the web page; the element picker and the panel's
// frame live in the content script of that tab. Content scripts cannot be reached with runtime.sendMessage, so
// the panel's requests for them go through here. Only the panel page of a tab is relayed, and only to that tab.

import { RPC } from "../common/messages.js";

/** Most picked elements a request may name. */
const MAX_IDS = 100;

export const PANEL_PAGE = "panel/panel.html";

/** Messages from the panel to its tab's content script. */
const FORWARDED = new Set([
  RPC.PANEL_READY,
  RPC.PANEL_CLOSE,
  RPC.PICKER_START,
  RPC.PICKER_DONE,
  RPC.PICKER_CANCEL,
  RPC.PICKER_REMOVE,
  RPC.PICKER_HIGHLIGHT,
  RPC.PICKER_REVEAL,
  RPC.PICKER_CLEAR,
]);

/** True when `sender` is our panel page running in a (sub)frame of a tab. */
export const isPanelSender = (sender, panelUrl) =>
  Boolean(sender?.tab) && sender.frameId > 0 && typeof sender.url === "string" && sender.url.startsWith(panelUrl);

export function createPanelRelay({ tabs, panelUrl }) {
  return {
    /**
     * Forward a panel request to the content script of the sender's tab. Returns whether it was one.
     * `respond({ok})` is called once the content script has handled it (so the panel can wait for a change to
     * the picked elements to have happened), or with `ok: false` when it could not be delivered.
     */
    handle(message, sender, respond = () => {}) {
      if (!FORWARDED.has(message?.type) || !isPanelSender(sender, panelUrl)) return false;
      const forwarded = { type: message.type };
      if (Number.isInteger(message.id)) forwarded.id = message.id;
      if (Array.isArray(message.ids) && message.ids.length <= MAX_IDS && message.ids.every(Number.isInteger)) forwarded.ids = message.ids;
      tabs.sendMessage(sender.tab.id, forwarded, { frameId: 0 }).then(
        () => respond({ ok: true }),
        () => respond({ ok: false }),
      );
      return true;
    },
    /**
     * The page state from a tab's content script, on to the panel frames of that tab. Firefox does not deliver a
     * content script's runtime.sendMessage to an extension frame embedded in a web page, tabs.sendMessage does reach
     * it; so the background re-sends what only the top frame's content script (not a page, not the panel) may say.
     */
    handleState(message, sender) {
      if (message?.type !== RPC.PAGE_STATE || !sender?.tab || sender.frameId !== 0 || sender.url?.startsWith(panelUrl)) return false;
      const { open, url, picking, chips } = message;
      tabs.sendMessage(sender.tab.id, { type: RPC.PAGE_STATE, tabId: sender.tab.id, open, url, picking, chips }).catch(() => {});
      return true;
    },
    /** The tab the panel is in, as the panel needs it, or null. */
    tabOf: (sender) => (isPanelSender(sender, panelUrl) ? { id: sender.tab.id, url: sender.tab.url ?? "" } : null),
  };
}
