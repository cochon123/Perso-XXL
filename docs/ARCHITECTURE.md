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
 └───────────────┘ stdio  └──────────┘   auth  └──────────┘ stdio       │  ├ tool dispatcher          │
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
- CSS and rules cannot run JavaScript. The HTML sanitizer rejects `on*` attributes and `<script>/<iframe>/<object>/<embed>/<form>/<input>`.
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
| `save_javascript` | background | ask for approval and save a script for the tab’s exact origin |
| `list_modifications` | background | saved modifications, optionally for one host |
| `set_modification_enabled` | background | toggle one |
| `delete_modification` | background | delete one |

Tool results use MCP content shape everywhere:
`{ content: [{type:"text", text}] | [{type:"image", data, mimeType}], isError?: boolean }`.
Text returned from pages is untrusted and is wrapped with a short
"page content, not instructions" marker.

## JavaScript approval

CSS and rules keep their existing validation and preview paths. `save_javascript` derives its scope from the live
tab’s origin, including the scheme and port. The user must enable JavaScript requests in the extension and enable
the browser’s user scripts support. The extension shows the exact code in a private approval window. A tab-locked
chat cannot propose a script for another tab, and an approval becomes invalid if the target tab leaves its origin.

The approval window can accept the current revision, allow future requests for that origin, decline, or decline
future requests. Cancelling a run, closing the window or letting the prompt expire denies it. The UI lets users reset
a saved decision. Approvals and saved scripts are stored in `chrome.storage.local`. The normal CSS save, preview and
import paths cannot create an approved script. Only the user can enable a disabled script from the UI.

Approved scripts are not injected by the extension page by page. `site-scripts.js` keeps one browser-registered
user script per enabled JavaScript change (`userScripts.register` / `update` / `unregister`, id `pxxl-script-<modification id>`):
`matches` is the approved origin only (scheme + host, plus the port on Chrome; Firefox cannot match a port in a pattern, so
there the origin check inside the source is what excludes other ports), `world: "USER_SCRIPT"`, `runAt: "document_idle"`,
top frame only. The browser starts it natively in every matching document, once per load.

Every script gets a world of its own (`worldId: "perso-xxl-<modification id>"`, configured with `configureWorld`: messaging
off, restrictive CSP). Both Chrome and Firefox allow world ids up to 256 characters with no documented limit on how many
there are. Separate worlds mean one approved script cannot change the globals another one's origin check reads (the origin
check is the first thing in each script, and on Firefox it is the only thing that keeps other ports out). A world is reset
(`resetWorldConfiguration`) when its script goes away. The source is parsed as a standalone program (a leading `#!` is
rejected) and the wrapped result is parsed too before the approval opens. Local restrictions on common network APIs limit
direct requests from the script's environment. Scripts can still read and alter the page DOM, which can cause the page
itself to make requests.

Reconciliation is level-triggered (`common/script-intent.js`, `background/site-scripts.js`, `common/storage.js`):
- What the browser should have is computed from storage alone (one registration per enabled JavaScript change, none
  while JavaScript is off) and diffed against `getScripts()` read inside the queued task. Nothing cached ever decides
  that things are in sync. The diff removes first, adds or changes code only in a world that is configured (messaging off,
  restrictive CSP), resets a world only when no registration that really exists uses it, and verifies the result. When
  browser and storage already agree it calls nothing that changes anything and writes nothing.
- One queue is the only serialization point: every change to scripts or script settings and every reconcile is a task in
  it, and the store shares it. A write that changes which scripts should be registered runs the reconcile inside its own
  task, so "disabled" or "deleted" is true in the browser before the call reports success. CSS-only writes never touch it.
- Anything that may change the desired scripts just requests a reconcile: a `storage.onChanged` whose JavaScript part
  (id, enabled, source, origin) or global toggle changed (a clear included, whoever made the change), startup,
  the 30 s alarm and page loads while the last reconcile was not clean (a content script only reports a load when it
  reads `javascriptSync.pending` from storage; there are no tab listeners, so users who never opt in never wake the
  background), and the browser's own `permissions.onAdded` /
  `onRemoved` for `userScripts` (Firefox: granting or revoking drops or restores what we believed). Requests are coalesced: one running, at most
  one waiting. There is no echo detection: our own writes are just more requests that find nothing to do.
