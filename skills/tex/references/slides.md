# Beamer slides

- Start a deck with `atex new slides DIR --template ID`. Slide templates: `beamer`, `moloch`, `korean-beamer`.
- For handouts and speaker notes, list `[[variants]]` in `atex.toml` (`slides`, `handout`, `notes`, `notes-only`); one build writes one PDF per variant. Never edit the sources to switch modes.
- Set `[slides] maxFrames` for a talk length and `denseChars` for the density warning.
- Findings carry `frame` beside `page`. Frame numbers count frames in PDF order, including unnumbered ones, and can differ from the printed counter.
- Look at the slides: `atex render --sheet` renders pages 1-3 plus a contact sheet with one tile per frame (up to 200 frames); `atex render --frames 7,12 --dpi 200` renders selected frames with all their overlays (up to 20 pages).
- `dense-frame` means too much text on a page: split the frame or cut text, do not shrink the font.
- `outside-page-box` and clipped text: check the rendered frame; text that lies wholly off the page does not appear in the text extraction.
