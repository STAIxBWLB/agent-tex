---
name: tex
description: Build, check and render LaTeX papers and Beamer decks with the atex CLI, which runs TeX in a pinned container. Use when writing or fixing a .tex project, a paper, a thesis, slides, a bibliography, an arXiv submission or a venue page limit. Triggers - LaTeX, TeX, PDF build, Beamer, 논문, 학위논문, 슬라이드, 발표자료, 참고문헌, 레이텍, 컴파일 오류, arXiv 제출.
---

# tex

Work on LaTeX projects through `atex` only. TeX never runs on the host: `atex` sends the sources to a container and brings back the PDF.

## Before the first build

1. Run `atex env check --json`.
2. Exit 0: continue. Exit 3: report the `next` line to the person and stop. Do not install TeX, a container runtime or an image yourself.
3. In a folder without `atex.toml`, run `atex adopt --json` first and read `references/adopt.md`.

## Core loop

1. Edit the sources.
2. Run `atex check --json`. Exit 0: no blocking finding. Exit 1: read `findings` and `errors`.
3. Fix each finding at its `file` and `line`. For a code you do not know, read `references/checks.md`.
4. After a build error, run `atex log --json` and fix the first error before the others.
5. Run `atex render --pages N-M --json` for the pages you changed and look at the PNGs it lists. Check the layout, not only the text.
6. Repeat from step 2 until `atex check` exits 0 and the pages look right.
7. When the change was a repair of a PDF that existed before, build to a separate path with `atex build --out atex-build` and run `atex compare <old>.pdf atex-build/<main>.pdf`. Explain every changed page.

## Where things go

- The working folder holds the sources and the output PDF only. Logs, intermediates and receipts stay in the atex state directory.
- `atex clean` lists stray intermediates in the folder and deletes them only with `--confirm` and the fingerprint it printed.
- Choose the main file with `atex.toml` `main` or the `[MAIN]` argument; never rename sources to make a build pass.

## Exit codes

- 0 ok, 1 document problem, 2 usage or config error, 3 environment problem, 75 another build of this project is running.
- For 2, 3 and 75 read `references/troubleshooting.md`. Never retry 75 in a loop: wait for the other build.

## Never

- Never install or run `pdflatex`, `xelatex`, `lualatex`, `latexmk`, `biber` or `bibtex` on the host.
- Never write intermediates (`.aux`, `.log`, `.bbl`, `.toc`) into the working folder or commit them.
- Never edit a generated bibliography (`.bbl`); edit the `.bib` file or the citation.
- Never disable a blocking check in `atex.toml` to make `atex check` pass unless the person asked for it.
- Never set `shellEscape = "unrestricted"` unless the person asked for it.

## Read when needed

- Starting or editing a paper, a template or a venue: `references/paper.md`.
- Beamer slides, handouts or notes: `references/slides.md`.
- A folder that was built some other way before: `references/adopt.md`.
- A check code: `references/checks.md`.
- Exit 2, 3 or 75, or a container problem: `references/troubleshooting.md`.
- An agent-research manuscript, an agent-hub check gate, or an arXiv bundle: `references/family.md`.
