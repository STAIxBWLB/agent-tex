# Papers

- Start a project with `atex new paper DIR --template ID --title TITLE --author AUTHOR`. Paper templates: `article`, `ieeetran`, `acmart`, `lncs`, `korean-article`. List them with `atex template list` and inspect one with `atex template show ID`.
- Before writing for a venue, run `atex guidelines` and follow it. It prints the guidelines of the template recorded in `atex.toml`.
- Keep the venue rules in the `[venue]` table of `atex.toml`. Set `[check] maxPages` for the page limit, and `bodyEndLabel` with a matching `\label{...}` when references and appendices do not count.
- For an anonymous submission set `anonymous = true` and list the authors, affiliations and mail domains in `identity`. Never print or copy those strings into a report.
- With `layoutLock = true`, never change margins, spacing, `\vspace` tricks or locked style files to fit the page limit. Shorten the text instead.
- Korean text: use the `korean-article` template, or set `engine = "xelatex"` in `atex.toml` for fontspec documents.
- Citations: add the entry to the `.bib` file the project uses and cite it with its key. `unknown-cite-key` means the key is missing from every `.bib` file.
- Figures: put them under the project folder and include them by a relative path. A file outside the project is not sent to the container.
