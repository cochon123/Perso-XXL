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
   - your local Claude Code / Codex CLI, launched by the local bridge
     (`npx github:cochon123/Perso-XXL serve`). We only ever run the official
     CLI binaries; we never read or reuse their login tokens.

```
 Claude Code / Codex / …                         Browser
 ┌──────────────────────┐   stdio MCP   ┌──────────────┐  WebSocket  ┌─────────────────────────────┐
 │ agent                │ ────────────▶ │ bridge       │ ◀─────────▶ │ extension background        │
 └──────────────────────┘               │ (node, local)│ 127.0.0.1   │  ├ tool dispatcher          │
                                        └──────────────┘ :47820-829  │  ├ storage (modifications)  │
                                                                     │  ├ BYOK agent loop          │
                                                                     │  ├ screenshots              │
                                                                     │  └ panel relay              │
                                                                     └───┬──────────────────▲──────┘
                                                      tabs.sendMessage   │                  │ runtime messages,
                                                                         ▼                  │ agent port
   ┌─ web page (per tab) ───────────────────────────────────────────┐     │                  │
   │ content script                                                 │     │                  │
   │  ├ engine (apply/revert), snapshot (read/find), picker         │     │                  │
   │  └ panel frame: <pxxl-ui> closed shadow root ──┐               │     │                  │
   │       drag, open/close, position               ▼ iframe        │     │                  │
   │                        ┌─────────────────────────────────────┐ │     │                  │
   │  page scripts: no      │ panel page (chrome-extension://…)   ├─┼─────┴──────────────────┘
   │  access to this ──▶    │ chat, tool activity, "This page"    │ │
   │                        └─────────────────────────────────────┘ │
   └────────────────────────────────────────────────────────────────┘
```

## Repository layout

```
package.json            root package = the bridge CLI (bin: perso-xxl). Only runtime dep: ws.
shared/                 pure JS (no DOM, no node APIs). Imported by bridge AND bundled into the extension.
  protocol.js           ports, message types, protocol version
  tools.js              THE tool definitions (name, description, JSON schema, where it runs)
  instructions.js       agent instructions (MCP `instructions` + BYOK system prompt)
  modification.js       validateModification(), scope matching, sanitizers for CSS / style values
bridge/                 node CLI: `perso-xxl mcp | serve | doctor | setup | pair`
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
  - panel → content script: `PANEL_READY`, `PANEL_CLOSE`, `PICKER_START`, `PICKER_DONE`, `PICKER_CANCEL`, `PICKER_REMOVE {id}`,
    `PICKER_HIGHLIGHT {id?}`, `PICKER_REVEAL {id}`, `PICKER_CLEAR {ids?}`. Content scripts cannot
    receive `runtime.sendMessage`, so these go to the background (`background/panel-relay.js`), which accepts them
    only from the panel page inside a tab frame (`sender.tab`, `frameId > 0`, `sender.url` = panel page) and forwards
    them to frame 0 of that same tab with `tabs.sendMessage`, and answers the panel (`{ok}`) only once the
    content script has handled the request, so the panel can wait for a change of the selection to have happened.
  - content script → panel: `PAGE_STATE {open, url, picking, chips}`. The content script sends it with `runtime.sendMessage`;
    Firefox does not deliver that to an extension frame embedded in a web page, so the background (`panel-relay.js`
    `handleState`) accepts it only from the top frame's content script (not from the panel, not from a page frame),
    keeps just the known fields and re-sends it with `tabs.sendMessage(tabId, {…, tabId})`, which reaches the panel in
    both browsers. The panel ignores anything with a `sender.tab`, from another extension, or whose `tabId` is not its own.
    Sent when the panel opens/closes, on URL changes, when picking starts/ends or the picks change, and in reply to `PANEL_READY`.
- **Picker flow.** Pick button → `PICKER_START` → the content script shrinks the frame to a 72px strip (the panel then shows
  the pressed pick button and the hint "Click an element on the page · Shift+click for several · Esc to cancel", with
  Done/Cancel) and starts the picker. A plain click picks and ends; Shift+click picks (again on a picked element: unpicks)
  and keeps going; Enter/Done keeps the round's picks and ends; Esc/Cancel ends and takes back that round's picks.
  The picker only reacts to events with `isTrusted` true: a page script cannot fabricate picks, Shift+clicks, Enter
  or Escape. Each pick becomes `{id, label}` in `PAGE_STATE.chips`; the panel renders numbered chips ("Attached to your next
  message"). `get_user_selection` reads the real elements held by the content script. Pointing at a chip sends
  `PICKER_HIGHLIGHT`, clicking it `PICKER_REVEAL` (scroll into view), × sends `PICKER_REMOVE {id}`.
  A run is bound to the selection it was sent with: Send first waits for pending attachments and for the page to have
  acknowledged earlier chip removals, then records the chip ids. When the run ends with an answer the panel sends
  `PICKER_CLEAR {ids}` for exactly those ids (not earlier: the agent may call `get_user_selection` during the run) and
  keeps Send locked until that is acknowledged, so a follow-up cannot reuse them. An error or Stop keeps the picks.
- **Page overlay** (`content/overlay.js`, `marks.js`, `picker.js`). Everything Perso XXL draws on the page (hover box and
  label, the outline and numbered badge of each picked element) lives in one `<pxxl-overlay data-pxxl-ui>` host with a
  closed shadow root, so page selectors, `read_page`, `find_elements` and modification rules cannot see or match it; the
  host's inline `!important` styles keep page or modification CSS from hiding it. Styles are an adopted constructable
  stylesheet (never a `<style>`) and positions are set through `el.style`, which strict CSPs allow. Marks follow
  scroll/resize (and a 400 ms layout watch) and are dropped when their element leaves the DOM.
- **Images in the composer** (`panel/images.js`, `shared/images.js`). Pasted (clipboard) or dropped image files are
  accepted as png/jpeg/webp/gif only, decoded and, when larger than 1568px on the long side or 3 MB, re-encoded through a
  canvas (a GIF that already fits stays untouched, otherwise it becomes a PNG), at most 4 per message, 8 MB in total.
  Before decoding, the header (PNG IHDR, GIF screen, WebP VP8/VP8L/VP8X, JPEG SOF; `imageDimensionsOf` in
  `shared/images.js`, no other container validation) gives the pixel count, and images over 40 megapixels are refused
  there, in the background and in the bridge. Batches of pasted/dropped files are processed one at a time. Others are refused with an inline message.
  Send waits for batches still being processed; the draft (text, images, picked elements) is cleared only when the
  background answers `{kind:"accepted"}`, which the runner emits once configuration, consent, a capable bridge and the
  image check have passed. Any refusal before that leaves the draft untouched.
  The panel posts `{type:"run", text, images:[{mimeType, data(base64)}]}` on the agent port; the background validates
  again (`sanitizeImages`: mime allowlist, base64, magic bytes must match the type, 3 MB each / 8 MB total).
  BYOK: images become `image_url` data-URL parts of the user message, labelled as the user's own (screenshots are labelled
  untrusted page content); history keeps only a note like `[2 images]`; a 4xx whose body mentions images shows "This
  model can't read images…". Local: see `agent_run` below.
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

## Bridge ⇄ extension protocol (`shared/protocol.js`)

- Each bridge process listens on the first free port in `127.0.0.1:47820–47829`.
- The bridge only accepts WebSocket upgrades whose `Origin` starts with
  `chrome-extension://` or `moz-extension://` (web pages cannot fake Origin, so a
  website cannot drive your browser through the bridge). That keeps websites out; it does not tell
  one extension, or one local process, from another, so the two sides also authenticate each other
  (see "Pairing" below).
