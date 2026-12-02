// Copy-paste commands shown to users (panel, options page, error messages).

const PACKAGE = "github:cochon123/Perso-XXL";

export const SERVE_COMMAND = `npx -y ${PACKAGE} serve`;
export const SETUP_COMMAND = `npx -y ${PACKAGE} setup`;
/** Followed by the pairing code, which only the extension knows. */
export const PAIRING_SETUP_PREFIX = `${SETUP_COMMAND} --pair `;
export const PAIR_COMMAND_PREFIX = `npx -y ${PACKAGE} pair `;
/** Where the extension tells people to look when a bridge is not paired. */
export const PAIRING_WHERE = 'Open the Perso XXL settings, go to "Use from your AI agent" and copy the command there.';
export const CLAUDE_MCP_COMMAND = `claude mcp add perso-xxl -- npx -y ${PACKAGE} mcp`;
export const CODEX_MCP_COMMAND = `codex mcp add perso-xxl -- npx -y ${PACKAGE} mcp`;
export const MCP_JSON = JSON.stringify(
  { mcpServers: { "perso-xxl": { command: "npx", args: ["-y", PACKAGE, "mcp"] } } },
  null,
  2,
);
