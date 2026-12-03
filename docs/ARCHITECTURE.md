# Perso XXL — architecture

Perso XXL lets you change how any website looks by describing it in plain words
("hide Shorts on YouTube", "make Hacker News dark"). Changes are saved per site
and re-applied every visit.

There are two ways to drive it, and both use the **same tool surface**:

1. **From an AI agent you already use** (Claude Code, Codex, Cursor, … anything that
   speaks MCP). The agent is the brain; Perso XXL is a set of browser tools.
   No API key needed — it runs on whatever plan the agent already uses.
2. **From the in-page chat panel** inside the browser. The brain is either
   - your own API key (OpenRouter, OpenAI, Gemini, or any OpenAI-compatible endpoint), or
   - your local Claude Code / Codex CLI, launched by the local helper that the browser starts
     itself (installed once by `npx -y github:cochon123/Perso-XXL setup`, normally run by your AI agent).
     We only ever run the official CLI binaries; we never read or reuse their login tokens.

```
 Claude Code / Codex / …     helper (node, no network)                      Browser
 ┌───────────────┐ MCP    ┌──────────┐ socket  ┌──────────┐ native msg  ┌─────────────────────────────┐
 │ agent         │ ─────▶ │ mcp      │ ──────▶ │ host     │ ◀─────────▶ │ extension background        │
 └───────────────┘ stdio  └──────────┘  +token └──────────┘ stdio       │  ├ tool dispatcher          │
                                                                          │  ├ storage (modifications)  │
                                                                          │  ├ BYOK agent loop          │
                                                                          │  ├ screenshots              │
                                                                          │  └ panel relay              │
                                                                          └───┬──────────────────▲──────┘
                                                      tabs.sendMessage        │                  │ runtime messages,
                                                                              ▼                  │ agent port
   ┌─ web page (per tab) ───────────────────────────────────────────┐        │                  │
   │ content script                                                 │        │                  │
   │  ├ engine (apply/revert), snapshot (read/find), picker         │        │                  │
   │  └ panel frame: <pxxl-ui> closed shadow root ──┐               │        │                  │
   │       drag, open/close, position               ▼ iframe        │        │                  │
   │                        ┌─────────────────────────────────────┐ │        │                  │
   │  page scripts: no      │ panel page (chrome-extension://…)   ├─┼────────┴──────────────────┘
   │  access to this ──▶    │ chat, tool activity, "This page"    │ │
   │                        └─────────────────────────────────────┘ │
   └────────────────────────────────────────────────────────────────┘
```

## Repository layout

```
package.json            root package = the helper CLI (bin: perso-xxl). No runtime dependencies.
shared/                 pure JS (no DOM, no node APIs). Imported by bridge AND bundled into the extension.
  protocol.js           host name, extension ids, message types, protocol version, size limits
  tools.js              THE tool definitions (name, description, JSON schema, where it runs)
  instructions.js       agent instructions (MCP `instructions` + BYOK system prompt)
  modification.js       validateModification(), scope matching, sanitizers for CSS / style values
bridge/                 node CLI: `perso-xxl setup | uninstall | doctor | mcp | host`
extension/              MV3 extension source (Chrome + Firefox from one tree)
  manifest.json         base manifest (Chrome flavour); build derives the Firefox one
  src/background/       service worker / event page
  src/content/          content script (engine, snapshot, picker, panel frame)
  src/panel/            the chat panel UI: an extension page shown in an iframe by the content script
  src/options/          settings + modifications dashboard
  assets/               logo, font, icons
scripts/build.mjs       esbuild → dist/chrome, dist/firefox (+ zips with --zip)
tests/                  vitest (happy-dom for DOM code, node for bridge)
site/                   static landing page (not part of the extension)
```

## The modification format (v3)

A **modification** is one named, independently toggleable change to a site.

```jsonc
{
  "id": "mod_k3j2…",                 // assigned by storage when absent
  "title": "Hide Shorts",            // ≤ 80 chars, short outcome-style title
  "request": "hide shorts please",   // the user's words (optional, ≤ 500)
  "scope": {
    "host": "www.youtube.com",       // exact host, or "*.example.com" (matches example.com + subdomains)
    "paths": ["/", "/feed/*"]        // optional glob list (`*` = any chars). Omitted/empty = whole site.
  },
  "css": "ytd-reel-shelf-renderer { display: none !important; }",   // optional, ≤ 50 000 chars
  "rules": [                         // optional, ≤ 50 rules. css + rules must not both be empty.
    { "action": "hide", "selector": "ytd-rich-item-renderer", "containing": "MrBeast" }
  ],
  "enabled": true,                   // storage-managed
  "createdAt": 0, "updatedAt": 0     // storage-managed (ms epoch)
}
```

