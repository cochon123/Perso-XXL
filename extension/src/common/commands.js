// Copy-paste commands shown to users (panel, options page, error messages).

const PACKAGE = "github:cochon123/Perso-XXL";

export const SERVE_COMMAND = `npx -y ${PACKAGE} serve`;
export const SETUP_COMMAND = `npx -y ${PACKAGE} setup`;
export const CLAUDE_MCP_COMMAND = `claude mcp add perso-xxl -- npx -y ${PACKAGE} mcp`;
export const CODEX_MCP_COMMAND = `codex mcp add perso-xxl -- npx -y ${PACKAGE} mcp`;
export const MCP_JSON = JSON.stringify(
  { mcpServers: { "perso-xxl": { command: "npx", args: ["-y", PACKAGE, "mcp"] } } },
  null,
  2,
);
