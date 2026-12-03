# Perso XXL landing page

A fully static site: `index.html`, `styles.css`, `main.js`, the logo and the pictures in `pictures/`.
No build step, no API keys, no analytics, no third-party requests: the fonts are self-hosted in `fonts/`
(latin subsets of Bricolage Grotesque, SIL OFL 1.1, and Chewy, Apache 2.0; licence texts are next to the files).
No JavaScript libraries.

The demos (before/after, terminal, undo list) are scripted. The before/after pictures are real screenshots of the extension modifying the repo fixture `tests/e2e/fixture.html`, taken in a throwaway Chromium profile. They never call a model.

- Preview: `python3 -m http.server -d site 8000`, then open http://localhost:8000
- Deploy: copy the `site/` folder to any static host.

## Product video

`media/` holds the product video (silent, 1:28, 1080p, 8.7 MB) with its poster, and a 14.5 s preview loop (webm and mp4, about 0.6 MB each).
The full video has `preload="none"`, so nothing heavy downloads until someone plays it. With JavaScript, the loop plays silently
in the video frame (paused off screen, with a pause/play button that the visitor's choice sticks to, and not started with
`prefers-reduced-motion`, which shows the poster; the preference is also followed live) and the "Watch the full demo" button
reveals the full player. A text version of the video is in a `<details>` below it. Without JavaScript the full player with controls is shown.
The video was recorded from real extension and model runs; waits and typing are sped up and badged in the video.

## Optional JavaScript section

The section about opt-in JavaScript approval is one block in `index.html`, between the comments
`JS-SECTION:START` and `JS-SECTION:END`. Delete that block, and optionally its CSS (`.sec--dark`, `.ticks`,
`.dialog*`, `.b`), to remove it. Nothing else on the page mentions it.