- The extension background keeps a connection to every live bridge port. It scans the
  range on startup, on a `chrome.alarms` tick (every 30 s), when the panel opens, and when a
  connected bridge sends `rescan`. A bridge that has no extension yet waits up to 40 s
  for one before failing a call with a helpful message.
- JSON messages (all have `type`):
  - ext → bridge `hello {protocol, extensionVersion, browser, keyId, nonce}`; bridge → ext
    `hello {protocol, role, bridgeVersion, agents, proof, nonce, lockTabId?}`, then ext → bridge `auth {proof}`
    (the handshake is described under "Pairing"). `role` = `"mcp"` | `"serve"`, `agents` = which local CLIs
    were found, e.g. `["claude","codex"]`. A bridge that does not know `keyId` answers `{type:"unpaired"}` and closes.
  - bridge → ext `call {id, tool, args}`; ext → bridge `result {id, result}`.
  - `ping` / `pong` every 20 s (also keeps the Chrome service worker alive).
  - bridge → ext `rescan` (a new bridge port just came up).
  - (only after the handshake) ext → bridge `agent_run {id, agent:"claude"|"codex", prompt, tabId, images?}` where `images` is
    an optional array (≤ 4) of `{mimeType, data (base64)}`, validated again by the bridge. The bridge's hello carries
    `features` (currently `["images"]`; absent on helpers that predate it). The extension sends `images` only to a bridge
    that lists `"images"`, and otherwise tells the user to update the helper rather than let it drop them silently.
    (The transport is being replaced by native messaging on another branch, which carries the flag forward.) bridge → ext
    `agent_event {id, event}` where `event` is `{kind:"text", text}` | `{kind:"tool", name}` |
    `{kind:"done", text}` | `{kind:"error", message}`; ext → bridge `agent_cancel {id}`.

