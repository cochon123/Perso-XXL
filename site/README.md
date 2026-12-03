# Perso XXL landing page

A fully static site: `index.html`, `styles.css`, `main.js`, the logo and the pictures in `pictures/`.
No build step, no API keys, no analytics. The only network requests are one Google Fonts stylesheet
(Bricolage Grotesque and Chewy) and, if present, the product video from `media/`. No JavaScript libraries.

The demos (before/after, terminal, undo list) are scripted. The before/after pictures are real screenshots of the extension modifying the repo fixture `tests/e2e/fixture.html`, taken in a throwaway Chromium profile. They never call a model.

- Preview: `python3 -m http.server -d site 8000`, then open http://localhost:8000
- Deploy: copy the `site/` folder to any static host.

## Product video slot

`index.html` references `media/perso-xxl-demo.mp4` with the poster `media/perso-xxl-demo-poster.jpg`
(the files are not part of this folder until the video exists). The video element starts hidden and a
"coming soon" card built from the existing pictures is shown instead. `main.js` loads the video metadata when
the slot approaches the viewport and swaps in the player only if the file really loads. If the file is missing
or fails, the card stays. To publish the video, add the two files to `site/media/`.

## Optional JavaScript section

The section about opt-in JavaScript approval is one block in `index.html`, between the comments
`JS-SECTION:START` and `JS-SECTION:END`. Delete that block, and optionally its CSS (`.sec--dark`, `.ticks`,
`.dialog*`, `.b`), to remove it. Nothing else on the page mentions it.
