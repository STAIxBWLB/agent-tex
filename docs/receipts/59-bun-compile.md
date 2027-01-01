# Receipt: a `bun compile` (AOT) atex executable against the JIT entry (#59, T1 to T3)

Measurement only. No change to `src/`, `bin/` or the package. The compiled executable was built in a temporary stage
outside the package, moved out of its build tree, and deleted after the run. It was never committed or published.

- Source: `8b17a21` (agent-tex 0.4.4, Bun pin 1.5.0). The measured tree is `80627ce`, which adds only
  `scripts/aot-measure.ts` and this receipt to it.
- Bun 1.5.0 for both variants. JIT is `bun bin/atex.js`, the shebang's command. AOT is
  `bun compile bin/atex.js --asset templates --asset skills/tex --asset package.json`.
- Fixture: a synthetic project folder per variant, with its own empty HOME, AGENTHUB_HOME and XDG directories. PATH
  holds one empty folder, so no container runtime can be found.
- Reproduce: `bun scripts/aot-measure.ts --runs 15 --warmup 2 --out FILE.json`. In a copy without `.git`, set
  `ATEX_MEASURE_COMMIT` to the commit it holds.

## T1: `bun check --aot bin/atex.js` (AC1)

Exit 0, no type errors in 76 files:

```text
src/check/run.ts(288,31): warning TS100058: the pattern of this regular expression isn't a constant, so it may be compiled when the program runs
src/floats/map.ts(58,49): warning TS100058: the pattern of this regular expression isn't a constant, so it may be compiled when the program runs
src/floats/map.ts(58,123): warning TS100058: the pattern of this regular expression isn't a constant, so it may be compiled when the program runs
src/floats/map.ts(61,71): warning TS100058: the pattern of this regular expression isn't a constant, so it may be compiled when the program runs
src/templates.ts(56,23): warning TS100098: This reads "templates", but the executable has no file at that path. Embed it with --asset templates
src/templates.ts(163,22): warning TS100098: This reads "templates", but the executable has no file at that path. Embed it with --asset templates
src/templates.ts(179,50): warning TS100098: This reads "templates", but the executable has no file at that path. Embed it with --asset templates
             note  2 regular expressions in @staix/mcp-stdio are compiled at run time (--explain lists them)
✓ No type errors in 76 files, 10,807 lines, 20.8k lines/s
```

| finding | class |
|---|---|
| TS100058 `src/check/run.ts:288`, `src/floats/map.ts:58` (twice) and `:61`: RegExp built from run-time text | fixable in source, but optional. The program compiles and runs; only these patterns are compiled at run time. |
| 2 run-time RegExps in `@staix/mcp-stdio` | not in this repository. Compiles and runs. |
| TS100098 `src/templates.ts:56,163,179`: reads `templates` | needs a build flag: `--asset templates` |

Nothing blocks compilation, and nothing needs `--aot-allow-code-from-disk` to compile.

The checker does not report the reads of `skills/tex` and `package.json`. They also need `--asset` (see T2).

## T2: source assumptions in a moved executable (AC2)

| item | outcome |
|---|---|
| `src/templates.ts` reads `templates/` | **Works with `--asset templates`.** Without it, `template list` and `new` exit 3 (ENOENT). |
| `src/setup.ts:54` finds `skills/tex`: `skill export --out`, `skill status` | **Works with `--asset skills/tex`.** Without it, `skill export --out` exits 3 and `skill status` exits 1 with an unhandled ENOENT. |
| `src/setup.ts` reads `package.json` two levels above `skills/tex` for the skill's version | **Works with `--asset package.json`.** Checked later, for #60, with a build that has the other two assets only: `skill status` and `skill export --out` still exit 0, but the skill's `version` and `cli` are null. `--version` is right without it. |
| `src/setup.ts:54` finds `skills/tex`: `skill export --install`, `setup <host> --apply` | **Needs a code change.** With the flag they exit 0, but the host's skill folder becomes a link to `/$bunfs/root/skills/tex`, a path that exists only inside the running executable. The change, described but not made: refuse the link from a compiled build and name an on-disk install, or write the files instead of a link. |
| `src/setup.ts:151` registers the MCP server as `bun <package>/bin/atex.js mcp` | **Needs a code change.** The entry becomes `bun /$bunfs/root/bin/atex.js mcp`, which no host can start. The change: register the executable itself with `mcp`. |
| `src/console/command.ts:31` resolves `plugin.ts` from disk | **Needs a code change.** `setup console` exits 3 (ENOENT while inspecting the plugin) and writes nothing. The console imports the plugin as a file, so the change is to register it from an on-disk install, or to refuse from a compiled build. |
| `src/console/plugin.ts:18` starts `process.execPath` with the `bin/atex.js` path | **Covered by the row above; not exercised.** The console loads the plugin from a file under its own Bun, so a plugin registered from an on-disk install keeps working unchanged. A compiled build cannot register its embedded copy, so this code is never reached from there. |

## T3: timings (AC3)