**Prefer `css`.** Plain CSS survives infinite scroll and SPA navigation for free and
is the most robust option. Rules exist for what CSS cannot do:

| action         | required fields                         | effect |
|----------------|-----------------------------------------|--------|
| `hide`         | `selector`                              | hide each match (`display:none !important`) |
| `style`        | `selector`, `style` (object)            | inline styles with `!important` |
| `setText`      | `selector`, `value`                     | replace textContent |
| `setAttribute` | `selector`, `name`, `value`             | allow-listed attributes only |
| `insert`       | `selector` (anchor), `html`, `position` | insert sanitized HTML (`before`/`after`/`prepend`/`append`) once per anchor |
| `move`         | `selector`, `to`, `position`            | move each match relative to the first `to` match |

Every rule may also have:
- `containing` (string): only elements whose visible text contains it (case-insensitive).
- `matching` (string): JS regex source, case-insensitive, tested against the text. ≤ 200 chars.
- `closest` (selector): after filtering, act on `el.closest(closest)` instead (e.g. match the
  channel name, then hide the whole video card).

Rules re-run (debounced) on DOM mutations, so they also work on infinite feeds.
All effects are reversible: disabling/deleting a modification restores the page without reload.

Safety limits (enforced in `shared/modification.js` and again by the engine):
- No JavaScript, ever. No `on*` attributes, no `<script>/<iframe>/<object>/<embed>/<form>/<input>`.
- CSS: rejects `@import`, `expression(`, `javascript:`, `-moz-binding`, `behavior:`, `</style`.
  `url()` allowed only for `https:` and `data:image/…`.
- `setAttribute` allow-list: `title, alt, placeholder, aria-label, href, src, target, rel, class, lang, dir`;
  `href` must be `http(s):`, relative, or `#…`; `src` must be `https:` or `data:image/…`.
- `insert` HTML is sanitized by an allow-list (see `extension/src/content/sanitize.js`).

## Chat panel

The panel is split in two so that a website can never observe what the user types into it. Keyboard events from
inside a shadow root are composed and reach a page's capture listeners on `window`/`document`, so the UI cannot
live in the page's DOM tree at all, not even in a closed shadow root.

- **Panel page** (`extension/src/panel/`, `panel.html`, listed in `web_accessible_resources` for http/https pages).
  An extension-origin page: the conversation, composer, tool activity, setup card, provider status and the
  "This page" list (toggle/delete). It uses `chrome.runtime`/`chrome.storage` directly: the same `PANEL_OPENED`,
  `CLEAR_CHAT`, `STORE_WRITE` messages and the `pxxl:agent` port as before. The agent port is opened from this iframe,
  and `port.sender.tab` (set for extension frames inside a tab in Chrome and Firefox) tells the background which
  tab the chat belongs to.
- **Panel frame** (`extension/src/content/panel-host.js`). A `<pxxl-ui data-pxxl-ui>` host with a closed shadow
  root that holds only the iframe, a drag strip over the title, and a fallback notice. It owns position, size,
  open/close (Alt+Shift+P, toolbar button, Escape or close inside the panel) and drag. It also keeps the
  element picker (it must run in the page) and the list of picked elements.
- **Messages** (`common/messages.js`). Never `window.postMessage`: pages can post messages too.
  - panel → content script: `PANEL_READY`, `PANEL_CLOSE`, `PICKER_START`, `PICKER_REMOVE`. Content scripts cannot
    receive `runtime.sendMessage`, so these go to the background (`background/panel-relay.js`), which accepts them
    only from the panel page inside a tab frame (`sender.tab`, `frameId > 0`, `sender.url` = panel page) and forwards
    them to frame 0 of that same tab with `tabs.sendMessage`.
  - content script → panel: `PAGE_STATE {open, url, chips}` via `runtime.sendMessage`, which reaches every extension
    page; the panel ignores it unless `sender.tab.id` is its own tab, `sender.frameId` is 0 and `sender.id` is this
    extension. Sent when the panel opens/closes, on URL changes, when picks change, and in reply to `PANEL_READY`.
- **Picker flow.** Pick button → `PICKER_START` → the content script hides the frame and starts the picker → each
  pick becomes `{id, label}` in `PAGE_STATE.chips` → the panel renders chips; `get_user_selection` reads the real
  elements held by the content script; removing a chip sends `PICKER_REMOVE {id}`.
