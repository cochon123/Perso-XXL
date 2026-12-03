# Product video scripts

Re-renders the Perso XXL demo video from real recordings of the real extension. Rendered videos are not committed.

Requirements: Node.js 22+ (the CDP client uses the global `WebSocket`; the scripts exit with a clear message on older versions), ffmpeg (libx264, libvpx-vp9), the Playwright Chromium at
`~/.cache/ms-playwright/chromium-1255/chrome-linux64/chrome` (override with `PXXL_CHROME`), the local `claude` CLI,
and an OpenRouter key in `PXXL_ENV_FILE` (default: `.env` at the repo root, line `OPENROUTER_API_KEY=`).
The key is only written into a throwaway browser profile and is never printed.

```sh
npm ci && npm run bundle                 # builds dist/chrome
node scripts/video/capture-problem.mjs   # clutter footage (no model)
node scripts/video/capture-panel.mjs     # in-page panel on openai/gpt-6-luna (3 real runs)
node scripts/video/capture-agent.mjs     # one real `claude -p` MCP session (claude-haiku-5-5)
node scripts/video/compose.mjs           # edit + captions + cards -> /tmp/pxxl-video/perso-xxl-demo.mp4
```

Takes go to `$PXXL_VIDEO_WORK` (default `~/.cache/pxxl-video-work`). `compose.mjs --reuse-pieces --reuse-overlay`
skips re-rendering unchanged pieces (delete a `build/piece-*.mp4` to force one). Everything runs in a temporary
profile and temp HOME (helper installed like `tests/e2e/run.mjs`); nothing of yours is touched.

Layout: `lib/` (CDP, session, human-like pointer/typing, screencast recorder, ffmpeg helpers, HTML frame renderer),
`demo/lumeo.html` (fictional cluttered video site), `overlay/` (captions, cards, terminal replay as HTML),
`sheet.sh` (contact sheets for review).

The loop (crossfaded seam) and poster are cut automatically by `compose.mjs`; manual equivalents:

```sh
ffmpeg -ss 14.2 -t 13.5 -i perso-xxl-demo.mp4 -an -vf scale=1280:720,format=yuv420p -c:v libx264 -crf 25 -movflags +faststart perso-xxl-loop.mp4
ffmpeg -ss 14.2 -t 13.5 -i perso-xxl-demo.mp4 -an -vf scale=1280:720 -c:v libvpx-vp9 -crf 36 -b:v 0 perso-xxl-loop.webm
ffmpeg -ss 27.2 -i perso-xxl-demo.mp4 -frames:v 1 -q:v 2 perso-xxl-demo-poster.jpg
```
