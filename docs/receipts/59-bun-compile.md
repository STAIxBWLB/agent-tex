# Receipt: a `bun compile` (AOT) atex executable against the JIT entry (#59, T1 to T3)

Measurement only. No change to `src/`, `bin/` or the package. The compiled executable was built in a temporary stage
outside the package, moved out of its build tree, and deleted after the run. It was never committed or published.

- Source: `8b17a21` (agent-tex 0.4.4, Bun pin 1.5.0). The measured tree is `d20f806`, which is that commit plus
  `scripts/aot-measure.ts`.
- Bun 1.5.0 for both variants. JIT is `bun bin/atex.js`, the shebang's command. AOT is
  `bun compile bin/atex.js --asset templates --asset skills/tex --asset package.json`.
- Fixture: a synthetic project folder per variant, with its own empty HOME, AGENTHUB_HOME and XDG directories. PATH is
  `/usr/bin:/bin`, so no container runtime is found.
- Reproduce: `bun scripts/aot-measure.ts --runs 15 --warmup 2 --out FILE.json`.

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
| `src/setup.ts:54` finds `skills/tex`: `skill export --install`, `setup <host> --apply` | **Needs a code change.** With the flag they exit 0, but the host's skill folder becomes a link to `/$bunfs/root/skills/tex`, a path that exists only inside the running executable. The change, described but not made: refuse the link from a compiled build and name an on-disk install, or write the files instead of a link. |
| `src/setup.ts:151` registers the MCP server as `bun <package>/bin/atex.js mcp` | **Needs a code change.** The entry becomes `bun /$bunfs/root/bin/atex.js mcp`, which no host can start. The change: register the executable itself with `mcp`. |
| `src/console/command.ts:31` resolves `plugin.ts` from disk | **Needs a code change.** `setup console` exits 3 (ENOENT while inspecting the plugin) and writes nothing. The console imports the plugin as a file, so the change is to register it from an on-disk install, or to refuse from a compiled build. |
| `src/console/plugin.ts:18` starts `process.execPath` with the `bin/atex.js` path | **Covered by the row above; not exercised.** The console loads the plugin from a file under its own Bun, so a plugin registered from an on-disk install keeps working unchanged. A compiled build cannot register its embedded copy, so this code is never reached from there. |

## T3: timings (AC3)

Each platform has 15 timed runs per op and variant after 2 warm-ups, variants interleaved, with the fixture as the
working directory. `new` creates a paper from the `article` template. MCP runs are cold starts over stdio. RSS is in
MiB (2^20 bytes) and the executable size in MB (10^6 bytes).

### macOS arm64 (18 CPUs)

Executable 64.4 MB, built in 0.9 s. Other work was running on this machine (load average about 12 to 13), which widens
p95. An earlier run was discarded because other commands ran during it; its gate results were the same.

| op | JIT p50 / p95 wall ms | AOT p50 / p95 wall ms | JIT p50 CPU ms | AOT p50 CPU ms | JIT peak RSS MiB | AOT peak RSS MiB | p50 wall change | >=25% lower |
|---|---|---|---|---|---|---|---|---|
| `--version` | 60.8 / 74.1 | 11.2 / 17.5 | 68.5 | 9.1 | 45.1 | 20.1 | -82% | met |
| `--help` | 61.7 / 75.6 | 12.8 / 15.1 | 69.7 | 10.5 | 49.3 | 21.7 | -79% | not gated |
| `manifest` | 57.5 / 80.8 | 11.1 / 12.6 | 64.5 | 9.0 | 45.6 | 20.6 | -81% | met |
| `new` | 63.8 / 70.3 | 20.5 / 25.4 | 70.0 | 12.6 | 45.9 | 22.3 | -68% | not gated |

| MCP over stdio | JIT p50 / p95 | AOT p50 / p95 |
|---|---|---|
| start to `tools/list` ms | 56.7 / 96.4 | 10.3 / 11.7 |
| idle RSS MiB (300 ms after `tools/list`) | 47.4 / 48.8 | 21.9 / 21.9 |
| one call (`atex_manifest`) ms | 0.9 / 1.0 | 0.3 / 0.5 |
| peak RSS MiB over the session | 48.1 / 49.5 | 22.8 / 22.8 |

MCP start to `tools/list` p50 change -82%: met.

### Linux x64 (224 CPUs, kernel 6.8, remote container)

Executable 81.3 MB, built in 0.6 s. Peak RSS of `--version` is higher in the compiled build here.

| op | JIT p50 / p95 wall ms | AOT p50 / p95 wall ms | JIT p50 CPU ms | AOT p50 CPU ms | JIT peak RSS MiB | AOT peak RSS MiB | p50 wall change | >=25% lower |
|---|---|---|---|---|---|---|---|---|
| `--version` | 25.2 / 26.1 | 6.5 / 8.2 | 32.8 | 6.2 | 21.0 | 24.5 | -74% | met |
| `--help` | 28.8 / 30.2 | 7.4 / 9.1 | 38.8 | 7.0 | 28.0 | 26.3 | -74% | not gated |
| `manifest` | 25.9 / 27.5 | 6.6 / 8.5 | 33.6 | 6.3 | 26.3 | 24.5 | -75% | met |
| `new` | 28.6 / 30.3 | 8.6 / 10.0 | 35.8 | 8.3 | 24.5 | 26.3 | -70% | not gated |

| MCP over stdio | JIT p50 / p95 | AOT p50 / p95 |
|---|---|---|
| start to `tools/list` ms | 30.3 / 31.0 | 7.6 / 9.5 |
| idle RSS MiB (300 ms after `tools/list`) | 31.1 / 33.5 | 27.6 / 27.6 |
| one call (`atex_manifest`) ms | 1.7 / 1.9 | 0.8 / 1.1 |
| peak RSS MiB over the session | 31.8 / 34.0 | 27.9 / 28.0 |

MCP start to `tools/list` p50 change -75%: met.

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
| `--version` | met (-82%) | met (-74%) |
| `manifest` | met (-81%) | met (-75%) |
| MCP start to `tools/list` | met (-82%) | met (-75%) |

Equivalence, the other part of the gate, holds for every timed call on both platforms. It does not hold for the setup and
skill-install calls listed above.
