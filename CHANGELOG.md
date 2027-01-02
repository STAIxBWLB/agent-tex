# Changelog

## Unreleased

## [0.7.0] - 2027-01-02

- Environment image `2026.10`, pinned in `src/image.ts`: `atex-run` with the link names and SyncTeX coordinates of #90. TeX Live is unchanged. After upgrading, run `atex env pull` once; it pulls the image into the first of `docker`, `podman` and `nerdctl` that is running. For another local runtime or an SSH or Apple container executor, pull the image on that runtime (README, "Executors and caches").
- With hyperref's `destlabel` option, `atex floats` and the float checks find the PDF page and the references of a figure or table by its link. Before, an entry such as "Figure 1" in a list of figures could count as its first reference and give a wrong distance.
- A figure or table that the text links to is no longer `float-unreferenced`, whatever command made the link, such as `\hyperref[label]{text}`. Links in a list of figures or tables do not count; with an environment image before `2026.9` they do.
- `atex check` reads each source that the build sent once. With several variants, a file that changed during the check could be listed as skipped next to findings that came from its content. A `[venue]` locked file that the build sent is compared as it was sent, also when it is over 8 MiB; before, such a file was reported as modified even when it was not.
- When the link data lacks the renamed target of a figure or table, `atex check` lists `float-placement` under `incomplete` and does not call it `float-unreferenced`. Its PDF page is unknown; before, the printed page number stood in for it, and `atex render --labels` could show another page.
- The float checks read more forms of labels and references as TeX does (README, "Float placement", names the limits). `\label` and `\ref` in `verbatim` no longer count, and those after a URL with a percent sign do. A label over two lines, with a comment inside or, for commands other than `\cref` and `\Cref`, with a comma is found under its name.
- The links of a list of figures or tables are told apart also when a project's `latexmkrc` runs TeX with `-synctex=9`; before, no figure or table had a reference page then. The same holds for a label that is not ASCII with `destlabel`: its figure or table now has a PDF page and a reference page. Both need environment image `2026.10`.

## [0.6.0] - 2027-01-02

- `atex setup <agent> --apply` that is blocked by a refused entry now shows the other entries as planned (`would add`, `would replace`) and says that nothing was written; before, they looked done. `--json` has `blocked: true` in that case. Exit codes are unchanged.
- `atex check` lists `float-placement` under `incomplete` when only some of the referenced figures or tables have a reference page, or when the page of a referenced one is not known; before, it did so only when none had a reference page. In a paper without PDF links, a labelled section with the number and page of a figure or table no longer hides that figure's or table's own label.
- `atex check` no longer reads a ChkTeX run that could not start (exit 1, usually a broken `.chktexrc`) as a clean result, and accepts a run that found errors (exit 3, as when `.chktexrc` promotes a warning with `-e`). Output it cannot use is listed under `incomplete` too, with one `chktex` finding that says so and none for single source lines: a `.chktexrc` with `-V` changes the format, and one with `-o` sends the output to a file. Remove both from its `CmdLine`.
- The console's Build panel calls a check stale when the check, the last build and the receipt show one known difference, in a source tree or in a PDF, and current only when everything matches. Anything else is unknown, such as a blank or malformed digest, which used to read as a different build.
- `atex check` looks a cited bibliography up among the files the build sent, as TeX does, and reads it also in a `[snapshot]` extra folder or through a link into one; before, such a file was reported as missing. One that is over 8 MiB or not readable gets one finding that says so, and its keys are not reported as unknown. The same holds for a name that several folders of an extra have, and for a path that goes into a folder and back (`x/../refs`).
- A bibliography that the build does not send is now always `missing-input`, which blocks by default. This is new for a small file that `.atexignore` or `[snapshot] exclude` keeps out, and for a path that starts with `/`; atex used to read the project's file for both. If the paper builds from a `.bbl` on purpose, let the build send the `.bib` too, or take both `missing-input` and `unknown-cite-key` out of `[check] blocking`.
- `atex check` recognizes a ChkTeX output format set by the project by a mark that the environment image puts before each line in atex's own format. A project format without a newline could hide an error, and one with other values in front gave findings with a wrong file or line. With an image that has no mark yet, the previous check by the shape and text of each line stays.
- Environment image `2026.9`, pinned in `src/image.ts`: `atex-run` with the ChkTeX mark of #78 and the marked list links of #77. TeX Live is unchanged. No atex release pins `2026.8`, which has only the first of the two. After upgrading, run `atex env pull` once for the local runtime. For an SSH or Apple container executor, pull the image on that runtime (README, "Executors and caches").
- Lines that ChkTeX wrote before it timed out are no longer reported as findings. One finding says that the run did not finish, and it is listed under `incomplete`.
- A long finding message kept for the console is no longer cut inside a character.
- `atex floats` and the float checks find the label of a figure or table in a paper without PDF links by its own counter, so a figure and a table with the same number on one page, or a figure on a page with a Roman number, keep their label and references.
- The float checks no longer count a `\ref` or `\label` in a comment that follows a literal `\%` on the same line, and read the contents of `\verb` as text: a `%` there no longer hides the rest of its line, and a `\ref` there is no reference.
- `float-after-body` and `float-only-page` are reported also when atex finds no page that refers to a figure or table; before, both were skipped then.
- A printed page number below 1 no longer stands in for the PDF page. It gave a wrong distance; the gap is now listed as `float-placement`.
- `atex check` and `atex floats` list and read the project's `.tex` files as the build sent them. A project that grew over `[snapshot] maxBytes` during the build got a PDF but no report, and a file added meanwhile was read as if it were in the PDF. `atex floats` now skips a source that changed during the build and names it on stderr, as `atex check` does. While a source is skipped, `atex check` reports no figure or table as `float-unreferenced`.
- In a paper with PDF links, a link in the list of figures or tables no longer counts as the first reference to a figure or table. With only a `\ref*` in the text, `float-placement` is listed, and there is no distance finding. This needs environment image `2026.9`, which builds with SyncTeX to see which file the text around a link came from; the PDF does not change. The first check after the upgrade runs LaTeX once more for a paper with such a list that an earlier image built.