Each platform has 15 timed runs per op and variant after 2 warm-ups, variants interleaved, with the fixture as the
working directory. `new` creates a paper from the `article` template. MCP runs are cold starts over stdio. RSS is in
MiB (2^20 bytes) and the executable size in MB (10^6 bytes).

### macOS arm64 (18 CPUs)

Executable 64.4 MB, built in 0.8 s. Other work was running on this machine (load average about 10), which widens
p95. Earlier runs, two of them with a previous version of the script, met the same gates.

| op | JIT p50 / p95 wall ms | AOT p50 / p95 wall ms | JIT p50 CPU ms | AOT p50 CPU ms | JIT peak RSS MiB | AOT peak RSS MiB | p50 wall change | >=25% lower |
|---|---|---|---|---|---|---|---|---|
| `--version` | 60.8 / 66.7 | 11.5 / 13.1 | 68.1 | 9.3 | 44.8 | 20.1 | -81% | met |
| `--help` | 62.9 / 69.8 | 13.0 / 14.6 | 71.2 | 10.8 | 50.8 | 21.7 | -79% | not gated |
| `manifest` | 61.1 / 112.1 | 11.8 / 113.3 | 69.1 | 10.0 | 46.7 | 20.7 | -81% | met |
| `new` | 64.1 / 72.3 | 15.5 / 18.1 | 71.5 | 12.9 | 46.8 | 22.3 | -76% | not gated |

| MCP over stdio | JIT p50 / p95 | AOT p50 / p95 |
|---|---|---|
| start to `tools/list` ms | 61.0 / 79.8 | 11.1 / 12.9 |
| idle RSS MiB (300 ms after `tools/list`) | 47.9 / 49.2 | 21.9 / 21.9 |
| one call (`atex_manifest`) ms | 1.0 / 1.1 | 0.4 / 0.6 |
| peak RSS MiB over the session | 48.6 / 50.0 | 22.8 / 22.8 |

MCP start to `tools/list` p50 change -82%: met.

### Linux x64 (224 CPUs, kernel 6.8, remote container)

Executable 81.3 MB, built in 0.6 s. Peak RSS of the CLI calls is about the same in both variants here.

| op | JIT p50 / p95 wall ms | AOT p50 / p95 wall ms | JIT p50 CPU ms | AOT p50 CPU ms | JIT peak RSS MiB | AOT peak RSS MiB | p50 wall change | >=25% lower |
|---|---|---|---|---|---|---|---|---|
| `--version` | 26.2 / 27.0 | 8.3 / 10.4 | 34.2 | 7.8 | 24.5 | 24.5 | -68% | met |
| `--help` | 29.5 / 30.6 | 9.1 / 10.0 | 40.3 | 8.9 | 28.0 | 26.3 | -69% | not gated |
| `manifest` | 26.7 / 27.5 | 8.4 / 8.6 | 34.6 | 8.1 | 24.5 | 24.5 | -69% | met |
| `new` | 29.2 / 30.4 | 9.8 / 11.2 | 37.3 | 9.3 | 24.5 | 26.3 | -66% | not gated |

| MCP over stdio | JIT p50 / p95 | AOT p50 / p95 |
|---|---|---|
| start to `tools/list` ms | 30.4 / 32.3 | 8.2 / 8.9 |
| idle RSS MiB (300 ms after `tools/list`) | 31.5 / 33.4 | 27.5 / 27.6 |
| one call (`atex_manifest`) ms | 1.8 / 2.1 | 0.9 / 1.9 |
| peak RSS MiB up to the last reply | 31.9 / 34.1 | 27.9 / 27.9 |

MCP start to `tools/list` p50 change -73%: met.

## Equivalence (AC4)

Each call compares JIT against AOT on exit status, stdout and stderr with paths and times masked, and the files written
in the fixture. The results are the same on both platforms.

- Same: `--version`, `--help`, `manifest`, `manifest --json`, `template list`, `template show` (two forms), `new` (three
  templates), `guidelines`, `adopt`, `clean`, `log`, `notes list`, `env check`, `build`, `console add`, `console list`,
  `skill status` (before an install) and `skill export --out`.
- Same over MCP: the whole masked session, the tool list, and one result for each of the 12 tools.
- Every timed call matched its variant's first run and the other variant.
- Different: `skill export --install claude` and the `skill status` after it, `setup claude` (preview, `--apply` and
  `--undo`), and `setup console` (preview and `--apply`; exit 0 vs 3). The causes are in T2. None of these calls is timed.

Limits: no container runtime was available, so `env check`, `build` and the container-backed MCP tools were compared only
at their refusal. This receipt does not show a compiled build running a container.

## Gate (AC5)

Proposed threshold: p50 wall at least 25% lower.

| op | macOS arm64 | Linux x64 |
|---|---|---|
| `--version` | met (-81%) | met (-68%) |
| `manifest` | met (-81%) | met (-69%) |
| MCP start to `tools/list` | met (-82%) | met (-73%) |

Equivalence, the other part of the gate, holds for every timed call on both platforms. It does not hold for the setup and
skill-install calls listed above.
