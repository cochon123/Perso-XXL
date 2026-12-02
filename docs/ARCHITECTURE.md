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
 ┌──────────────────────┐   stdio MCP   ┌──────────────┐  WebSocket  ┌────────────────────────────┐
 │ agent                │ ────────────▶ │ bridge       │ ◀─────────▶ │ extension background        │
 └──────────────────────┘               │ (node, local)│ 127.0.0.1   │  ├ tool dispatcher          │
                                        └──────────────┘ :47820-829  │  ├ storage (modifications)  │
                                                                     │  ├ BYOK agent loop          │
                                                                     │  └ screenshots              │
                                                                     │        │ runtime messages   │
                                                                     │  content script (per tab)  │
                                                                     │  ├ engine (apply/revert)   │
                                                                     │  ├ snapshot (read/find)    │
                                                                     │  ├ picker                  │
                                                                     │  └ chat panel (shadow DOM) │
                                                                     └────────────────────────────┘
```

## Repository layout

```
package.json            root package = the bridge CLI (bin: perso-xxl). Only runtime dep: ws.
shared/                 pure JS (no DOM, no node APIs). Imported by bridge AND bundled into the extension.
  protocol.js           ports, message types, protocol version
  tools.js              THE tool definitions (name, description, JSON schema, where it runs)
  instructions.js       agent instructions (MCP `instructions` + BYOK system prompt)
  modification.js       validateModification(), scope matching, sanitizers for CSS / style values
bridge/                 node CLI: `perso-xxl mcp | serve | doctor | setup`
extension/              MV3 extension source (Chrome + Firefox from one tree)
  manifest.json         base manifest (Chrome flavour); build derives the Firefox one
  src/background/       service worker / event page
  src/content/          content script (engine, snapshot, picker, panel)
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
  website cannot drive your browser through the bridge).
- The extension background keeps a connection to every live bridge port. It scans the
  range on startup, on a `chrome.alarms` tick (every 30 s), when the panel opens, and when a
  connected bridge sends `rescan`. A bridge that has no extension yet waits up to 40 s
  for one before failing a call with a helpful message.
- JSON messages (all have `type`):
  - ext → bridge `hello {protocol, extensionVersion, browser}`; bridge → ext `hello {protocol, role, bridgeVersion, agents}`
    (`role` = `"mcp"` | `"serve"`, `agents` = which local CLIs were found, e.g. `["claude","codex"]`).
  - bridge → ext `call {id, tool, args}`; ext → bridge `result {id, result}`.
  - `ping` / `pong` every 20 s (also keeps the Chrome service worker alive).
  - bridge → ext `rescan` (a new bridge port just came up).
  - ext → bridge `agent_run {id, agent:"claude"|"codex", prompt, tabId}`; bridge → ext
    `agent_event {id, event}` where `event` is `{kind:"text", text}` | `{kind:"tool", name}` |
    `{kind:"done", text}` | `{kind:"error", message}`; ext → bridge `agent_cancel {id}`.

`agent_run` makes the bridge spawn the official CLI non-interactively in an empty temp dir, with
Perso XXL as its only MCP server (a child `perso-xxl mcp` process), and the tab id in the prompt.
The child binds the next port; the parent sends `rescan` so the extension connects right away.

## Storage

`chrome.storage.local`:
- `modifications`: `{ [id]: Modification }`
- `settings`: `{ provider: "openrouter"|"openai"|"gemini"|"custom"|"claude"|"codex", baseUrl, apiKey, model }`

API keys never leave the browser except to the chosen provider. Nothing is sent anywhere else.