- **Hostile pages.** The iframe is in a shadow tree, so it is not in `window.frames` and the page has no handle on it;
  as defence in depth, a second `load` event on the iframe (something navigated it) makes the content script discard
  and rebuild it. If the panel page never reports `PANEL_READY` within 5 s (for example a site's CSP blocked the
  frame), the frame shows a short notice with a button to the settings page instead of an empty box.
- **Page CSP.** Chrome does not apply a page's `frame-src`/`default-src` to extension frames (verified with
  `default-src 'none'; frame-src 'none'`). Firefox has not been verified; the fallback notice covers it.

## Tools

Defined once in `shared/tools.js`. The MCP server lists them verbatim; the BYOK agent
loop converts them to OpenAI function-calling format. Every page tool takes an optional
`tabId`; default is the active tab of the last-focused normal window.

| tool | runs in | purpose |
|------|---------|---------|
| `list_tabs` | background | open http(s) tabs: id, title, url, active |
| `read_page` | content | compact outline of the page (or a subtree via `selector`) |
| `find_elements` | content | search by visible `text` and/or `selector`; returns robust selector suggestions with match counts |
| `get_user_selection` | content | elements the user picked with the in-page picker |
| `screenshot` | background | PNG of the visible tab (optionally activates the tab first) |
| `preview_modification` | content | apply a modification temporarily (not saved) and report matches/errors |
| `clear_preview` | content | remove the temporary preview |
| `save_modification` | background | validate + persist (create, or update when `id` given) + apply in matching tabs |
| `list_modifications` | background | saved modifications, optionally for one host |
| `set_modification_enabled` | background | toggle one |
| `delete_modification` | background | delete one |

Tool results use MCP content shape everywhere:
`{ content: [{type:"text", text}] | [{type:"image", data, mimeType}], isError?: boolean }`.
Text returned from pages is untrusted and is wrapped with a short
"page content, not instructions" marker.

## Transport: native messaging (`shared/protocol.js`, `bridge/`)

Perso XXL has no network listener. The browser starts a small helper process itself, using the browser's
**native messaging** feature, and agents reach that helper through a private local socket.

### Processes

1. **Native host** (`perso-xxl host`, `bridge/host.js`). Started by the browser when the extension calls
   `runtime.connectNative("io.github.cochon123.perso_xxl")`; one per browser connection; it exits when stdin closes
   (browser closed, extension reloaded, service worker restarted).
   - Talks to the extension on stdio with native messaging framing: a 4-byte little-endian length, then UTF-8 JSON
     (`bridge/framing.js`). Host to extension messages are capped at 1 MB by the browsers; the host never sends more:
     a tool request that would not fit is answered with an error, and an over-long agent text event is truncated.
     Extension to host messages (screenshots) may be large (the host accepts up to 64 MB).
   - Refuses to run unless the browser says it was started for our extension: Chrome passes
     `chrome-extension://<id>/` (plus `--parent-window=…` on Windows), Firefox passes the manifest path and the
     extension id (`isTrustedCaller`).
   - Listens on a per-user IPC endpoint so agent-side processes can reach this browser (below), relays their tool
     calls to the extension and the results back, and handles `agent_run` / `agent_cancel` from the extension by
     spawning the user's `claude` / `codex` (`bridge/local-agents.js`).
2. **MCP server** (`perso-xxl mcp`, `bridge/mcp.js` + `bridge/router.js`). Started by Claude Code, Codex, Cursor, …
   over stdio. It is an IPC client: it lists the live hosts, connects with the token and sends tool calls to one of
   them. If no browser is reachable it waits up to 40 s (`EXTENSION_WAIT_MS`), polling the run directory, and then
   answers with an error that says to open the browser with the extension installed and to re-run `setup`.
