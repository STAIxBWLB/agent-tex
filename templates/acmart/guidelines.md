# ACM conference paper (acmart, sigconf)

ACM venues fix the acmart layout. Set the class options the call names (for review, often `review` and `anonymous`), and keep the CCS concepts and keywords the venue asks for.

## What atex checks

- `atex check` reads the `[venue]` table in `atex.toml`. The template may set `pageSize` and `layoutLock`; the project owns the table after `atex new`.
- For double-blind review, set `anonymous = true` and list author names, affiliations and mail domains under `identity`. atex looks for them in the PDF text and metadata and never prints them.

## Layout

- Keep the class's margins, text block, column gap and line spacing. Do not shrink space with negative `\vspace`, `\geometry`, `\linespread` or space-saving packages; reviewers return papers that do.
- To meet a page limit, cut text, move material to an appendix if the venue allows one, or shrink figures within the column width.

## Anonymity (when the venue is double-blind)

- No author names, affiliations, acknowledgments or funding lines in the review version.
- Cite your own earlier work in the third person.
- Link code and data through an anonymous mirror, not a personal or organisation account.
- Clear the PDF Author field.

## Before submitting

- Run `atex check` and fix every blocking finding.
- Read the venue's current call for papers: rules change every year, and the call wins over this file.