## [0.5.0] - 2027-01-01

- Bun 1.5.0 or later is required (was 1.4.4); CI builds, tests and releases with 1.5.0. A console still running on an older Bun now says so when you press Rebuild or Render. If you use agent-console, run `atex setup console --apply` again after upgrading and restart the console; until then it may keep running the old plugin or refuse the changed one.
- `atex template add` from an HTTPS URL still refuses a compressed file that was cut off; Bun 1.5 on its own reads one as complete.
- `atex template add` from an HTTPS URL now refuses (exit 3) a gzip response with a non-zero byte directly after its end; anything after the end was ignored before. Serve the file without extra bytes.
- `atex template add` from an HTTPS URL now also limits the compressed size of a response to twice the file's limit plus 1 KiB (exit 2). Ordinary compression stays far below it; a file compressed in very many tiny pieces can exceed it.
- The console's Build panel compares the last `atex check` with every PDF of the last build, so a change in only one variant (such as speaker notes) marks the findings as from an earlier build. It also says when that cannot be told, as for a check of several PDFs made by an earlier atex, and names the variants on which some checks could not run and what was missing. `incomplete` in `atex check --json` now also lists a missing log or recorder file and a project file that could not be read. The panel shows the first 500 findings and says when there are more; `atex check` lists them all (#61).
- Releases carry `atex` as a compiled executable for macOS arm64 and Linux x64, with checksums; the npm package is unchanged. The executable registers itself as the MCP server, and refuses to link the skill (`atex setup <agent>`, `atex skill export --install`) or register the console plugin (`atex setup console`), because those files are not on disk; the refusal names what to run instead (#60).

## [0.4.4] - 2026-12-25

- Updated `@staix/agent-hosts` to 0.7.1 so `atex setup` and `atex skill status` still recognize managed skill links after a volume changes device numbers. Setup still refuses replaced links.

## [0.4.3] - 2026-12-12

- `atex skill status` reports a skill link that agent-suite made into the active atex package as `suite` (with its version) instead of `foreign`; another version is `outdated` with the repair `asuite sync --tools atex --apply`. `atex setup` leaves such a link `unchanged` (#52).

## [0.4.2] - 2026-12-05

- `atex manifest --json` prints `skills` as package-relative folders, `["skills/tex"]`, instead of `[{name, version}]`, so agent-suite can install atex (#49). The skill version is the manifest's `version`. The release smoke checks that each listed folder ships its `SKILL.md`.

## [0.4.1] - 2026-12-05

- Dependencies: `@staix/cli-output` 0.1.6 (Indic conjunct and Lam-Alef widths) and `@staix/agent-hosts` 0.7.0 (adds the `kiro` host; atex does not offer it as a setup target yet).

## [0.4.0] - 2026-12-05

- agent-console plugin (#13): `atex setup console`, `atex console add|remove|list`, Projects, Build, Pages and PDF panels with confirmed rebuild and render, and page-region notes read with `atex notes list|show|resolve` and MCP `atex_notes`. `atex check` keeps its report and word boxes in the build state.
- Environment image `2026.7`, pinned in `src/image.ts`: `atex-run` with the `bbl` and `bibtex` job fields that `atex pack` needs (#11) and the float evidence of #15 (`links/<name>.json` from qpdf in the check job, `render.floatSheet`). Images before 2026.6 refuse `atex pack`; images before 2026.7 refuse the float sheet and give no link data.
- Float placement (#15): `atex floats` maps figures and tables, `atex check` checks their placement and expected labels, and `atex render` selects float pages or creates a labelled contact sheet.
- The `tex` skill (#12): `skills/tex/` drives the CLI alone; `atex skill export --out DIR | --install AGENT` and `atex skill status`; `atex setup` also links the skill; `atex manifest` lists it; `scripts/check-skill.ts` keeps it in line with the CLI.
- `atex pack` (#11): an arXiv bundle (`.tar.gz`) of the project files the build read plus the generated `.bbl`, written only after the bundle builds alone to the same pages and text. Warnings for the TeX Live year, the biblatex `.bbl` format, shell escape, hidden paths and file names. MCP tool `atex_pack`.
- `atex watch` (#11): rebuild once per burst of changes until interrupted.
- `atex mcp` (#9): an MCP stdio server on `@staix/mcp-stdio` 1.4.1 with twelve tools (`atex_build`, `atex_check`, `atex_render`, `atex_log`, `atex_compare`, `atex_pack`, `atex_new`, `atex_adopt`, `atex_clean`, `atex_notes`, `atex_env_check`, `atex_manifest`). Each tool runs its CLI command with `--json` and returns the exit code, the result and the error text; long lists and strings are cut and the cut is reported. `atex_render` also returns the rendered pages as image content, within the 1 MiB result.
- `atex setup claude|codex|kimi|pi|qwen|jcode|agy|all` (#9): preview, `--apply` and `--undo` of the MCP server entry through `@staix/agent-hosts` 0.6.1, with receipts under the state directory.
- `atex manifest` (#9): version, commands, MCP tools, format versions and the pinned image, with no project and no container runtime.
- `atex adopt` (#9): the preview carries a fingerprint of the proposal, and `--apply --confirm FINGERPRINT` refuses a proposal that changed. `--apply` alone works as before.
- `docs/ahub.md` (#9): a check script that makes `atex check` the exit gate of an agent-hub writing task.
- Bun 1.4.4 or later is required (was 1.4.2), as the two new packages need it.

## [0.3.0] - 2026-12-01

- `atex new` and `atex template` (#6): eight paper and Beamer starters, and local or HTTPS-supplied template kits.
- Beamer (#7): build variants (slides, handout, notes), frame-aware check findings, labelled contact sheets and `atex render --frames`.
- `atex ares build` (#10): typeset an ares study's built manuscript (pandoc in the container, `article` or `acmart`), refuse stale inputs by the ares ledger hashes, check that every Markdown sentence reaches the PDF (`dropped-sentence`), and write a renderReceipt v1 for `ares paper render record`.
- `atex adopt` and `atex clean` (#8): read-only project inspection with a proposed `atex.toml` (`--apply` writes only that file), unused-file report from the last build, and fingerprint-confirmed removal of intermediates.
- Venue rules (#14): template guidelines files (`atex template show ID --guidelines`, `atex guidelines`), a `[venue]` table copied by `atex new`, and eight check codes for anonymity, page size and layout integrity.
- Environment image `2026.5`, pinned in `src/image.ts`: `atex-run` with the Beamer variant and frame-map job fields (#7) and the pandoc job (#10) that `atex ares build` needs. Older images refuse these jobs.
- `@staix/cli-output` pinned to 0.1.5.

## [0.2.0] - 2026-12-01

- `atex check`, `atex render` and `atex compare` (#5): closed check codes with an `atex.toml` `[check]` table, PNG page renders to the state directory, and per-page text comparison of two PDFs. They need the environment image 2026.4 or later; older images refuse the new jobs.
- `atex log` (#5): the raw log of the last build and its diagnostics from a host-side TeX log parser, with `--json` output, a closed code list and unclassified lines counted under `unparsed`.
- Add SSH and Apple container executors, executor selection and diagnostics, and per-executor labelled cache management (#4).
- Standardize human output for build, environment commands, help, and usage errors with `@staix/cli-output`. Help includes command examples, and color follows each output stream (#20).
- Environment image `2026.4`, pinned in `src/image.ts`: `atex-run` with the `check`, `render` and compare jobs (#5); it builds only a `main` sent in the current snapshot and drops the cached sources when it refuses an input (#3). Image 2026.3 carried the second change and was never pinned by a release.

## [0.1.0] - 2026-11-26

- Environment image (`image/`): TeX Live scheme-full on a digest-pinned multi-arch base, Noto CJK, poppler-utils, qpdf, pandoc, ImageMagick, and the `atex-run` runner (stream protocol v1 subset), with eight fixtures run under no network, read-only root, non-root and no capabilities (#2).
- `atex env check` and `atex env pull`, with `--json` and exit code 3 when the runtime or the pinned image is missing (#2).
- Published `ghcr.io/staixbwlb/agent-tex:2026.1` (TeX Live 2026, amd64 and arm64), pinned in `src/image.ts` (#2).
- `atex build` (#3): config (`atex.toml`), snapshot with secret patterns that cannot be re-included, stream protocol v1 with an untrusted-output validator, Docker-compatible executor (no network, read-only root, no capabilities, limits), a per-project cache volume (`--fresh` to reset), variants, atomic PDF placement, and state plus receipt outside the project.
- Published `ghcr.io/staixbwlb/agent-tex:2026.2` (amd64 and arm64), pinned in `src/image.ts`: `atex-run` with the full P2 protocol (variants, volume sync, `fresh`, `upToDate`).
- `atex --version`, and a release pipeline: a `v*` tag runs the exact-commit main CI gate, stages the npm tarball, smoke-tests it in a clean prefix, and publishes with npm OIDC provenance only when publishing is enabled; main CI stages and smoke-tests every commit.
