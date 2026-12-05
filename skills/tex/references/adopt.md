# Adopting an existing project

1. Run `atex adopt --json` in the folder. It writes nothing. Read the proposed `main` and `engine`, the missing inputs, the local style files and any `latexmkrc`.
2. Show the proposal to the person when the main file or engine is a guess or inputs are missing.
3. Run `atex adopt --apply --confirm FINGERPRINT` with the fingerprint from step 1. It writes only `atex.toml` and sets `latexmkrc = false`. Exit 2 means the folder changed since the preview: run step 1 again.
4. Run `atex check --json` and fix what it finds (core loop in `SKILL.md`).
5. When an earlier PDF exists, build to a separate path and compare: `atex build --out atex-build`, then `atex compare <old>.pdf atex-build/<main>.pdf`. Report changed pages instead of hiding them.
6. Stray intermediates in the folder: `atex clean` lists them; delete only with `atex clean --confirm FINGERPRINT`.
- Never set `latexmkrc = true` unless the person asked for it: it runs the project's latexmkrc in the container.
- A symlink that leaves the project fails the build. Copy the file into the project or add its folder to `[snapshot] extra`.