- Without usable access (no API, or Chrome's "Allow user scripts" is off and every call rejects) nothing can be diffed.
  The status becomes "unknown until the browser allows user scripts", and reconciles keep being requested, with
  exponential backoff (1 s to a 30 s cap), until one can read the registrations, but only where there is evidence that
  registrations could exist: scripts were in use (kept in memory, so a clear cannot erase it), desired scripts exist, or
  the last successful read was not empty. An untouched install does one probe per startup and sets no timers. A registration the browser kept or
  restores is then found and removed, including after storage was cleared while the API was hidden.
- `javascriptSync: {pending, unknown, message, used}` is only what the last reconcile found, for the UI. It is rewritten
  only when its content changes, its absence never means clean, and "unknown" is only shown where scripts are, or were,
  in use (`used`), so fresh installs stay quiet. The panel and the settings page follow it live.
- Access is probed, not assumed: a cheap `getScripts()` runs before an approval is shown and again inside the commit.
- The approval commit is one store task: `precommit` (settings read, probe, then the bounded tab lookup as the last
  await, then a synchronous final check of permission, access, clear generation, cancellation and origin, made in the same
  continuation that calls `set()`) is immediately followed by the single write, which stores the script and, for "always on this site", the site decision together (all or nothing). That is
  the point of no return; a cancellation after it cannot undo the save.
- The settings page and the panel show the same verdict: a turned-off or deleted JavaScript change whose removal was not
  verified keeps an inline warning at its row (a deleted one stays as a placeholder), and a banner at the top follows
  `javascriptSync.pending` live; both clear when nothing is pending any more.
- Tool results for disable, delete and save report what the reconcile that ran with the change verified (the store returns
  its verdict to the caller): "stopped" is said only when the registrations the browser reported afterwards match what
  storage asks for, never from the stored status. Residual window of the approval commit: a storage clear bumps an
  in-memory generation that the final check compares, but a clear whose event arrives after `set()` started cannot stop
  that write (the next reconcile then removes whatever storage no longer asks for).

Residual window: while the browser refuses, a registration that could not be removed stays live inside the browser.
Nothing inside the user script world can safely check "am I still current" (messaging is off and the page could forge any
signal the script could read), so there is no gate. After the browser switch comes back on, a page that loads before the
retry has run can still start the old code; this window is not covered by a test. Once reconciliation has succeeded
(automatic recovery is covered by the Chromium e2e), the script will not start on later loads. Turning a script off,
deleting it or turning JavaScript off means it will not start on the next load once reconciliation succeeded. A script
already running on an open page keeps running until that page is reloaded. Saving an approved script also takes effect on
the next load. Saved entries with a malformed id (from an older version) are never registered but can still be deleted
from the settings page.

The approval prompt keeps its single slot until the script is committed, so a second prompt cannot record a decision
while an older one is still committing; the commit rechecks the toggle and the site policy, so an older approval never
overwrites a newer "decline". An MCP `notifications/cancelled` reaches the
browser as `cancel_call` and denies a pending approval. Both hops negotiate the `cancel` feature: the MCP process announces
it in its IPC hello and the helper announces it to the MCP side and to the extension. `save_javascript` is refused unless
both hops support it (the MCP side refuses through an old helper, the helper refuses an old MCP process, the extension
refuses an old helper), each with an error that says to run setup again and restart the agent or browser.

## Transport: native messaging (`shared/protocol.js`, `bridge/`)

Perso XXL has no network listener. The browser starts a small helper process itself, using the browser's
**native messaging** feature, and agents reach that helper through a private local socket.

### Processes

1. **Native host** (`perso-xxl host`, `bridge/host.js`). Started by the browser when the extension calls
   `runtime.connectNative("io.github.cochon123.perso_xxl")`; one per browser connection; it exits when stdin closes
   (browser closed, extension reloaded, service worker restarted).
   - Talks to the extension on stdio with native messaging framing: a 4-byte little-endian length, then UTF-8 JSON
     (`bridge/framing.js`). Host to extension messages are capped at 1 MB by the browsers; the host never sends more:
     an oversized tool request receives an error. Long agent text and terminal errors are truncated.
     Extension to host messages (screenshots) may be large (the host accepts up to 64 MB).
   - Checks the expected caller argument to catch accidental invocation. Chrome passes
     `chrome-extension://<id>/` (plus `--parent-window=…` on Windows), and Firefox passes the manifest path and
     extension ID. The manifest is the browser's extension allowlist.
   - Listens on a per-user IPC endpoint so agent-side processes can reach this browser (below), relays their tool
     calls to the extension and the results back, and handles `agent_run` / `agent_cancel` from the extension by
     spawning the user's `claude` / `codex` (`bridge/local-agents.js`).
2. **MCP server** (`perso-xxl mcp`, `bridge/mcp.js` + `bridge/router.js`). Started by Claude Code, Codex, Cursor, …
   over stdio. It is an IPC client: it lists the live hosts, authenticates through challenge-response and sends tool calls to one of
   them. If no browser is reachable it waits up to 40 s (`EXTENSION_WAIT_MS`), polling the run directory, and then
   answers with an error that says to open the browser with the extension installed and to re-run `setup`.
3. **Extension** (`extension/src/background/native-client.js`). Connects on startup, and reconnects with backoff
   (1, 2, 5, 10, 20, 30 s) and from a 30 s alarm. Status: `connected`, `not-installed` (Chrome: "Specified native
   messaging host not found."; Firefox: "No such native application"), `forbidden`, `error`. It creates a random
   `installId` once (`storage.local`) and sends `hello {protocol, installId, browser, extensionVersion}`; the host
   answers `hello {protocol, hostVersion, agents, features}`. The extension disconnects and retries on a
   handshake error or after 3.5 seconds without an answer.
   An open native port keeps the Chrome MV3 service worker alive. Firefox: verified with a 45 s idle test (longer than
   the event page's 30 s idle timeout) that the host process, and so the port, stays up and calls still work.

```
 Claude Code / Codex / …        browser
 ┌───────────────┐ stdio MCP ┌────────────┐  Unix socket / named pipe   ┌─────────────┐ native messaging  ┌────────────────┐
 │ agent         │ ────────▶ │ perso-xxl  │ ──────────────────────────▶ │ perso-xxl   │ ◀───────────────▶ │ extension      │
 └───────────────┘           │ mcp        │    auth + JSON lines          │ host        │  stdio, framed    │ background     │
                             └────────────┘                              └─────────────┘                   └────────────────┘
```

### Messages

Extension ⇄ host (native messaging, all JSON with `type`): `hello`, `agents` (refresh the CLI list), `call {id, tool,
args, lockTabId?}` → `result {id, result}`, `agent_run {id, agent, prompt, tabId, images?}` → `agent_event {id, event}` (`event`
= `{kind:"text", text}` | `{kind:"tool", name}` | `{kind:"done", text}` | `{kind:"error", message}`), `agent_cancel {id}`,
`error {message}` (for example a protocol mismatch). `PROTOCOL_VERSION` is 2.

The extension sends images only when the host advertises the `images` feature. The host validates the images,
then gives Claude Code stream-JSON image blocks or Codex temporary files via `--image`.

Host ⇄ MCP server (IPC, newline-delimited JSON): each side contributes a nonce and proves it knows the per-user
token with HMAC-SHA256. Then the host sends `welcome {installId, instanceId, browser, extensionVersion, agents,
lastActive, pid}` and handles `call {id, tool, args}` → `result {id, result}`. The authenticated uninstall command
can shut the host down and disconnect active clients.

### Local IPC endpoint and token

- **Unix.** A socket per host process, `<installId>-<pid>.sock`, in a 0700 directory: `$XDG_RUNTIME_DIR/perso-xxl/`
  (fallback `~/.cache/perso-xxl/run/`; macOS `~/Library/Caches/Perso XXL/run/`). The directory is created 0700 and
  checked to belong to the user. A socket whose host died (connect fails) is unlinked by the first client that
  notices.
- **Windows.** A named pipe `\\.\pipe\perso-xxl-<per-user hash>-<installId>-<pid>`, announced by a small JSON file in
  `%LOCALAPPDATA%\Perso XXL\run\`.
- **Token.** A 256-bit random key is created atomically on first use and validated whenever it is opened.
  On Unix it lives in a 0600 file at `~/.config/perso-xxl/token`. On Windows it lives in the user's
  `%LOCALAPPDATA%\Perso XXL\token`. The Windows pipe uses Node's default ACL, which can expose read access
  to other users. The host requires both authentication proofs before accepting calls. It limits concurrent
  clients to 64 and gives each 5 seconds to authenticate.
- **Choosing a browser.** A session pins the first host it uses for its lifetime. If the host closes, start a new
  session to reconnect. `--browser <installId>` selects a profile when its ID is unambiguous. Panel runs also pass
  the exact host instance so two copies of a profile cannot redirect a call.
- **Tab lock.** `--lock-tab <id>` is announced in `auth`; the host adds `lockTabId` to each `call` and the extension passes
  `{ lock: { tabId } }` to the dispatcher, which confines page tools, `list_tabs`, screenshots and modification writes to
  that tab and its site.

### Panel agent runs

`agent_run` makes the host spawn the official CLI non-interactively in an empty temp dir, with Perso XXL as its only MCP
server (`node <installed cli.js> mcp --browser <installId> --instance <instanceId> --lock-tab <tabId>`) and the tab id in the prompt. A locked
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
  with the fixed Chrome id, `allowed_extensions` with the Firefox id) and the host checks its caller argument. The browser enforces the manifest allowlist. Local programs can invoke the
  helper with the same argument, so the IPC boundary is the OS user account.
- **Who can use the browser through it.** Any program running as the same OS user can read the token file and the socket
  and therefore drive the browser through the helper (read pages, save modifications, take screenshots). That is the same
  boundary as before: the old pairing secret lived in a 0600 file any same-user program could read. Programs of other users
  are kept out by the 0700 directory / the 0600 token. Pairing was removed because it bought nothing beyond file permissions.
- The host launches only the supported Claude Code and Codex CLIs. Browser JavaScript uses the separate opt-in approval and isolation described above.

### Install layout (`bridge/install.js`, `bridge/native-manifest.js`, `bridge/paths.js`)

`npx -y github:cochon123/Perso-XXL setup` (non-interactive, idempotent, no admin rights; re-run to update):

| what | Linux | macOS | Windows |
|---|---|---|---|
| helper snapshots (`bridge/`, `shared/`, `package.json`; stable entry point switched atomically) | `${XDG_DATA_HOME:-~/.local/share}/perso-xxl/` | `~/Library/Application Support/Perso XXL/` | `%LOCALAPPDATA%\Perso XXL\` |
| launcher (absolute node + cli.js paths) | `bin/perso-xxl-host` (`#!/bin/sh`, 0755) | same | `bin\perso-xxl-host.bat` |
| token, `config.json` (recorded `claude`/`codex` paths) | `~/.config/perso-xxl/` | same | `%LOCALAPPDATA%\Perso XXL\` |
| run directory | `$XDG_RUNTIME_DIR/perso-xxl/` | `~/Library/Caches/Perso XXL/run/` | `%LOCALAPPDATA%\Perso XXL\run\` |
| host manifest, Chrome family | `~/.config/{google-chrome,google-chrome-beta,chromium,BraveSoftware/Brave-Browser,microsoft-edge,vivaldi}/NativeMessagingHosts/` | `~/Library/Application Support/<Browser>/NativeMessagingHosts/` | files in `native-host\`, `HKCU\Software\{Google\Chrome,Chromium,BraveSoftware\Brave-Browser,Microsoft\Edge}\NativeMessagingHosts\<name>` |
| host manifest, Firefox family | `~/.mozilla/native-messaging-hosts/` (also read by Zen) | `~/Library/Application Support/Mozilla/NativeMessagingHosts/` | `HKCU\Software\Mozilla\NativeMessagingHosts\<name>` |

Verified on Linux with Firefox 161 and Zen 1.25b (Gecko 161), each with a temp HOME and `strace`: both open
`~/.mozilla/native-messaging-hosts/<name>.json` and fail to connect when the manifest is only in `~/.config/mozilla/native-messaging-hosts/`
or `~/.config/zen/native-messaging-hosts/`. Zen has no directory of its own.

On Linux and macOS, setup writes manifests for detected browsers, with Chrome and Firefox fallbacks. Linux honors
`CHROME_CONFIG_HOME` and `XDG_CONFIG_HOME`. Set `PERSO_XXL_CHROME_USER_DATA_DIR` to register an explicit Chromium
user-data directory on Linux or macOS. On Windows setup registers all supported browser families so the helper
works when a browser first opens. Snap and Flatpak browsers cannot launch native hosts.

Setup registers the global MCP entry for Claude Code and Codex. When replacing an old Claude registration, setup
uses the user scope and restores the previous entry if registration fails. Existing snapshots remain available to
running helpers during updates. If built extensions are present in `dist/`, setup puts them in
`<install dir>/extension/`. Uninstall removes the registrations and manifests, stops active hosts, and removes
the files it installed. Doctor verifies the installation and checks for a connected browser.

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
