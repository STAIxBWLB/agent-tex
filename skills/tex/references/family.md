# Family workflows

Read only when the task involves one of these.

## agent-research manuscripts

- `atex ares build STUDY --out FILE.pdf` typesets the manuscript an ares study built. Edit the study's Markdown and rebuild it with `ares paper build`, never the generated LaTeX.
- Exit 1 for stale inputs means the study changed after `ares paper build`: rebuild the study first.
- `dropped-sentence`: a sentence of the Markdown is missing from the PDF text; fix the Markdown or the template, not the PDF.

## agent-hub check gate

- A writing task can use `atex check` as its exit gate (`docs/ahub.md` in the atex repository). A task is done only when `atex check --json` exits 0.

## arXiv bundles

- `atex pack --out FILE.tar.gz` bundles the files the build read plus the `.bbl` and checks that the bundle builds alone to the same pages and text. `--out` must not exist.
- Exit 1: read the message; a file read from above the main file's folder, or a bundle that builds differently, must be fixed in the project.
- Warnings (`texlive-year`, `bbl-format`, `shell-escape`, `hidden-path`, `file-name`) name what arXiv may reject; report them to the person.

## Agents with MCP

- When the atex MCP server is registered (`atex setup`), the same commands are tools named `atex_<command>`; this skill applies unchanged.
