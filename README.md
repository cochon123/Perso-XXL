<p align="center"><img src="extension/assets/logo.png" width="96" alt="" /></p>

<h1 align="center">Perso XXL</h1>

<p align="center"><b>Change how any website looks by describing it.</b><br/>
"Hide Shorts on YouTube." "Make Hacker News dark." "Hide every video from MrBeast."<br/>
Your changes are saved per site, come back every visit, and can be turned off in one click.</p>

<p align="center"><img src="docs/media/landing-hero.webp" alt="Perso XXL: make every app truly yours" width="860" /></p>

<table>
  <tr>
    <td align="center" width="50%"><img src="site/pictures/Boring_yt.webp" alt="A plain YouTube-style home page" width="420" /><br/><em>Before</em></td>
    <td align="center" width="50%"><img src="site/pictures/One-piece_yt.webp" alt="The same page restyled with a One Piece theme" width="420" /><br/><em>After: "give YouTube a One Piece theme"</em></td>
  </tr>
</table>

---

## Install (2 minutes)

**Chrome, Edge, Brave, Arc**
1. Download `perso-xxl-chrome-*.zip` from the [latest release](https://github.com/cochon123/Perso-XXL/releases/latest) and unzip it.
2. Open `chrome://extensions`, switch on **Developer mode** (top right), click **Load unpacked**, pick the unzipped folder.

**Firefox**
- Install `perso-xxl-firefox-*.xpi` from the [latest release](https://github.com/cochon123/Perso-XXL/releases/latest) when it's there (signed builds).
  Otherwise: `about:debugging#/runtime/this-firefox` → **Load Temporary Add-on** → pick `manifest.json` from the unzipped Firefox zip (lasts until Firefox restarts).
- Then open the Perso XXL settings and click **Allow Perso XXL on all websites** (Firefox asks for this separately).

## Use it

Pick **one** of these. You can mix them.

### A. From your AI agent: Claude Code, Codex, Cursor, …

If you already pay for Claude or ChatGPT, this costs nothing extra: your agent does the thinking,
Perso XXL gives it hands in your browser.

Open the Perso XXL settings, go to **Use from your AI agent**, copy the command and paste it in a terminal. It looks like this:

```sh
npx -y github:cochon123/Perso-XXL setup --pair <code from the extension settings>
```

That pairs your browser with this computer (once; the code is a private key, don't share it) and registers
Perso XXL in Claude Code and Codex (whichever you have). Then just ask your agent:

> make my YouTube home page less distracting

It reads the page, previews a change, checks it with a screenshot, and saves it.
Needs [Node.js](https://nodejs.org) 20+. Keep the browser open.

<details><summary>Manual setup / other agents</summary>

Pair your browser once with `npx -y github:cochon123/Perso-XXL pair <code from the extension settings>`, then:

```sh
claude mcp add --scope user perso-xxl -- npx -y github:cochon123/Perso-XXL mcp
codex mcp add perso-xxl -- npx -y github:cochon123/Perso-XXL mcp
```

Any other MCP client (Cursor, Windsurf, Claude Desktop, …):

```json
{ "mcpServers": { "perso-xxl": { "command": "npx", "args": ["-y", "github:cochon123/Perso-XXL", "mcp"] } } }
```

`npx -y github:cochon123/Perso-XXL doctor` checks that everything can talk to each other.
</details>

### B. From the chat panel in the browser

<p align="center"><img src="docs/media/panel.png" alt="The Perso XXL chat panel open on a web page" width="320" /></p>

Click the Perso XXL toolbar button (or **Alt+Shift+P**) on any website and type what you want.
The panel's **◎** button lets you point at an element ("make *this* bigger").
In the extension settings, choose what does the thinking:

- **Your Claude Code or Codex**: uses your existing subscription through the official CLI.
  Pair once (see above), then run `npx -y github:cochon123/Perso-XXL serve` and leave it running (or just have an agent session open that uses Perso XXL).
- **An API key**: OpenRouter, OpenAI, Google Gemini, or any OpenAI-compatible endpoint.
  The default model (GPT-6 Luna) costs a fraction of a cent per change.

### Undo

Every change shows up in the panel under **This page** with an on/off switch and a delete button.
The settings page lists everything, per site, with export/import.

## Is this safe?

- **No code from the AI runs in your pages.** Changes are CSS and a small set of declarative
  actions (hide, restyle, move, insert sanitized HTML, change text). Scripts, event handlers and
  `javascript:` links are rejected.
- **Your subscriptions stay yours.** Perso XXL never reads or copies Claude/ChatGPT login tokens;
  it only runs the official `claude` / `codex` programs, the same way you would in a terminal.
- **Only this computer can drive your browser.** The local bridge listens on `127.0.0.1`, refuses
  connections that don't come from a browser extension, and only talks to an extension that proves it holds the
  pairing code you copied from the settings (and the extension checks the same of the bridge), so other
  extensions or programs can't use it or pose as it. Agent runs started from the chat panel can only use the tab you are on,
  and the Claude Code / Codex they launch get only Perso XXL's tools.
- **API keys stay in your browser** and are only sent to the provider you picked. No analytics.

## How it works

The extension holds the tools (read the page, find elements, preview, screenshot, save, toggle, delete).
Whatever the brain is (your agent over MCP, or the panel's chat), it calls the same tools.
Details: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Develop

```sh
npm install
npm run bundle         # dist/chrome and dist/firefox (load unpacked from there)
npm test               # unit tests (vitest + happy-dom)
npm run e2e            # real Chromium + extension + bridge (+ 2 Claude Code runs; --skip-agent to skip)
npm run e2e:firefox    # the same against a real Firefox (set PXXL_FIREFOX to a non-snap Firefox binary)
OPENROUTER_API_KEY=… npm run e2e:byok   # the in-panel API-key agent against a real model
node bridge/cli.js mcp # run the bridge from source
```

Releases: push a tag `vX.Y.Z` and GitHub Actions builds the zips. If the repository has the
`AMO_JWT_ISSUER` / `AMO_JWT_SECRET` secrets ([addons.mozilla.org API keys](https://addons.mozilla.org/developers/addon/api/key/)),
it also signs the Firefox build so it installs permanently.

`site/` is the landing page (static, see `site/README.md`).

MIT licensed.
