# Perso XXL (instructions for AI agents)

Perso XXL is a Chrome/Firefox extension that lets AI agents change how websites look, with saved, reversible changes. This repo also holds the helper (`bridge/`) that connects agents to the extension over MCP.

## If the user asks you to set up Perso XXL

1. Run `npx -y github:cochon123/Perso-XXL setup`. It needs Node.js 20+, asks nothing, and is safe to re-run (it also updates).
2. Read its output. If it says the extension is not connected yet, ask the user to install the extension from https://github.com/cochon123/Perso-XXL/releases/tag/v1.2.0 (Chrome/Edge/Brave: unzip the chrome zip, open `chrome://extensions`, enable Developer mode, Load unpacked. Firefox/Zen: install the signed `.xpi` if available. Otherwise, unzip the Firefox build and load its manifest from `about:debugging` as a temporary add-on. Then allow the extension on all sites in its settings) and to open their browser. This is the only step a human must do.
   For a Chrome upgrade from v1.0, ask the user to export saved modifications in the old settings and import them into the new extension before removing the old one.
3. Run `npx -y github:cochon123/Perso-XXL doctor` to check. Then tell the user to start a **new** chat: the Perso XXL tools only appear in new sessions.

Do not edit MCP config files by hand; `setup` registers Perso XXL in Claude Code and Codex itself. Snap/Flatpak browsers cannot work: tell the user to install a regular build.

## If the user asks you to change a website

Use the Perso XXL MCP tools (`list_tabs`, `read_page`, `find_elements`, `preview_modification`, `save_modification`, ...). Prefer plain CSS, preview and check before saving. Use `save_javascript` only for a behavior change the user requested and let the browser handle approval.

## Working on this repo

Read `docs/ARCHITECTURE.md` first. `npm test` runs the unit tests, `npm run bundle` builds the extension, `npm run e2e` / `npm run e2e:firefox` run the real-browser suites.
