# Check codes

`atex check --json` lists findings `{code, severity, file, line, page, frame, variant, message}`. Fix blocking ones first. `[check] blocking` in `atex.toml` decides which codes block; change it only when the person asks.

| Code | What to do |
|---|---|
| `undefined-reference` | Add the missing `\label` or fix the `\ref` key. |
| `undefined-citation` | Add the entry to the `.bib` file or fix the `\cite` key. |
| `duplicate-label` | Rename one of the two labels and update its references. |
| `page-limit` | Shorten the text. Never change margins or spacing to fit. |
| `font-not-embedded` | Use fonts that embed (Latin Modern, TeX Gyre); replace figures whose PDFs carry unembedded fonts. |
| `type3-font` | Usually a bitmap font from a figure or a missing outline font: regenerate the figure as vector or load `lmodern`. |
| `outside-page-box` | Text crosses the page edge: break the line, shrink the table or figure, or wrap a long URL. |
| `unknown-cite-key` | The key is in no `.bib` file the project uses: add the entry or fix the key. |
| `unused-bib-entry` | Warning only: remove the entry if the person agrees, or cite it. |
| `missing-input` | Add the missing file to the project, or fix the path of `\input`, `\include` or `\includegraphics`. A bibliography can also be kept out by `.atexignore` or `[snapshot] exclude`. |
| `overfull-hbox` | Rephrase, allow a break (`\allowbreak`, `\url`), or resize the box. |
| `chktex` | Style warning: fix it when the fix is clear, otherwise leave it. |
| `frame-count` | The deck has more frames than `[slides] maxFrames`: merge or cut frames. |
| `dense-frame` | Too much text on one slide: split the frame or cut text. |
| `identity-string` | An author identity string is in the anonymous PDF: remove it from the text or metadata. Never quote it. |
| `identity-unset` | `anonymous = true` with no `identity` entries: ask the person for them. |
| `pdf-author-metadata` | Clear the PDF Author field (for example `\hypersetup{pdfauthor={}}`). |
| `acknowledgments-present` | Remove or hide the acknowledgments for the anonymous version. |
| `identifying-link` | Replace the account-revealing link with an anonymized one, or add its host to `allowHosts` if the person approves. |
| `page-size` | Use the page size the venue requires (the class option or `geometry` of the template). |
| `layout-override` | Remove the spacing or margin change; the venue forbids it. |
| `locked-file-modified` | Restore the locked style file from the template; never edit it. |
| `dropped-sentence` | `atex ares build` only: the sentence is missing from the PDF; fix the Markdown or the template. |
| `float-unreferenced` | Give the float a label and refer to it from the text. |
| `float-far-from-reference` | Move the float nearer its first reference or review `maxDistance` in `[floats]`. |
| `float-after-body` | Place the float before the end-of-body label. |
| `float-only-page` | Review the page layout and `minTextChars` in `[floats]`. |
| `expected-float-missing` | Add the missing float with its declared label or update `expected` in `[floats]`. |

A finding whose message starts with `could not check: bibliography` means that atex did not read the `.bib` file. Follow the message: split a file over 8 MiB, restore read access, or copy a file from a `[snapshot]` extra folder into the project, then rerun `atex check`. Do not add, remove or cite entries for it.

Any other finding whose message starts with `could not check` means a tool output was missing: rerun `atex check`, then report it with `atex env check` if it repeats.
