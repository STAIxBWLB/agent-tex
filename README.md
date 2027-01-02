# agent-tex (`atex`)

Container-only LaTeX and Beamer builds for coding agents, part of the agent family (ahub, amem, vmem, acon, ares, adec). The host needs no TeX installation: sources are copied into a pinned container, built there, and only the PDF comes back. Builds return structured diagnostics and page renders, over a CLI and an MCP server.

Status: P2 (build core). The plan of record and delivery phases are in issue #1.

## Install

Requires Bun 1.5.0 or later and a Docker-compatible runtime (docker, podman or nerdctl). TeX is never installed on the host.

### Standalone install

```sh
bun add -g @staix/agent-tex
atex --help
```

### Install with asuite

With [Agent Suite](https://github.com/STAIxBWLB/agent-suite#install) on macOS or Linux, preview the selection, then install and check which executable your shell finds.

```sh
asuite install atex --dry-run
asuite install atex
command -v atex
atex --help
```

Keep `$HOME/.local/bin` on `PATH`. If another copy takes precedence, check its location before updating. Use `asuite update atex` for the Suite-managed copy.

### Compiled executables

Releases after 0.4.4 also carry `atex` as a single executable that needs no Bun installation, for macOS on Apple silicon and Linux on x86-64:

- `atex-v<version>-aarch64-apple-darwin.tar.gz`
- `atex-v<version>-x86_64-unknown-linux-gnu.tar.gz`

Each archive holds one file, `atex`, and has a `.sha256` file beside it in the release; check it with `shasum -a 256 -c FILE.sha256` before unpacking. The macOS executable is not notarized. [Agent Suite](https://github.com/STAIxBWLB/agent-suite#install) is the intended installer for these files; the npm package does not contain them.

The executable starts faster and behaves like the npm package, with these exceptions, because its skill and plugin files are not on disk:

- `atex setup <agent>` previews, and with `--apply` registers, the executable itself as the MCP server, but refuses to link the skill. Both then exit 2, although `--apply` has written the MCP entry. A skill that Agent Suite manages is left unchanged and is not refused.
- `atex skill export --install AGENT` is refused, except that a skill Agent Suite manages is left unchanged; `atex skill export --out DIR` works.
- `atex setup console` is refused and writes nothing.

Run the refused commands from the npm package, or let Agent Suite link the skill.

### Prepare the container

After either installation, run

```sh
atex env pull    # pulls the pinned image (several GB)
atex env check
```

## Commands

```sh
atex new paper|slides DIR [--template ID] [--title TITLE] [--author AUTHOR] [--force]
atex template list | show ID [--guidelines] | add DIR_OR_URL | remove ID
atex guidelines [DIR]     # the guidelines of the template recorded in atex.toml
atex build [MAIN] [--out PATH] [--fresh] [--json]
atex check [MAIN] [--executor NAME] [--json]  # build, then the checks below; exit 1 on a blocking finding
atex floats [DIR] [--main FILE] [--executor NAME] [--json]
atex render [MAIN] [--pages N-M | --frames N,M | --labels A,B] [--dpi N] [--sheet [--floats]] [--out DIR] [--executor NAME] [--json]
atex compare A.pdf B.pdf [--threshold X] [--executor NAME] [--json]  # not yet on the Apple container executor
atex pack [DIR] --out FILE.tar.gz [--target arxiv] [--main FILE] [--executor NAME] [--json]  # arXiv bundle, verified; not yet on the Apple container executor
atex watch [DIR] [--main FILE] [--executor NAME] [--json]  # rebuild on save until Ctrl-C
atex log [--json]         # diagnostics and raw log of the last build
atex adopt [DIR] [--apply [--confirm FINGERPRINT]] [--json]  # inspect an existing project, propose atex.toml
atex clean [DIR] [--confirm FINGERPRINT] [--json]  # list intermediates; delete them only with the fingerprint
atex ares build STUDY --out FILE.pdf [--template article|acmart] [--executor NAME] [--json]  # an ares study's built manuscript
atex mcp                  # serve the atex tools over MCP stdio
atex setup claude|codex|kimi|pi|qwen|jcode|agy|all|console [--apply | --undo] [--json]  # register the MCP server and skill with an agent, or the console plugin
atex console add [DIR] | remove [DIR] | list [--json]  # projects the agent-console plugin shows
atex notes list | show ID | resolve ID [--json]  # page notes made in agent-console
atex manifest [--json]    # version, commands, MCP tools, format versions, pinned image, skill
atex skill export --out DIR | --install AGENT [--json]  # the tex skill for agents without MCP
atex skill status [--json]  # current, suite, outdated, absent or foreign per agent
atex env check [--json]   # container runtime, pinned image present or not
atex env pull [--json]    # pull the pinned image
atex --version
```

Exit codes: 0 ok, 1 document problem (no PDF changes), 2 usage or config error, 3 environment problem, 75 another build of the same project is running.

## Output

Human output uses the shared CLI output standard. Use `atex help <command>` (for example `atex help check`) for options and examples. Colors follow the output stream and environment. Use `--color=auto|always|never` to override detection or `NO_COLOR=1` to disable automatic color. Use `--json` for machine-readable output.

## Templates

`atex new paper draft --template article --title "Research draft"` creates a project. Paper templates are `article`, `ieeetran`, `acmart`, `lncs` and `korean-article`. Slide templates are `beamer`, `moloch` and `korean-beamer`. The defaults are `article` and `beamer`. Korean templates default to pdfLaTeX and also support XeLaTeX by setting `engine = "xelatex"` in the generated config. The IEEEtran starter sets a six-page check that can be adjusted for the venue.

`atex template add` accepts a directory or an HTTPS URL to its `template.toml`. URL imports fetch only the declared files relative to that manifest, with no redirects and a 32 MiB total limit (64 KiB each for the manifest and the guidelines). A compressed response may also take at most twice its file's limit plus 1 KiB in transfer. The manifest declares `id`, `kind`, `engine`, `description`, `files`, optional `[checks]` with `maxPages`, optional `guidelines` and an optional `[venue]` table (see Venue rules). List one top-level `.tex` main, use relative paths, and end directory entries with `/`. UTF-8 TeX, BibTeX and text sources can use `{{title}}`, `{{author}}` and `{{date}}`. Template sources are copied as data.

User templates live under `$XDG_CONFIG_HOME/atex/templates` (default `~/.config/atex/templates`). `atex template remove ID` removes a user template. Create the target's parent first. Existing targets must be empty unless you pass `--force`, which replaces the generated paths and preserves unrelated files.

## Venue rules

A template may carry a guidelines file (`guidelines = "guidelines.md"` in `template.toml`, UTF-8, at most 64 KiB, not listed in `files`). `atex template show ID --guidelines` and `atex guidelines [DIR]` print it byte for byte; the second uses the `template` id that `atex new` records in `atex.toml`. atex stores and prints the file and never interprets it, and it is not copied into the project. Every built-in template ships one.

The checkable rules live in `[venue]`. A template declares it, `atex new` copies it into `atex.toml`, and the project owns it from then on. Unknown keys are refused (exit 2).

```toml
[venue]
anonymous = true
identity = ["<author name>", "<affiliation>", "<mail domain>"]  # project only, never in a template, never printed
allowHosts = ["anonymous.4open.science"]
pageSize = "letter"           # letter | a4
layoutLock = true
lockedFiles = ["venue.sty"]
lockedSha256 = { "venue.sty" = "<hex>" }  # written by atex new from the template's copy
```

| Code | Source | Default |
|---|---|---|
| `identity-string` | each `identity` entry, case-insensitive, in the PDF text and information dictionary; the finding names the entry index and the page or field, never the string | blocking when `anonymous` |
| `identity-unset` | `anonymous = true` with an empty `identity` | warning |
| `pdf-author-metadata` | a non-empty Author field in `pdfinfo` | blocking when `anonymous` |
| `acknowledgments-present` | an acknowledgment(s) or acknowledgement(s) heading line in the PDF | warning when `anonymous` |
| `identifying-link` | a link to a code, data or model hosting site whose path names an account, unless its host is in `allowHosts` | warning when `anonymous` |
| `page-size` | any page whose size differs from `pageSize` | blocking when set |
| `layout-override` | project `.tex` files without comments: negative `\vspace`, `\vskip`, `\hspace`, `\hskip`; `\geometry`; assignments to the text block, margin, column and float spacing lengths; `\linespread`, `\baselinestretch`, `\setstretch`; space-saving packages | warning, blocking with `layoutLock` |
| `locked-file-modified` | SHA-256 of each `lockedFiles` entry against the recorded hash | blocking with `layoutLock` |

Source findings carry file and line, PDF findings the page. Locked files are not scanned for `layout-override`. A layout change hidden behind a newly defined macro is not detected. These defaults apply when `[check] blocking` is not set; when it is, it lists every blocking code.

## Building

`atex build` copies the project into the container as a tar stream, runs latexmk there, and writes back only the PDF. Intermediates stay in a per-project cache volume, so an unchanged rebuild is fast; `--fresh` starts that cache over. A failed build leaves an existing PDF untouched. The last log, result and receipt go to `$XDG_STATE_HOME/atex/projects/<id>/last/` (default `~/.local/state`).

`atex log` prints that raw log followed by its diagnostics. `--json` gives `{v, diagnostics, counts, unparsed, log, raw}`, each diagnostic `{file, line, kind, code, message, context}` with `kind` one of `error`, `warning`, `info` and `code` one of `tex-error`, `missing-file`, `missing-package`, `undefined-reference`, `undefined-citation`, `duplicate-label`, `overfull-hbox`, `overfull-vbox`, `underfull-box`, `font-substitution`, `package-warning`, `rerun-needed`. Errors inside `\input` and `\include` files name the included file. Warning and error lines the parser cannot classify are kept verbatim under `unparsed` with a count.

## Beamer decks

A Beamer project builds the normal slides PDF by default. To build multiple PDFs in one run, list variants in `atex.toml`:

```toml
[[variants]]
name = "slides"

[[variants]]
name = "handout"

[[variants]]
name = "notes"

[slides]
maxFrames = 20
denseChars = 600
```

`handout` collapses overlays, and `notes` puts speaker notes on the right of each slide. Add `notes-only` to build only the note pages as a separate PDF. Custom variants can set `classOptions`. The runner applies these settings without editing sources. Beamer's notes-only mode produces page diagnostics and page renders.

`atex check` maps PDF page findings to frame numbers, checks an optional `maxFrames` limit, and warns when a page exceeds `denseChars` non-whitespace characters. The default density threshold is 600. The page-box check detects text crossing an edge. Inspect the slide contact sheet as well, since PDF text extraction can drop entirely clipped text.

`atex render --sheet` labels one final overlay per frame, up to 200 frames. `atex render --frames 7,12 --dpi 200` renders the selected frames with all their overlays, up to 20 PDF pages per call. Rendering uses the first configured variant, or the default slides PDF. Frame numbers in check findings and renders are one-based ordinals in that variant’s PDF order, including unnumbered frames. The printed Beamer counter can differ. Findings carry `frame` next to `page` when a map is available. Log diagnostics with an identifiable page carry those fields after a single mapped variant build. If a deck disables navigation, `--pages` and page contact sheets still work, and `--frames` reports a document error.

## Adopting an existing project

`atex adopt` reads a folder without running anything in it: it proposes the main file and engine, lists `\input`, `\include`, `\includegraphics` and bibliography references with any that are missing, local style files, external packages, a `latexmkrc` and its settings, and symlinks that leave the folder. The preview writes nothing and prints a fingerprint of the proposal. `--apply` writes only `atex.toml` (with `latexmkrc = false`, so a found latexmkrc never runs) and keeps an existing one; with `--confirm FINGERPRINT` it exits 2 when the proposal is no longer the one that was previewed. After a build it also lists project files the build never read. To check parity with an earlier PDF, build to a separate path and compare: `atex build --out atex-build`, then `atex compare <old>.pdf atex-build/<main>.pdf`.

`atex clean` lists TeX intermediates in the folder (the snapshot's intermediate patterns; never PDFs, `.bbl`, `.git` or symlinks) with a fingerprint over their paths, sizes and times. `--confirm FINGERPRINT` deletes them only when the list is unchanged since the preview, and exits 2 otherwise.

## Checks, page images and compare

`atex check` builds first, exactly like `atex build`: a successful build places the PDF before the checks run, so an exit 1 from a blocking finding leaves that new PDF in place, while a failed build changes nothing. It then reports findings `{code, severity, file, line, page, variant, message}` and exits 1 when a finding is blocking or the build fails, and 0 when only warnings remain. A tool output missing from the container reply is listed under `incomplete` and reported as a finding of each code it feeds, so it never passes as clean. The PDF tools run in the container; atex parses their raw output on the host.

| Code | Source | Default |
|---|---|---|
| `undefined-reference`, `undefined-citation`, `duplicate-label` | log | blocking |
| `page-limit` | `pdfinfo` and `maxPages`; with `bodyEndLabel`, the printed page of that label in the `.aux` | blocking, only when `maxPages` is set |
| `unknown-cite-key`, `unused-bib-entry` | `\cite` keys of the sources the build read against the `.bib` files and `\bibitem`s | blocking, warning |
| `missing-input` | the log (missing files and packages, `No file` for `\include`) and the `.fls` | blocking |
| `font-not-embedded`, `type3-font` | `pdffonts` | warning |
| `outside-page-box` | words from `pdftotext -bbox` that cross the page box | warning |
| `overfull-hbox` | log, boxes wider than `overfullPt` (default 5 pt) | warning |
| `chktex` | chktex, a curated subset of its warnings | warning |
| `frame-count` | Beamer navigation ranges and `[slides].maxFrames` | blocking when configured |
| `dense-frame` | extracted characters per Beamer PDF page, including any note text | warning |
| `dropped-sentence` | `atex ares build` only: a sentence of the Markdown that the PDF text lacks | warning |

`outside-page-box` sees text that an edge cuts: pdftotext drops glyphs lying wholly outside the page, so text placed entirely off the page does not show up there (an overfull box usually does).

`atex render` builds, then writes PNGs of a page range (default `1-3` at 110 dpi, at most 20 pages, 30 to 300 dpi) of the first variant to `$XDG_STATE_HOME/atex/projects/<id>/render/`, or to `--out DIR`, and prints their paths. `--sheet` adds a contact sheet. The PNGs are staged and renamed into place only when every requested page (and the sheet) came back; otherwise nothing is written. `atex compare` sends two PDFs to a throwaway container (no project cache), and reports page counts, per-page word similarity and the changed pages. With `--threshold X` it exits 1 when the page counts differ or a page falls below `X`.

The project root is the nearest directory with `atex.toml`, else the current directory. Every key is optional:

```toml
main = "paper.tex"          # else the only root .tex file with \documentclass
engine = "xelatex"          # else % !TEX program, then fontspec/xeCJK (xelatex) or \directlua (lualatex), else pdflatex
out = "build"               # a directory, or a .pdf path for a single output; default: beside main
date = "2026-01-01"         # build date (00:00 UTC); default: today
shellEscape = "restricted"  # or "unrestricted"; the container has no network either way
latexmkrc = false           # true lets the project's latexmkrc run

[[variants]]                # one PDF per variant: <main>-<name>.pdf
name = "handout"
classOptions = ["handout"]

[snapshot]
exclude = ["data/"]         # gitignore-style, like .atexignore
extra = [{ path = "../shared", as = "shared" }]  # on the TeX search path
maxBytes = 209715200        # 200 MiB
maxFiles = 5000

[check]
blocking = ["undefined-reference", "page-limit"]  # replaces the default blocking set; unknown codes are refused
maxPages = 8                # enables page-limit
bodyEndLabel = "body-end"   # count pages up to \label{body-end} only
overfullPt = 5
```

Never sent, whatever the rules say: `.git`, `.env*`, `*.pem`, `*.key`, `*.p12`, `*.pfx`, `id_rsa*`, `id_ecdsa*`, `id_ed25519*`, `.npmrc`, `.netrc`. Also left out by default: `node_modules`, LaTeX intermediates (`.bbl` is kept) and the output PDFs. A symlink leaving the project fails the build before any container starts, unless it leads into a folder declared as `[snapshot]` extra.

### Checks that could not run

`atex check --json` lists under `incomplete` what the checks could not use, and the console's Build panel shows the same list:

- `check/...`, `aux/...`: a tool output was missing or its tool failed. Run `atex check` again; if it repeats, run `atex env check`. A file over its size limit is also left out. For a `.txt` file the limit is 16 MiB: reduce the number of pages or fonts in the PDF, or for `check/....chktex.txt` correct the source lines that ChkTeX warns about most. For `check/....bbox.html`, the text boxes, it is 64 MiB: reduce the amount of text in the PDF. For an `aux/...` file it is 16 MiB: reduce the number of labels and references.
- `check/....chktex.txt`: when the message says that the tool exited 1, ChkTeX could not run; when it says that the file is unreadable, `.chktexrc` changes the output format (`-V`) or sends the output to a file (`-o`). Correct the project's `.chktexrc` in each case: remove `-V` and `-o` from its `CmdLine`, since atex sets the format itself. Image 2026.8 or later puts a mark before each line in atex's format, and output with an unmarked line is listed here. With an older image atex goes by the shape and text of the lines, and some project formats pass.
- `log/...`: the build's log was missing or over its size limit. Run `atex check` again; if it repeats, reduce what the document writes to its log. After a failed compile, fix that error first; a long error log is often its result.
- `deps/...`: the recorder file, which lists the files the build read, was missing or over its size limit. Run `atex check` again; if it repeats, reduce the number of files the document reads.
- `nav/...`: the deck wrote no usable Beamer navigation file, so pages have no frame numbers. Let Beamer write its `.nav` file.
- `float-placement`: the PDF gives no page for some or all figures and tables, or for the references to them, so their distance was not checked. Load `hyperref` so that references are links, or write each reference in full ("Figure 1 and Figure 2", not "Figure 1 and 2"). A link in a list of figures or tables is not a reference, and with `\ref*` a reference is no link. In a few cases, such as a rotated list, the build does not show which of the two a link is. A reference in a `.tex` file that the PDF does not use counts too. `atex floats --json` shows each one for the first PDF; to see another variant, put it first under `[[variants]]` and build again.
- A file of the project, or a bibliography in a `[snapshot]` extra folder (`ext/...`): it was unreadable or over 8 MiB, or it changed during the build. Make it a readable file below that size, or split it, and run the check again. A `[venue]` locked file that the build sent is compared whatever its size. While a `.tex` file is not read, no figure or table is reported as `float-unreferenced`. While a cited bibliography is not read, citation keys are not compared with the bibliography; one finding says so. The same holds when only the container can tell which file the build reads: several folders of an extra have the name, or the path goes into a folder and back (`x/../refs`). Name the file by its path from the main file's folder, such as `../ext/<as>/refs`.

### Executors and caches

Executor selection follows `atex build --executor NAME`, `ATEX_EXECUTOR`, the user config's `defaultExecutor`, then a running local Docker-compatible runtime or Apple `container`. Use `docker`, `podman`, `nerdctl`, or `container` to select a local runtime explicitly.

Add SSH executors to `$XDG_CONFIG_HOME/atex/config.toml` (default `~/.config/atex/config.toml`):

```toml
defaultExecutor = "compute"

[executors.compute]
type = "ssh"
host = "tex-builder"
cli = "docker"
```

`host` is an SSH config alias. The connection uses batch mode and the configured SSH credentials. `atex env pull` pulls the image into the first of `docker`, `podman` and `nerdctl` that is running. For another local runtime, pull `image.ref` from `atex manifest --json` with that runtime's own command, and check it with `atex executor check NAME`. Prepare the pinned image on the remote runtime, or pull it with Apple `container image pull` for a local Apple executor. `atex executor check compute` reports runtime version, image availability, volume driver, and network isolation. It exits 3 if the connection, runtime, or image is unavailable. Apple `container` needs support for `--network none`.

`atex cache list --executor compute` lists caches carrying the atex label. `atex cache prune --executor compute` removes unused labelled volumes. Both commands also accept the default selection. Older Docker caches receive no retroactive label and remain outside pruning. Builds on all executors hold the project lock and record `networkIsolated` in the receipt.

Builds are reproducible for a fixed `date`: a `--fresh` rebuild gives the same PDF bytes and receipt id. CI asserts this for pdfLaTeX and measured it for XeLaTeX (fontspec) and LuaLaTeX, identical on amd64 and arm64 with image `2026.2`.

Container limits come from `~/.config/atex/config.toml`:

```toml
[limits]
cpus = 2
memory = "4g"
pids = 512
```

## Agents (MCP)

`atex mcp` serves twelve tools over MCP stdio: `atex_build`, `atex_check`, `atex_render`, `atex_log`, `atex_compare`, `atex_pack`, `atex_new`, `atex_adopt`, `atex_clean`, `atex_notes`, `atex_env_check` and `atex_manifest`. A tool takes the options of its command as fields (`dir` is the project folder, by default the folder the server was started in), runs that command with `--json` and returns `{exit, result, message, truncated}`: the exit code, the command's JSON output, its error text (with `exit` 0, a warning), and every list (over 200 items) or string (over 32 KiB) that was cut. Unknown fields are refused. `atex_clean` deletes, and `atex_adopt` applies, only with the fingerprint a preview call returned. `atex_new` takes no `force`; replacing files in a non-empty folder stays `atex new --force` on the CLI. A command's output over 8 MiB, or a whole result over 768 KiB, comes back as `result: null` with one `truncated` row for the whole result, and an error text cut at 4 KiB is listed there as `message`; those limits and rows count UTF-8 bytes. `atex_render` returns the report with the PNG paths and the PNGs themselves as MCP image content after it, the pages in order and then the contact sheet, as many as fit in the 1 MiB result beside the JSON text; images left out for size are listed in `truncated` as `{path: "images", kept, total}` (ask for fewer pages or a lower `dpi`), and any without valid PNG bytes as `images.unavailable`. The images are the bytes the render wrote, never reread from their paths.

`atex setup claude` previews the MCP server entry for an agent and writes nothing. `--apply` adds the entry to the agent's own config file and stores a receipt under `$XDG_STATE_HOME/atex/setup/`; `--undo` restores what the receipt recorded and leaves an entry that was edited since. Agents: `claude`, `codex`, `kimi`, `pi`, `qwen`, `jcode`, and `agy` (run it inside the workspace, since that agent reads a project file). `all` covers the user-level ones and checks every config first: when one is refused it writes none. A refusal that only shows while writing (a held lock) stops the run there without undoing the agents already written; the report lists what was written, refused and not attempted, and running it again, or `--undo`, continues from there.

`atex manifest --json` prints the version, the commands, the tools, the format versions (`atexConfig`, `atexProtocol`, `atexReceipt`), the pinned image and the skill folders it ships (`"skills": ["skills/tex"]`, package-relative paths as the agent-suite tool manifest takes them) without a project or a container runtime. [docs/ahub.md](docs/ahub.md) shows a check script that makes `atex check` the exit gate of an agent-hub task.

## Float placement

`atex floats --json` maps figures and tables to their printed and PDF pages, source labels, source references and first reference page. Labels and references are searched in the project's `.tex` files, not in those of a `[snapshot]` extra. Comments and the text of `verbatim` do not count; `\label` and `\ref` in other environments that show their text, such as `lstlisting`, do. A percent sign in a URL is no comment when the URL is in braces on one line, without braces inside, or between `|`, `!` or `"`; elsewhere the rest of the line is not read. The search knows the usual ways to write these commands, not every one that TeX accepts: write `\begin{verbatim}` and `\ref*{...}` without a space or comment inside, `\end{verbatim}` without a space, and give a label used in `\cref` or `\Cref` no space at either end. It uses PDF links when available and otherwise searches the extracted page text. When hyperref's `destlabel` option gave a figure or table the name of its label as link target, it does not search the text, since an entry in a list of figures would count as a reference; without link data the method is then `unsupported`. When the link data or that target in it is missing, the PDF page is unknown, and `atex render --labels` asks for another selection. The report gives the method as `links`, `text` or `unsupported`. When placement is unsupported, `atex check` identifies it in `incomplete` and can still report unreferenced floats, missing expected labels, floats after the end of the body and pages with little text.

```toml
[floats]
expected = ["fig:overview", "tab:main"]
maxDistance = 1
minTextChars = 400
```

The `expected-float-missing` finding blocks by default when a declared label is missing. `float-unreferenced`, `float-far-from-reference`, `float-after-body` and `float-only-page` warn about references, distance, placement after `[check] bodyEndLabel` and pages with little extracted text. Float checks apply to papers.

Run `atex render --labels fig:overview,tab:main` for the pages with those floats. Select labels spanning at most 20 PDF pages per call. Run `atex render --sheet --floats` for a labelled contact sheet of up to 200 float tiles. The labelled sheet and PDF link extraction need image 2026.7 or later; on older images the map uses text search, or is `unsupported` when `destlabel` renamed the target of a figure or table. Image 2026.9 or later marks the links in a list of figures or tables; with an older one they count as references. In a row with `firstRefUnknown` the page of the first reference is not known: the PDF has a reference but an earlier link may be one too, or the links to the renamed target of the figure or table are not known, so there may be no reference.

## Submission bundles and watch

`atex pack --out ../paper-arxiv.tar.gz` builds the project, then puts into the archive exactly the project files the build read (from its recorder file; build outputs, unused files and `[snapshot] extra` folders stay out) plus the `.bbl` the build made, named after the main file. Paths are relative to the main file's folder, as arXiv builds from the submission root; a file read from above that folder fails with exit 1. Before writing, atex builds the bundle alone on a throwaway `/work` the way arXiv does (no BibTeX or Biber, no shell escape, no latexmkrc) and compares the page count and the extracted text of every page with the project build: any difference exits 1 and writes no archive; the verification log is `pack-verify.log` beside the build log. `--out` is required, must end in `.tar.gz` or `.tgz` and must not exist: atex never replaces a file there. Nothing else is written besides the PDF the build places. The archive holds the bytes the build was sent; a project file saved during the build fails with exit 1. A project with `[[variants]]` is refused, since arXiv builds the plain main file.

Warnings (exit 0) name what arXiv may reject: `texlive-year` (arXiv offers TeX Live 2025, the default, and 2023), `bbl-format` (a biblatex `.bbl` must be format 3.3 for 2025), `shell-escape` (minted and similar packages, or `shellEscape = "unrestricted"`), `hidden-path` (arXiv deletes names starting with a period) and `file-name` (spaces or non-ASCII). These rules were read from arXiv's help pages on 2026-12-05 (`src/pack/targets/arxiv.ts`). `atex pack` needs image 2026.6 or later.

`atex watch` builds, then rebuilds once after each burst of changes (300 ms quiet) to the files the snapshot sends, until Ctrl-C. It rereads `atex.toml` and `.atexignore` on every rescan. The PDF it writes starts no build. With `--json` it prints one build result per line. It is not an MCP tool.

## Agent skill

`skills/tex/` is a skill that drives the CLI alone: an agent with `atex` and a container runtime, and no MCP server, follows its core loop (`atex check`, fix by file and line, `atex render`, `atex compare` after a repair). `SKILL.md` stays under 100 lines and points to `references/` for papers, slides, adoption, every check code, exit codes and the family workflows. It never tells an agent to install TeX or a container runtime.

`atex skill export --install claude` links the skill into that agent's skill root (`claude`, `codex`, `kimi`, `pi`, `qwen`, `jcode`, and `agy` from its workspace), pointing at the tree in the installed package so it follows upgrades, with a receipt under `$XDG_STATE_HOME/atex/skills/`. It replaces only its own link and refuses a folder, file or link of the same name that atex did not create (exit 2). `atex setup AGENT` previews, applies and undoes the link beside the MCP entry. `atex skill export --out DIR` copies the tree with a `skill.json` (name, version) into a new folder. `atex skill status` reports `current`, `suite`, `outdated`, `absent` or `foreign` per agent. `suite` is a link agent-suite made into its active atex package (no atex receipt, resolved under `$AGENT_SUITE_HOME`, else `$AGENTHUB_HOME/suite`, else `~/.agenthub/suite`); a suite link of another version reports `outdated` with the repair `asuite sync --tools atex --apply`, and atex never replaces or removes it (`atex setup` reports it `unchanged`). `bun scripts/check-skill.ts` (part of `bun run check`) fails when the skill names a command, flag or check code the CLI does not have.

## agent-console

`atex setup console --apply` registers the plugin with agent-console (`$AGENTHUB_HOME/console/plugins/atex.json`, default `~/.agenthub`); `--undo` removes a registration of this install, and a file of another tool is refused. After upgrading atex, run `atex setup console --apply` again and restart the console: until then it may keep running the old plugin or refuse the changed one. `atex console add` records the project and the paths the plugin can read in `$XDG_CONFIG_HOME/atex/console.json`. Run it again after changing the project output or state location. The plugin reads the state directory and the declared output PDFs of listed projects:

- Projects: last build status, page count and receipt. Build: the findings of the last `atex check` (marked when an earlier build's) and the build log diagnostics. PDF: the output PDF. Pages: the PNGs `atex render` last wrote, as a page review.
- Rebuild and check, and Render pages, go through the console's confirm flow and start `atex check` or `atex render` in the project as a separate process, which takes the project lock like any build.
- On the Pages panel a person marks a region of a page and writes a note. atex stores it in the state directory with the page, the rectangle, the text under it (from the last check's word boxes) and the PDF's SHA-256. `atex notes list --json` (MCP `atex_notes`) returns them; a note written against an earlier build is `stale: true` and shown unplaced in the console, never dropped. `atex notes resolve ID` closes one. A note is tied to the PDF its page images were rendered from (`atex render` records it in the render folder), and its text comes from that PDF's word boxes only. A project keeps at most 500 notes: the oldest resolved one makes room, and with none resolved a new note is refused.

## ares studies

`atex ares build STUDY --out FILE.pdf` typesets what `ares paper build` committed in an agent-research study. It reads `paper/build/manuscript.md`, `paper/build/evidence.json`, `refs/references.bib`, the figures the manuscript references under `paper/`, and optional metadata in `paper/atex.toml` (`template`, `title`, `authors`, `abstract`). It never writes inside the study unless `--out` points there.

- Stale inputs are refused with exit 1 before anything runs: the manuscript and evidence hashes must equal the last `paper.built` event in `ledger.jsonl`, and `paper/manuscript.md` must still match the evidence. Rebuild with `ares paper check` and `ares paper build`. An evidence format or ledger event version newer than atex reads exits 3.
- pandoc converts the Markdown in the container (natbib citations). A cited key missing from `refs/references.bib` fails with `unknown-cite-key` before the LaTeX build.
- Templates: `article` (numeric citations) and `acmart` (sigconf, `nonacm`). The LaTeX is generated in the state directory, then built and checked as `atex check` does, without `chktex` and `unused-bib-entry`. Every Markdown sentence is looked up in the PDF text; a missing one is reported as `dropped-sentence`.
- When no finding blocks, atex writes `ares/<id>/render-receipt.json` (renderReceipt v1) in the state directory and prints the `ares paper render record` command that stores the PDF and receipt in the study.
- Limits: pandoc writes tables as `longtable`, which LaTeX refuses in two-column `acmart`; use a raw LaTeX table there. Raw LaTeX blocks pass through unchanged. Not yet on the Apple container executor.

## Environment image

`image/` holds the image: TeX Live scheme-full with latexmk, biber, Noto CJK, poppler-utils, qpdf, pandoc and ImageMagick, plus the in-container runner `atex-run`. It is built for `linux/amd64` and `linux/arm64` and published as `ghcr.io/staixbwlb/agent-tex:<TeX Live year>.<build>`; each atex release pins one digest in `src/image.ts`. Licenses: `image/LICENSES.md`.

Fixtures run inside the image with no network, a read-only root, a non-root user and no capabilities:

```sh
docker build -t atex:test image && python3 image/test-fixtures.py atex:test
```

## License

MIT, STAIx Inc.
