<p align="center"><img src="extension/assets/logo.png" width="96" alt="" /></p>

<h1 align="center">Perso XXL</h1>

<p align="center"><b>Change how any website looks by describing it.</b><br/>
"Hide Shorts on YouTube." "Make Hacker News dark." "Hide every video from MrBeast."<br/>
Your changes are saved per site, come back every visit, and can be turned off in one click.</p>

<p align="center"><img src="docs/media/landing-hero.webp" alt="The Perso XXL landing page: describe a website, make it yours" width="860" /></p>

<table>
  <tr>
    <td align="center" width="50%"><img src="site/pictures/fixture-before.webp" alt="A plain demo video page" width="420" /><br/><em>Before</em></td>
    <td align="center" width="50%"><img src="site/pictures/fixture-dark.webp" alt="The same page made dark and calm by Perso XXL" width="420" /><br/><em>After: "make this site dark and calm"</em></td>
  </tr>
</table>

<p align="center"><sub>Real screenshots of the extension changing the repo's demo page (<code>tests/e2e/fixture.html</code>).</sub></p>

---

## Install (2 minutes)

**Chrome, Edge, Brave, Arc**
1. Download `perso-xxl-chrome-*.zip` from the [native messaging release](https://github.com/cochon123/Perso-XXL/releases/tag/v1.2.0) and unzip it.
2. Open `chrome://extensions`, switch on **Developer mode** (top right), click **Load unpacked**, pick the unzipped folder.

**Firefox**
- Install `perso-xxl-firefox-*.xpi` from the [native messaging release](https://github.com/cochon123/Perso-XXL/releases/tag/v1.2.0) when it's there (signed builds).
  Otherwise: `about:debugging#/runtime/this-firefox` → **Load Temporary Add-on** → pick `manifest.json` from the unzipped Firefox zip (lasts until Firefox restarts).
- Then open the Perso XXL settings and click **Allow Perso XXL on all websites** (Firefox asks for this separately).

### Upgrade from v1.0

Chrome-family browsers assign the new build a fixed extension ID. In the old extension's settings, use **Export all** to save your modifications. Load the new build, then use **Import…** in its settings before removing the old extension. Firefox and Zen keep the same extension ID.

Run setup again to update your agent registrations, then start a new chat. If you close or restart the browser during an agent session, start a fresh chat to reconnect.

## Use it

Pick **one** of these. You can mix them.

### A. From your AI agent: Claude Code, Codex, Cursor, …

Perso XXL runs locally and uses your signed-in Claude Code or Codex session. Model usage counts toward your agent plan.

After installing the extension (above), just tell your agent:

> Set up Perso XXL from github.com/cochon123/Perso-XXL

It runs one command (`npx -y github:cochon123/Perso-XXL setup`) that installs a small helper for your user account
(no admin rights, nothing listens on the network), lets your browser start it, and registers Perso XXL in Claude Code and
Codex (whichever you have). Then start a new chat and ask your agent:

> make my YouTube home page less distracting

It reads the page, previews a change, checks it with a screenshot, and saves it.
Needs [Node.js](https://nodejs.org) 20+. Open your browser first (the extension connects when the browser runs).

<details><summary>Manual setup / other agents</summary>

Run `npx -y github:cochon123/Perso-XXL setup` yourself in a terminal. Re-run it any time to update; `npx -y github:cochon123/Perso-XXL uninstall` removes everything.
It registers the MCP server in Claude Code and Codex. For any other MCP client (Cursor, Windsurf, Claude Desktop, …), after `setup` add this
(the path is printed by `setup`; it is `~/.local/share/perso-xxl/bridge/cli.js` on Linux, `%LOCALAPPDATA%\Perso XXL\bridge\cli.js` on Windows):

```json
{ "mcpServers": { "perso-xxl": { "command": "node", "args": ["<path to bridge/cli.js>", "mcp"] } } }
```

`npx -y github:cochon123/Perso-XXL doctor` checks that everything can talk to each other.
Snap and Flatpak browsers cannot start the helper. Use a regular browser install.
If you launch Chromium with a custom `--user-data-dir` on Linux or macOS, set
`PERSO_XXL_CHROME_USER_DATA_DIR` to that absolute directory when you run setup, doctor and uninstall.
</details>

### B. From the chat panel in the browser

<p align="center"><img src="docs/media/panel.png" alt="The Perso XXL chat panel open on a web page" width="320" /></p>

Click the Perso XXL toolbar button (or **Alt+Shift+P**) on any website and type what you want.
The panel's **◎** button lets you point at an element ("make *this* bigger").
In the extension settings, choose what does the thinking:

- **Your Claude Code or Codex**: uses your existing subscription through the official CLI.
  Needs the helper from the setup above; the browser starts it by itself.
- **An API key**: OpenRouter, OpenAI, Google Gemini, or any OpenAI-compatible endpoint.
  The default model (GPT-6 Luna) costs a fraction of a cent per change.

### Undo

Every change shows up in the panel under **This page** with an on/off switch and a delete button.
The settings page lists everything, per site, with export/import.

### JavaScript changes

To allow behavior changes like setting playback speed, open Perso XXL settings and turn on **Allow JavaScript requests**. Firefox and Zen ask for the optional browser permission. Chromium 135 or newer also requires the browser’s user scripts setting. On Chrome 138 and newer, open **Extensions → Perso XXL → Details → Allow user scripts**. On Chromium 135–137, enable Developer mode.

When an agent proposes JavaScript, the browser opens a window with the exact site, the proposed behavior, and the source code. You can approve the current script, approve future requests for that site, decline this request, or decline future requests. Use **Ask again** in settings to clear a saved decision. Approving a script allows that version to run on later visits to the same origin.

JavaScript changes are registered with the browser and start on the next page load. If the panel or settings say removal is pending, the browser can still run the old script until removal is confirmed. Reload open pages to clear effects from scripts that already ran. Imported scripts require a fresh proposal and approval.

Scripts run apart from the extension and the site’s JavaScript. The browser’s content security policy and the script runner restrict common direct network APIs. Scripts still share the page’s DOM and can cause the page to make requests.

## Is this safe?

- **JavaScript is opt-in.** The default changes use CSS and declarative actions such as hiding elements,
  restyling, or inserting sanitized HTML. JavaScript changes require approval through the browser window
  or a saved approval for that site.
- **Your subscriptions stay yours.** Perso XXL never reads or copies Claude/ChatGPT login tokens;
  it only runs the official `claude` / `codex` programs, the same way you would in a terminal.
- **Only this computer can drive your browser.** The helper opens no network port: the browser starts it through
  native messaging (only for this extension) and agents reach it through a private socket that needs a key stored
  in a file only you can read. Websites cannot reach it at all. Be aware that any program running as you can use it,
  the same way it could read your files. Agent runs started from the chat panel can only use the tab you are on,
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
