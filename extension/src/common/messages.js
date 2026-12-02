// Runtime message and port names shared by background, content script, panel and options.

export const RPC = Object.freeze({
  /** background → content: run one content tool. `{type, name, args}` → MCP result. */
  CONTENT_TOOL: "pxxl:content-tool",
  /** background → content: show or hide the panel. */
  TOGGLE_PANEL: "pxxl:toggle-panel",
  /**
   * panel (the extension iframe) → background: the panel loaded or was shown. Reconnects to the helper if needed
   * and answers `{configured, provider, tab: {id, url} | null, helper}`; `tab` is the tab the iframe sits in.
   */
  PANEL_OPENED: "pxxl:panel-opened",
  /**
   * panel → background → content script of the same tab (the background checks the sender is the panel page
   * and forwards `{type, id?}` with `tabs.sendMessage`). Ask for the page state, hide the panel, start the
   * element picker, or drop one picked element.
   */
  PANEL_READY: "pxxl:panel-ready",
  PANEL_CLOSE: "pxxl:panel-close",
  PICKER_START: "pxxl:picker-start",
  PICKER_REMOVE: "pxxl:picker-remove",
  /**
   * content → panel: `{type, open, url, chips: [{id, label}]}`, sent with `runtime.sendMessage` whenever the panel
   * is shown or hidden, the page URL changes or the picked elements change. The panel only trusts it when
   * `sender.tab.id` is its own tab.
   */
  PAGE_STATE: "pxxl:page-state",
  /** options/panel → background: the helper status, `{state, detail, hostVersion, agents}`. */
  HELPER_STATUS: "pxxl:helper-status",
  /** options → background: try to connect to the helper now, then answer like HELPER_STATUS. */
  HELPER_RECONNECT: "pxxl:helper-reconnect",
  /** panel → background: forget this tab's chat memory. */
  CLEAR_CHAT: "pxxl:clear-chat",
  /** panel → background: open the settings page. */
  OPEN_OPTIONS: "pxxl:open-options",
  /** options/panel → background: run one store write. `{type, method, args}` → `{result}` or `{error}`. */
  STORE_WRITE: "pxxl:store-write",
});

/** Long-lived port from the panel for one agent run. */
export const AGENT_PORT = "pxxl:agent";