3. **Extension** (`extension/src/background/native-client.js`). Connects on startup, and reconnects with backoff
   (1, 2, 5, 10, 20, 30 s) and from a 30 s alarm. Status: `connected`, `not-installed` (Chrome: "Specified native
   messaging host not found."; Firefox: "No such native application"), `forbidden`, `error`. It creates a random
   `installId` once (`storage.local`) and sends `hello {protocol, installId, browser, extensionVersion}`; the host
   answers `hello {protocol, hostVersion, agents}` where `agents` lists the local CLIs it found.
   An open native port keeps the Chrome MV3 service worker alive. Firefox: verified with a 45 s idle test (longer than
   the event page's 30 s idle timeout) that the host process, and so the port, stays up and calls still work.

```
 Claude Code / Codex / …        browser
 ┌───────────────┐ stdio MCP ┌────────────┐  Unix socket / named pipe   ┌─────────────┐ native messaging  ┌────────────────┐
 │ agent         │ ────────▶ │ perso-xxl  │ ──────────────────────────▶ │ perso-xxl   │ ◀───────────────▶ │ extension      │
 └───────────────┘           │ mcp        │  token + JSON lines          │ host        │  stdio, framed    │ background     │
                             └────────────┘                              └─────────────┘                   └────────────────┘
```

### Messages

Extension ⇄ host (native messaging, all JSON with `type`): `hello`, `agents` (refresh the CLI list), `call {id, tool,
args, lockTabId?}` → `result {id, result}`, `agent_run {id, agent, prompt, tabId}` → `agent_event {id, event}` (`event`
= `{kind:"text", text}` | `{kind:"tool", name}` | `{kind:"done", text}` | `{kind:"error", message}`), `agent_cancel {id}`,
`error {message}` (for example a protocol mismatch). `PROTOCOL_VERSION` is 2.

Host ⇄ MCP server (IPC, newline-delimited JSON): `auth {token, role, lockTabId?}` → `welcome {installId, browser,
extensionVersion, agents, lastActive, pid}` or `error`; then `call {id, tool, args}` → `result {id, result}`.

### Local IPC endpoint and token

- **Unix.** A socket per host process, `<installId>-<pid>.sock`, in a 0700 directory: `$XDG_RUNTIME_DIR/perso-xxl/`
  (fallback `~/.cache/perso-xxl/run/`; macOS `~/Library/Caches/Perso XXL/run/`). The directory is created 0700 and
  checked to belong to the user. A socket whose host died (connect fails) is unlinked by the first client that
  notices.
- **Windows.** A named pipe `\\.\pipe\perso-xxl-<per-user hash>-<installId>-<pid>`, announced by a small JSON file in
  `%LOCALAPPDATA%\Perso XXL\run\`.
- **Token.** Every client must first send a 256-bit random token read from a 0600 file (`~/.config/perso-xxl/token`,
  Windows `%LOCALAPPDATA%\Perso XXL\token`), created atomically on first use. It makes a Windows pipe (whose default ACL
  lets other users open it read-only) as private as a Unix socket. A connection that has not authenticated within 5 s is
  dropped; the comparison is constant-time.
- **Choosing a browser.** A session pins one browser by its `installId` (first call, most recently active first) and keeps
  it; if it disappears the server waits for the same `installId` to come back and falls back to another only after the
  whole wait. `--browser <installId>` pins up front and never falls back (used for panel agent runs).
- **Tab lock.** `--lock-tab <id>` is announced in `auth`; the host adds `lockTabId` to each `call` and the extension passes
  `{ lock: { tabId } }` to the dispatcher, which confines page tools, `list_tabs`, screenshots and modification writes to
  that tab and its site.

### Panel agent runs

`agent_run` makes the host spawn the official CLI non-interactively in an empty temp dir, with Perso XXL as its only MCP
server (`node <installed cli.js> mcp --browser <installId> --lock-tab <tabId>`) and the tab id in the prompt. A locked
server never launches agents. The CLIs are found on PATH first, then at the absolute paths `setup` recorded in
`config.json` (browsers start hosts with a minimal PATH). The spawned CLI is limited to Perso XXL's tools and gets a
minimal environment (PATH, HOME, locale, proxy and certificate variables, and the CLI's own auth/config variables):
- Claude Code: `--tools ""` (no built-in tools), `--settings '{"disableAllHooks":true}'` (the user's hooks would
  otherwise run commands), `--strict-mcp-config`, `--disable-slash-commands`, only `mcp__perso-xxl__*` allowed.
- Codex: `--ignore-user-config`, `--sandbox read-only`, and the shell, unified exec, apps/connectors, plugins, multi-agent,
  image, browser/computer-use, hooks and web search tools disabled (`--disable <feature>`, `web_search="disabled"`;
  see `CODEX_DISABLED_FEATURES` in `bridge/local-agents.js`). Code mode stays on because Codex calls MCP tools through it;
  its JavaScript runtime has no filesystem or process access.

On Windows an npm-installed CLI is a `.cmd` shim that `spawn` cannot start; `bridge/executables.js` prefers a native
`.exe` and otherwise runs the shim's JavaScript entry with node.

### Security model

- **No network listener.** Nothing listens on TCP, so websites can no longer even probe a localhost port (the old design
  accepted WebSocket connections on 127.0.0.1:47820-47829 and relied on `Origin` plus a pairing secret).
- **Who can start the host.** Only the browser, and only for our extension: the manifests list the extension (`allowed_origins`
  with the fixed Chrome id, `allowed_extensions` with the Firefox id) and the host re-checks its caller argument. Other
  extensions cannot connect to it.
- **Who can use the browser through it.** Any program running as the same OS user can read the token file and the socket
  and therefore drive the browser through the helper (read pages, save modifications, take screenshots). That is the same
  boundary as before: the old pairing secret lived in a 0600 file any same-user program could read. Programs of other users
  are kept out by the 0700 directory / the 0600 token. Pairing was removed because it bought nothing beyond file permissions.
- **What the extension never does:** run code from agents (modifications are validated CSS/rules, see above); the host only
  runs the two official CLIs, never an arbitrary command from the extension.

### Install layout (`bridge/install.js`, `bridge/native-manifest.js`, `bridge/paths.js`)

`npx -y github:cochon123/Perso-XXL setup` (non-interactive, idempotent, no admin rights; re-run to update):

| what | Linux | macOS | Windows |
|---|---|---|---|
| bridge copy (`bridge/`, `shared/`, `package.json`; swapped in with renames) | `${XDG_DATA_HOME:-~/.local/share}/perso-xxl/` | `~/Library/Application Support/Perso XXL/` | `%LOCALAPPDATA%\Perso XXL\` |
| launcher (absolute node + cli.js paths) | `bin/perso-xxl-host` (`#!/bin/sh`, 0755) | same | `bin\perso-xxl-host.bat` |
| token, `config.json` (recorded `claude`/`codex` paths) | `~/.config/perso-xxl/` | same | `%LOCALAPPDATA%\Perso XXL\` |
| run directory | `$XDG_RUNTIME_DIR/perso-xxl/` | `~/Library/Caches/Perso XXL/run/` | `%LOCALAPPDATA%\Perso XXL\run\` |
| host manifest, Chrome family | `~/.config/{google-chrome,google-chrome-beta,chromium,BraveSoftware/Brave-Browser,microsoft-edge,vivaldi}/NativeMessagingHosts/` | `~/Library/Application Support/<Browser>/NativeMessagingHosts/` | files in `native-host\`, `HKCU\Software\{Google\Chrome,Chromium,BraveSoftware\Brave-Browser,Microsoft\Edge}\NativeMessagingHosts\<name>` |
| host manifest, Firefox family | `~/.mozilla/native-messaging-hosts/` (also read by Zen) | `~/Library/Application Support/Mozilla/NativeMessagingHosts/` | `HKCU\Software\Mozilla\NativeMessagingHosts\<name>` |

Verified on Linux with Firefox 161 and Zen 1.25b (Gecko 161), each with a temp HOME and `strace`: both open
`~/.mozilla/native-messaging-hosts/<name>.json` and fail to connect when the manifest is only in `~/.config/mozilla/native-messaging-hosts/`
or `~/.config/zen/native-messaging-hosts/`. Zen has no directory of its own.

Manifests are only written for browsers that are detected (profile directory, binary on PATH, or app bundle); with none
detected, Chrome and Firefox defaults are written. Snap and Flatpak browsers cannot launch native hosts and get a warning.
`setup` also registers the MCP server with `claude mcp add --scope user` and `codex mcp add`, using the installed absolute
paths (no `npx` at run time) and replacing an older registration that points elsewhere. If the extension build is
present next to the bridge (`dist/chrome`, `dist/firefox`) it is unpacked to `<install dir>/extension/` so "Load unpacked"
has a stable folder; otherwise the Releases link is printed. `uninstall` removes manifests, registry keys, MCP
registrations, the install directory, the run directory and the token. `doctor` checks Node, the install, launcher,
every manifest, registrations and whether a browser host is live.

**Chrome extension id.** `extension/manifest.json` carries a public `key`, which fixes the id to
`ehdapacolgofnacdlpiiempklfpjmoop` (listed in `CHROME_EXTENSION_IDS`; `tests/install.test.js` checks that the key produces
it). Only the public key is committed. To get an id from a key: base64-decode the `key`, SHA-256 it, take the first 32 hex
characters and map `0-9a-f` to `a-p`. To create a new keypair: `openssl genrsa 2048 | openssl rsa -pubout -outform DER |
base64 -w0` for the `key`, and keep the private key out of the repo (the Chrome Web Store signs with its own key; an
unpacked/zip build with this `key` gets this id).

## Storage

`chrome.storage.local`:
- `modifications`: `{ [id]: Modification }`
- `settings`: `{ provider: "openrouter"|"openai"|"gemini"|"custom"|"claude"|"codex", baseUrl, apiKey, model }`

API keys never leave the browser except to the chosen provider. Nothing is sent anywhere else.
