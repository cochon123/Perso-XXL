// Runtime message and port names shared by background, content script, panel and options.

export const RPC = Object.freeze({
  /** background → content: run one content tool. `{type, name, args}` → MCP result. */
  CONTENT_TOOL: "pxxl:content-tool",
  /** background → content: show or hide the panel. */
  TOGGLE_PANEL: "pxxl:toggle-panel",
  /** panel → background: panel opened. Rescans bridges, answers `{configured, provider}`. */
  PANEL_OPENED: "pxxl:panel-opened",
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