For images, Claude Code gets `--input-format stream-json` and one user message on stdin with `image` content blocks
(`-p` has no flag to attach a file); Codex gets each image written into the run's temp dir (removed afterwards) and
`--image <file>` per image. Runs without images are unchanged.

`agent_run` makes the bridge spawn the official CLI non-interactively in an empty temp dir, with
Perso XXL as its only MCP server (a child `perso-xxl mcp --pin-key <keyId> --lock-tab <tabId>` process), and the
tab id in the prompt. The child binds the next port; the parent sends `rescan` so the extension connects right away.
The child only serves the browser the run came from (`--pin-key`), announces `lockTabId` in its hello, and the
extension then passes `{ lock: { tabId } }` to the dispatcher for every call on that connection, which confines
page tools, `list_tabs`, screenshots and modification writes to that tab and its site. A locked bridge is never
offered `agent_run`.

The spawned CLI is limited to Perso XXL's tools and gets a minimal environment (PATH, HOME, locale, proxy and
certificate variables, and the CLI's own auth/config variables):
- Claude Code: `--tools ""` (no built-in tools), `--settings '{"disableAllHooks":true}'` (the user's hooks would
  otherwise run commands), `--strict-mcp-config`, `--disable-slash-commands`, only `mcp__perso-xxl__*` allowed.
- Codex: `--ignore-user-config`, `--sandbox read-only`, and the shell, unified exec, apps/connectors, plugins, multi-agent,
  image, browser/computer-use, hooks and web search tools disabled (`--disable <feature>`, `web_search="disabled"`;
  see `CODEX_DISABLED_FEATURES` in `bridge/local-agents.js`). Code mode stays on because Codex calls MCP tools through it;
  its JavaScript runtime has no filesystem or process access.

On Windows an npm-installed CLI is a `.cmd` shim that `spawn` cannot start; `bridge/executables.js` prefers a native
`.exe` and otherwise runs the shim's JavaScript entry with node.

### Pairing

Any extension can open a WebSocket to the bridge and any local process can listen on the port range, so each side
proves it holds a shared secret before the other trusts it.

- **Secret.** The extension creates 32 random bytes on first need and keeps them in `chrome.storage.local.pairing`
  as `{ secret (hex), keyId }`; `keyId` = first 12 hex chars of SHA-256 over the raw secret bytes. The settings page
  ("Use from your AI agent") shows `npx -y github:cochon123/Perso-XXL setup --pair pxxl_<secret hex>` and a "Reset pairing"
  button that rotates the secret and drops every connection. Only extension pages can read it (via `pairing-get` messages).
- **Bridge side.** `perso-xxl pair <code>` / `setup --pair <code>` store the secret in `pairing.json` under
  `$XDG_CONFIG_HOME/perso-xxl` (default `~/.config/perso-xxl`) or `%APPDATA%\perso-xxl`, mode 0600, one entry per
  browser/profile keyed by `keyId` (`{ secret, label, createdAt }`). The file is re-read on every hello, so pairing
  takes effect without restarting running bridges. `PERSO_XXL_PAIRING_FILE` overrides the path (used for child bridges).
- **Handshake** (nonces are 16 random bytes, hex; HMAC is HMAC-SHA256 keyed with the raw secret bytes, output hex):
  1. ext → bridge `hello {protocol, extensionVersion, browser, keyId, nonce: extNonce}`
  2. bridge: unknown `keyId` → `{type:"unpaired"}` and close. Otherwise bridge → ext
     `hello {..., proof: HMAC(secret, "bridge:" + extNonce), nonce: bridgeNonce}`
  3. ext verifies `proof` (constant-time); a bad proof closes the connection. The extension answers no `call`
     and believes nothing from a bridge that has not proven itself.
  4. ext → bridge `auth {proof: HMAC(secret, "ext:" + bridgeNonce)}`
  5. bridge verifies (constant-time). Only now does it send `call`s or accept `agent_run`/`agent_cancel`/`result`.
     A connection that has not authenticated within `AUTH_TIMEOUT_MS` (5 s) is closed.
- **Status in the extension:** connected (a bridge proved itself), "found a helper that isn't paired" (it received `unpaired`
  and nothing is connected; shown for 60 s), or none running.
- **One browser per session.** A bridge process serves one MCP session. It pins the browser (by `keyId`) of the first call and
  keeps using it; if that browser disconnects it waits up to `EXTENSION_WAIT_MS` for the same `keyId` to return and only then
  falls back to another browser. A hub started with `--pin-key` never falls back.

## Storage

`chrome.storage.local`:
- `modifications`: `{ [id]: Modification }`
- `settings`: `{ provider: "openrouter"|"openai"|"gemini"|"custom"|"claude"|"codex", baseUrl, apiKey, model }`

API keys never leave the browser except to the chosen provider. Nothing is sent anywhere else.
