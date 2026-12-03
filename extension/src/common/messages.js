// Runtime message and port names shared by background, content script, panel and options.

export const RPC = Object.freeze({
  /** background → content: run one content tool. `{type, name, args}` → MCP result. */
  CONTENT_TOOL: "pxxl:content-tool",
  /** background → content: show or hide the panel. */
  TOGGLE_PANEL: "pxxl:toggle-panel",
  /**
   * panel (the extension iframe) → background: the panel loaded or was shown. Rescans bridges and answers
   * `{configured, provider, tab: {id, url} | null, bridges, unpaired}`; `tab` is the tab the iframe sits in.
   */
  PANEL_OPENED: "pxxl:panel-opened",
  /**
   * panel → background → content script of the same tab (the background checks the sender is the panel page
   * and forwards `{type, id?}` with `tabs.sendMessage`). Ask for the page state, hide the panel, and drive the
   * element picker and the picked elements.
   */
  PANEL_READY: "pxxl:panel-ready",
  PANEL_CLOSE: "pxxl:panel-close",
  PICKER_START: "pxxl:picker-start",
  /** Stop picking and keep what was picked / stop picking and drop what this round picked. */
  PICKER_DONE: "pxxl:picker-done",
  PICKER_CANCEL: "pxxl:picker-cancel",
  PICKER_REMOVE: "pxxl:picker-remove",
  /** `{id}`: emphasize that picked element on the page (no id: stop emphasizing) / scroll it into view. */
  PICKER_HIGHLIGHT: "pxxl:picker-highlight",
  PICKER_REVEAL: "pxxl:picker-reveal",
  /** Forget picked elements: `{ids}` the ones one finished message used, or all without `ids`. */
  PICKER_CLEAR: "pxxl:picker-clear",
  /**
   * content → panel: `{type, open, url, picking, chips: [{id, label}]}`, sent with `runtime.sendMessage` whenever the
   * panel is shown or hidden, the page URL changes, picking starts or ends, or the picked elements change. The background re-sends it
   * to the tab with `tabId` added (Firefox does not deliver a content script's message to an extension frame); the
   * panel only trusts what comes from the background (no `sender.tab`) for its own tab.
   */
  PAGE_STATE: "pxxl:page-state",
  /** options/panel → background: `{bridges: [{port, role, bridgeVersion, agents}], unpaired: boolean}`. */
  BRIDGE_STATUS: "pxxl:bridge-status",
  /** options → background: look for bridges now, then answer like BRIDGE_STATUS. */
  BRIDGE_RESCAN: "pxxl:bridge-rescan",
  /** panel → background: forget this tab's chat memory. */
  CLEAR_CHAT: "pxxl:clear-chat",
  /** options → background: the pairing code to paste into a terminal (`{code, keyId}`), created on first use. */
  PAIRING_GET: "pxxl:pairing-get",
  /** options → background: replace the pairing secret and drop every bridge connection. Answers like PAIRING_GET. */
  PAIRING_RESET: "pxxl:pairing-reset",
  /** panel → background: open the settings page. */
  OPEN_OPTIONS: "pxxl:open-options",
  /** options/panel → background: run one store write. `{type, method, args}` → `{result}` or `{error}`. */
  STORE_WRITE: "pxxl:store-write",
});

/** Long-lived port from the panel for one agent run. */
export const AGENT_PORT = "pxxl:agent";
