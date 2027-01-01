// Measure a `bun compile` (AOT) atex executable against the JIT entry (#59), or check the release build against it (#60).
//
// The compiled stage is built under a temporary directory outside the package, moved away from its build tree, and
// removed at the end unless --keep-stage is given. Nothing here is committed, published or reachable from `files`.
// Every call runs against a synthetic fixture project with its own HOME, AGENTHUB_HOME and XDG directories, and a PATH
// that holds one empty directory, so no real state, host config, network or container runtime is touched.
//
//   bun scripts/aot-measure.ts [--runs N] [--warmup N] [--out FILE.json] [--keep-stage]
//   bun scripts/aot-measure.ts --check
//
// Prints the receipt tables as Markdown on stdout; --out also writes the raw samples as JSON.
// --check takes no measurement: it runs every call once on both, prints each result and exits 1 on any difference that is
// not one of the refusals a compiled build must give.
import { spawn, spawnSync } from "bun";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, realpathSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, renameSync,
  rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { arch, cpus, platform, release, tmpdir } from "node:os";
import { join, resolve } from "node:path";

const argv = process.argv.slice(2);
const CHECK = argv.includes("--check");
if (CHECK && argv.length !== 1) throw new Error("--check runs alone, without measurement options");
const KNOWN = new Set(["--runs", "--warmup", "--out", "--keep-stage", "--check"]);
for (const [at, arg] of argv.entries()) {
  const value = at > 0 && ["--runs", "--warmup", "--out"].includes(argv[at - 1]!);
  if (!value && !KNOWN.has(arg)) throw new Error(`unknown argument ${arg}`);
}
for (const name of KNOWN) if (argv.filter(arg => arg === name).length > 1) throw new Error(`${name} is given more than once`);
const flag = (name: string, fallback: string) => {
  const at = argv.indexOf(name);
  if (at < 0) return fallback;
  const value = argv[at + 1];
  if (value === undefined || value.startsWith("--") || value.trim() === "") throw new Error(`${name} needs a non-empty value`);
  return value;
};
const integer = (text: string) => /^\d+$/.test(text) ? Number(text) : Number.NaN;
const RUNS = integer(flag("--runs", "15")), WARMUP = integer(flag("--warmup", "2"));
if (!Number.isSafeInteger(RUNS) || RUNS < 1 || !Number.isSafeInteger(WARMUP) || WARMUP < 0) {
  throw new Error("--runs takes a positive integer and --warmup a non-negative integer");
}
const OUT = argv.includes("--out") ? resolve(flag("--out", "")) : undefined;
const KEEP = argv.includes("--keep-stage");
const ROOT = resolve(import.meta.dir, "..");
// --verify: without it git prints the unresolved name "HEAD" when there is no commit.
const commit = process.env.ATEX_MEASURE_COMMIT?.trim() || spawnSync(["git", "rev-parse", "--verify", "HEAD^{commit}"], { cwd: ROOT, stderr: "ignore" }).stdout.toString().trim();
if (!CHECK && !commit) throw new Error("no commit to name in the receipt: in a copy without .git, set ATEX_MEASURE_COMMIT");
const BUN = process.execPath;
/** Limits on one atex call: a call that hangs or floods its output fails the run instead of stalling it. */
const CALL_MS = 60_000, CALL_BYTES = 16 << 20;
/** The gate of issue #59 is stated for at least 15 runs after warm-up; a shorter run reports no verdict. */
const GATED = RUNS >= 15 && WARMUP >= 1;
// Files read at run time must be embedded; `bare` is the same build without them, for the source-assumption table only.
const ASSETS = ["--asset", "templates", "--asset", "skills/tex", "--asset", "package.json"];

type Timed = "jit" | "aot";
type Variant = Timed | "bare";
const VARIANTS: readonly Timed[] = ["jit", "aot"];
// The stage must sit outside the package, so an executable or fixture can never land under `files`.
const tempRoot = realpathSync(tmpdir());
if (tempRoot === realpathSync(ROOT) || tempRoot.startsWith(realpathSync(ROOT) + "/")) {
  throw new Error(`TMPDIR (${tempRoot}) is inside the package; point TMPDIR outside ${ROOT} and run again`);
}
const stage = mkdtempSync(join(tempRoot, "atex-aot-stage-"));
// The stage holds the executable and fixtures: removed on every exit, a failed one included, unless --keep-stage.
process.on("exit", () => {
  if (KEEP) console.error(`stage kept at ${stage}`);
  else rmSync(stage, { recursive: true, force: true });
});
// Bun runs no exit listener when a signal ends the process.
process.on("SIGINT", () => process.exit(130));
process.on("SIGTERM", () => process.exit(143));

function sh(command: string[], cwd: string, env: Record<string, string> = process.env as Record<string, string>) {
  const result = spawnSync(command, { cwd, env, stdout: "pipe", stderr: "pipe" });
  return { status: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() };
}
// T1: what `bun check --aot` says about the entry point.
const check = sh([BUN, "check", "--aot", "--no-pretty", "bin/atex.js"], ROOT);
if (CHECK && check.status !== 0) throw new Error(`bun check --aot failed:\n${check.stdout}\n${check.stderr}`);

// T2: build in the stage, then move the executable away from the build tree.
const buildDir = join(stage, "build"), runDir = join(stage, "run");
mkdirSync(buildDir); mkdirSync(runDir);
function compile(name: string, flags: string[]) {
  const start = performance.now();
  const result = sh([BUN, "compile", "bin/atex.js", ...flags, "--outfile", join(buildDir, name)], ROOT);
  const ms = performance.now() - start;
  if (result.status !== 0) throw new Error(`bun compile failed:\n${result.stdout}\n${result.stderr}`);
  renameSync(join(buildDir, name), join(runDir, name));
  return { ms, output: result.stdout + result.stderr };
}
const build = compile("atex", ASSETS), bareBuild = CHECK ? undefined : compile("atex-bare", []);
rmSync(buildDir, { recursive: true, force: true });
const exe = join(runDir, "atex");
const exeBytes = statSync(exe).size;

function command(variant: Variant): string[] {
  return variant === "jit" ? [BUN, join(ROOT, "bin", "atex.js")] : [variant === "aot" ? exe : join(runDir, "atex-bare")];
}

interface Fixture { root: string; repo: string; env: Record<string, string> }

// One fixture per variant, built identically, so the files a call writes can be compared after masking the root.
function fixture(variant: Variant): Fixture {
  const root = join(stage, `fx-${variant}`);
  const repo = join(root, "repo"), home = join(root, "home"), tmp = join(root, "tmp"), bin = join(root, "bin");
  for (const dir of [join(repo, "legacy"), home, tmp, bin, join(home, ".claude")]) mkdirSync(dir, { recursive: true });
  const env: Record<string, string> = {
    HOME: home, TMPDIR: tmp, PATH: bin, LANG: "C", NO_COLOR: "1",
    AGENTHUB_HOME: join(root, "hub"), AGENT_SUITE_HOME: join(root, "suite"),
    XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state"),
    CLAUDE_CONFIG_DIR: "", CODEX_HOME: "", KIMI_CODE_HOME: "", PI_CODING_AGENT_DIR: "", QWEN_HOME: "", JCODE_HOME: "",
  };
  writeFileSync(join(repo, "atex.toml"), 'main = "main.tex"\nengine = "pdflatex"\n');
  for (const dir of [repo, join(repo, "legacy")]) {
    writeFileSync(join(dir, "main.tex"), "\\documentclass{article}\n\\begin{document}\nFixture.\n\\end{document}\n");
  }
  const aux = join(repo, "legacy", "main.aux");
  writeFileSync(aux, "\\relax\n");
  // `atex clean` fingerprints the modification time.
  utimesSync(aux, 1_767_225_600, 1_767_225_600);
  if (CHECK) mkdirSync(join(home, ".codex", "skills", "tex"), { recursive: true });
  return { root, repo, env };
}

// Masking covers paths and times only: the fixture root, the stage, both entry paths, temp names, timestamps,
// today's date (`atex new` writes it) and durations. Bun's embedded root (/$bunfs) stays visible on purpose.
function mask(text: string, fx: Fixture): string {
  return text
    .split(fx.root).join("<FX>")
    .split(stage).join("<STAGE>")
    .split(ROOT).join("<ROOT>")
    .split(BUN).join("<BUN>")
    .replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z/g, "<TIME>")
    .split(new Date().toISOString().slice(0, 10)).join("<DATE>")
    .replace(/atex-[a-z-]+-[A-Za-z0-9]{6}\b/g, "<TMPNAME>")
    .replace(/\b\d+(?:\.\d+)? ?(?:ms|s)\b/g, "<DUR>");
}

// Files written: every regular file and symlink under the fixture root, keyed by masked path, valued by masked hash.
function snapshot(fx: Fixture): Map<string, string> {
  const files = new Map<string, string>();
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir)) {
      const path = join(dir, entry);
      // Bun's runtime transpiler cache (written by the JIT entry under HOME) is not atex output.
      if (/\/(?:Library\/Caches\/bun|\.cache\/bun|\.bun\/install\/cache)$/.test(path)) continue;
      const info = lstatSync(path);
      if (info.isDirectory()) walk(path);
      else if (info.isSymbolicLink()) files.set(mask(path, fx), "link:" + mask(readlinkSync(path), fx));
      else {
        const body = info.size > 4 * 1024 * 1024 ? `size:${info.size}` : mask(readFileSync(path, "utf8"), fx);
        files.set(mask(path, fx), createHash("sha256").update(body).digest("hex").slice(0, 16));
      }
    }
  };
  walk(fx.root);
  return files;
}
function changes(before: Map<string, string>, after: Map<string, string>): string[] {
  const out: string[] = [];
  for (const [path, hash] of after) if (before.get(path) !== hash) out.push(`${path}=${hash}`);
  for (const path of before.keys()) if (!after.has(path)) out.push(`${path}=removed`);
  return out.sort();
}

interface Sample { wallMs: number; cpuMs: number; rssMb: number }
interface Observation { status: number | null; stdout: string; stderr: string; written: string[] }

function maxRssMb(bytesOrKb: bigint | number): number {
  // Bun reports maxRSS in bytes on every platform.
  return Number(bytesOrKb) / (1024 * 1024);
}

// Each CLI call runs under a fresh probe process that starts it once and reports its wall time, CPU and peak RSS. On
// Linux, Bun's per-child maxRSS is the high-water mark of every child the parent has waited for, so measuring from this
// long-lived process would report the largest call so far. The probe's own start is outside the timed span.
const probe = join(stage, "probe.ts");
writeFileSync(probe, `
const { cmd, cwd, env } = JSON.parse(await Bun.stdin.text());
const start = performance.now();
const result = Bun.spawnSync(cmd, { cwd, env, stdout: "pipe", stderr: "pipe", timeout: ${CALL_MS}, maxBuffer: ${CALL_BYTES} });
const wallMs = performance.now() - start;
if (result.exitedDueToTimeout || result.exitedDueToMaxBuffer || result.exitCode === null) {
  throw new Error("the call hung, printed too much or was killed: " + cmd.join(" "));
}
const usage = result.resourceUsage;
process.stdout.write(JSON.stringify({ wallMs, cpuMs: Number(usage.cpuTime.user + usage.cpuTime.system) / 1000,
  rssMb: Number(usage.maxRSS) / (1024 * 1024), status: result.exitCode,
  stdout: result.stdout.toString("base64"), stderr: result.stderr.toString("base64") }));
`);

function runCli(fx: Fixture, variant: Variant, args: string[], watch = false): { sample: Sample; obs: Observation } {
  const before = watch ? snapshot(fx) : undefined;
  const result = spawnSync([BUN, "--no-env-file", probe], { cwd: stage, env: process.env, stdout: "pipe", stderr: "pipe",
    stdin: Buffer.from(JSON.stringify({ cmd: [...command(variant), ...args], cwd: fx.repo, env: fx.env })) });
  if (result.exitCode !== 0) throw new Error(`probe failed: ${result.stderr.toString()}`);
  const report = JSON.parse(result.stdout.toString()) as Sample & { status: number | null; stdout: string; stderr: string };
  const text = (value: string) => mask(Buffer.from(value, "base64").toString("utf8"), fx);
  return {
    sample: { wallMs: report.wallMs, cpuMs: report.cpuMs, rssMb: report.rssMb },
    obs: { status: report.status, stdout: text(report.stdout), stderr: text(report.stderr),
      written: before ? changes(before, snapshot(fx)) : [] },
  };
}

// Linux exposes a live process's high-water RSS; elsewhere the parent's per-child figure is used.
function highWaterMb(pid: number): number | undefined {
  try {
    const line = readFileSync(`/proc/${pid}/status`, "utf8").split("\n").find(row => row.startsWith("VmHWM:"));
    return line === undefined ? undefined : Number(line.replace(/\D+/g, "")) / 1024;
  } catch { return undefined; }
}

function peak(hwm: number | undefined, maxRss: bigint | number | undefined, variant: Variant): number {
  const value = hwm ?? (maxRss === undefined ? undefined : maxRssMb(maxRss));
  if (value === undefined || !(value > 0)) throw new Error(`no peak RSS reading for atex mcp (${variant})`);
  return value;
}

// MCP over stdio: start, initialize, tools/list; then idle RSS; then calls. Responses are matched by id.
interface McpRun { status: number | null; written: string[]; transcript: string; stderr: string; startMs: number; idleRssMb: number; callMs: number; peakRssMb: number; tools: string; results: Record<string, string> }
async function runMcp(fx: Fixture, variant: Variant, families: boolean): Promise<McpRun> {
  const before = snapshot(fx);
  const start = performance.now();
  const proc = spawn([...command(variant), "mcp"], { cwd: fx.repo, env: fx.env, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  const stderrText = new Response(proc.stderr).text();
  const reader = proc.stdout.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  // Every stdout line, masked, in arrival order: the initialize response and lines without an id included.
  const transcript: string[] = [];
  const waiters = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  const pump = (async () => {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return;
      buffer += decoder.decode(value, { stream: true });
      let newline: number;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, newline); buffer = buffer.slice(newline + 1);
        transcript.push(mask(line, fx));
        if (!line.trim()) continue;
        const message = JSON.parse(line) as { id?: number };
        if (typeof message.id === "number") waiters.get(message.id)?.resolve(message);
      }
    }
  })().finally(() => {
    for (const waiter of waiters.values()) waiter.reject(new Error(`atex mcp (${variant}) closed stdout with a request pending`));
  });
  const send = (message: object) => { proc.stdin.write(JSON.stringify(message) + "\n"); proc.stdin.flush(); };
  const request = (id: number, method: string, params: object) => {
    const answer = new Promise<unknown>((resolve, reject) => waiters.set(id, { resolve, reject }));
    send({ jsonrpc: "2.0", id, method, params });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => { proc.kill(); reject(new Error(`atex mcp (${variant}) gave no answer to ${method} in 30 s`)); }, 30_000);
    });
    return Promise.race([answer, deadline]).finally(() => clearTimeout(timer));
  };
  try {
  const ok = (answer: unknown, what: string) => {
    const message = answer as { error?: unknown; result?: { isError?: boolean } };
    if (message.error !== undefined || message.result?.isError === true) throw new Error(`atex mcp (${variant}) failed ${what}`);
    return answer;
  };
  ok(await request(1, "initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "aot-measure", version: "1" } }), "initialize");
  send({ jsonrpc: "2.0", method: "notifications/initialized" });
  const listed = ok(await request(2, "tools/list", {}), "tools/list") as { result: { tools: { name: string }[] } };
  const startMs = performance.now() - start;
  await Bun.sleep(300);
  const ps = sh(["ps", "-o", "rss=", "-p", String(proc.pid)], fx.repo);
  if (ps.status !== 0 || !/^\d+$/.test(ps.stdout.trim())) throw new Error(`ps gave no RSS for atex mcp (${variant})`);
  const idleRssMb = Number(ps.stdout.trim()) / 1024;
  const callStart = performance.now();
  // The timed call must succeed, so failure handling is never counted as work.
  const manifest = ok(await request(3, "tools/call", { name: "atex_manifest", arguments: {} }), "atex_manifest") as { result: { content: { text: string }[] } };
  const callMs = performance.now() - callStart;
  // The command's own exit code is inside the reply's text, not in the protocol fields.
  const { exit } = JSON.parse(manifest.result.content[0]!.text) as { exit: unknown };
  if (exit !== 0) throw new Error(`atex mcp (${variant}) answered atex_manifest with exit ${String(exit)}`);
  const results: Record<string, string> = { atex_manifest: mask(JSON.stringify(manifest), fx) };
  if (families) {
    // No container runtime is on PATH, so the tools that build are compared at their refusal.
    const calls: [string, object][] = [
      ["atex_new", { kind: "paper", target: "mcp-paper" }], ["atex_adopt", { dir: "legacy" }], ["atex_clean", { dir: "legacy" }],
      ["atex_log", {}], ["atex_notes", { action: "list" }], ["atex_env_check", {}], ["atex_build", {}], ["atex_check", {}],
      ["atex_render", {}], ["atex_pack", { out: "bundle.tar.gz" }], ["atex_compare", { a: "a.pdf", b: "b.pdf" }],
    ];
    let id = 10;
    for (const [name, args] of calls) results[name] = mask(JSON.stringify(ok(await request(id++, "tools/call", { name, arguments: args }), name)), fx);
  }
  const hwm = highWaterMb(proc.pid);
  proc.stdin.end();
  let exitTimer: ReturnType<typeof setTimeout> | undefined;
  const status = await Promise.race([proc.exited, new Promise<never>((_, reject) => {
    exitTimer = setTimeout(() => reject(new Error(`atex mcp (${variant}) did not exit within 10 s of stdin closing`)), 10_000);
  })]).finally(() => clearTimeout(exitTimer));
  await pump.catch(() => undefined);
  if (status !== 0) throw new Error(`atex mcp (${variant}) exited ${status}`);
  return { status, written: changes(before, snapshot(fx)), transcript: transcript.join("\n"), stderr: mask(await stderrText, fx), startMs, idleRssMb, callMs, peakRssMb: peak(hwm, proc.resourceUsage()?.maxRSS, variant),
    tools: JSON.stringify(listed.result.tools), results };
  } finally {
    // Every path, a failed one included, reaps the child.
    if (proc.exitCode === null) { proc.kill(); await proc.exited; }
  }
}

const sessionKey = (run: McpRun) => `${run.status}\n${run.transcript}\n${run.stderr}\n${run.written.join("\n")}`;

function pct(values: number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)]!;
}
const f1 = (value: number) => value.toFixed(1);

const fixtures = { jit: fixture("jit"), aot: fixture("aot"), bare: fixture("bare") } as const;

// Equivalence-only calls, once per variant on its own fixture, in order: later ones read what earlier ones wrote.
const equivalenceCalls: string[][] = [
  ["--version"], ["--help"], ["manifest"], ["manifest", "--json"], ["template", "list"], ["template", "show", "article"],
  ["template", "show", "ieeetran", "--guidelines"], ["new", "paper", "paper", "--template", "article"],
  ["new", "slides", "slides", "--template", "beamer"], ["new", "paper", "korean", "--template", "korean-article"],
  ["guidelines", "paper"], ["adopt", "legacy"], ["clean", "legacy"], ["log"], ["notes", "list"], ["env", "check"], ["build"],
  ["console", "add"], ["console", "list"], ["skill", "status"], ["skill", "export", "--out", "../tmp/skill"],
  ["skill", "export", "--install", "claude"], ["skill", "status"], ["setup", "claude"], ["setup", "claude", "--apply"], ["setup", "claude", "--undo"],
  ["setup", "console"], ["setup", "console", "--apply"],
  ["setup", "console", "--undo"],
  // Codex's skill folder is another tool's (see the fixture below): both must refuse it the same way.
  ...(CHECK ? [["skill", "export", "--install", "codex"]] : []),
];
// The calls a compiled build must answer differently: it has no skill folder or plugin file on disk. Each needs exactly this
// exit status, this text and these files written (names only), so a crash, a stray write or an accidental success fails.
const SKILL_REFUSED = ["the compiled atex has no skill folder on disk to link", "atex setup claude --apply from the npm package"];
const consoleRefused = (mode: string) => ({ status: 2, stderrOnly: true, text: ["the compiled atex has no plugin file on disk", `run atex setup console${mode} from the npm package`] });
const COMPILED: Record<string, { status: number; text: string[]; written?: string[]; onlyRow?: string; stderrOnly?: boolean }> = {
  "skill export --install claude": { status: 2, text: [...SKILL_REFUSED, "atex skill export --out DIR"] },
  // The second status: the npm entry linked the skill in the call before it, the compiled build did not. Nothing else differs.
  "skill status (again)": { status: 0, text: ["absent <FX>/home/.claude/skills/tex"], onlyRow: "claude:" },
  "setup claude": { status: 2, text: ["would add <FX>/home/.claude.json", "compiled-build: ", ...SKILL_REFUSED, "<STAGE>/run/atex mcp"] },
  "setup claude --apply": { status: 2, text: ["add <FX>/home/.claude.json", "compiled-build: ", ...SKILL_REFUSED],
    written: ["<FX>/home/.claude.json", "<FX>/state/atex/setup/entry-<HASH>.json"] },
  "setup claude --undo": { status: 0, text: ["removed <FX>/home/.claude.json"],
    written: ["<FX>/home/.claude.json (removed)", "<FX>/state/atex/setup/entry-<HASH>.json (removed)"] },
  "setup console": consoleRefused(""),
  "setup console --apply": consoleRefused(" --apply"),
  "setup console --undo": consoleRefused(" --undo"),
};
// What is wrong with a compiled build's answer to one of those calls; empty when it is as required.
function unexpected(call: string, jit: Observation, aot: Observation): string[] {
  const want = COMPILED[call]!, out: string[] = [];
  if (jit.status !== 0) out.push(`the npm entry exits ${jit.status}`);
  if (aot.status !== want.status) out.push(`exit ${aot.status}, not ${want.status}`);
  for (const text of want.text) if (!(aot.stdout + aot.stderr).includes(text)) out.push(`does not say ${JSON.stringify(text)}`);
  if (want.stderrOnly && aot.stdout) out.push("prints the refusal to stdout");
  const names = aot.written.map(item => item.replace(/=removed$/, " (removed)").replace(/=[^=]*$/, "").replace(/-[a-f0-9]{64}\./, "-<HASH>."));
  if (want.onlyRow) {
    const rest = (obs: Observation) => `${obs.stdout.split("\n").filter(line => !line.trim().startsWith(want.onlyRow!)).join("\n")}\n${obs.stderr}`;
    if (rest(jit) !== rest(aot)) out.push(`differs outside the ${want.onlyRow} row`);
  }
  if (JSON.stringify(names) !== JSON.stringify(want.written ?? [])) out.push(`files written: ${names.join(", ") || "none"}`);
  return out;
}
// Read between --apply and --undo: the registered command is the executable itself, and nothing written names its
// embedded root, where no other process can open a file.
function registered(): string[] {
  const { root } = fixtures.aot, out: string[] = [];
  const config = JSON.parse(readFileSync(join(root, "home", ".claude.json"), "utf8")) as { mcpServers?: { atex?: { command?: string; args?: string[] } } };
  const entry = config.mcpServers?.atex;
  if (entry?.command !== exe || JSON.stringify(entry.args) !== '["mcp"]') out.push(`registered ${JSON.stringify(entry)}`);
  const found = sh(["grep", "-rlF", "/$bunfs/", root], root);
  if (found.status !== 1) out.push(`the embedded root is named in ${mask(found.stdout + found.stderr, fixtures.aot).trim()}`);
  return out;
}
let checkPassed = true;
function verdict(call: string, problems: string[], good: string): void {
  if (problems.length) checkPassed = false;
  console.log(`atex ${call}: ${problems.length ? `FAILED (${problems.join("; ")})` : good}`);
}
const equivalence: { call: string; same: boolean; detail?: string; jit: Observation; aot: Observation }[] = [];
for (const args of equivalenceCalls) {
  const jit = runCli(fixtures.jit, "jit", args, true).obs;
  const aot = runCli(fixtures.aot, "aot", args, true).obs;
  const parts: string[] = [];
  if (jit.status !== aot.status) parts.push(`exit ${jit.status} vs ${aot.status}`);
  if (jit.stdout !== aot.stdout) parts.push("stdout differs");
  if (jit.stderr !== aot.stderr) parts.push("stderr differs");
  if (JSON.stringify(jit.written) !== JSON.stringify(aot.written)) parts.push(`files written differ: ${[...new Set([...jit.written, ...aot.written])]
    .filter(item => !(jit.written.includes(item) && aot.written.includes(item))).slice(0, 3).join(", ")}`);
  if (CHECK) {
    // `skill status` runs twice: the first must be the same, and only the one after the refused install may differ.
    const call = args.join(" ") + (equivalence.some(item => item.call === args.join(" ")) ? " (again)" : "");
    if (!(call in COMPILED)) verdict(call, parts, "same");
    else if (parts.length === 0) verdict(call, ["same as the npm entry"], "");
    else verdict(call, [...unexpected(call, jit, aot), ...(call === "setup claude --apply" ? registered() : [])], "differs as required");
  }
  equivalence.push({ call: args.join(" "), same: parts.length === 0, ...(parts.length ? { detail: parts.join("; ") } : {}), jit, aot });
}
const mcpEquivalence = { jit: await runMcp(fixtures.jit, "jit", true), aot: await runMcp(fixtures.aot, "aot", true) };

if (CHECK) {
  const { jit, aot } = mcpEquivalence;
  verdict("mcp", [...Object.keys(jit.results).filter(name => jit.results[name] !== aot.results[name]).map(name => `${name} differs`),
    ...(sessionKey(jit) === sessionKey(aot) ? [] : ["the session differs"])], "same");
  process.exit(checkPassed ? 0 : 1);
}

// The calls that read package files, on the build without --asset.
const bare = [["template", "list"], ["new", "paper", "paper", "--template", "article"], ["skill", "status"],
  ["skill", "export", "--out", "../tmp/skill"], ["setup", "claude"]]
  .map(args => ({ call: args.join(" "), obs: runCli(fixtures.bare, "bare", args, true).obs }));

// Timed CLI ops, interleaved, after warm-up, each variant on its own fixture with the same state.
const OPS: Record<string, string[]> = {
  "--version": ["--version"], "--help": ["--help"], manifest: ["manifest"], new: ["new", "paper", "timed", "--template", "article"],
};
const samples: Record<string, Record<Timed, Sample[]>> = {};
const timedMismatch: string[] = [];
for (const [op, args] of Object.entries(OPS)) {
  samples[op] = { jit: [], aot: [] };
  const reference: Partial<Record<Timed, string>> = {};
  for (let index = 0; index < WARMUP + RUNS; index++) {
    for (const variant of index % 2 === 0 ? VARIANTS : [...VARIANTS].reverse()) {
      // `new` needs an absent target each time.
      rmSync(join(fixtures[variant].repo, "timed"), { recursive: true, force: true });
      // Files are snapshotted outside the timed span: the probe times only the call itself.
      const { sample, obs } = runCli(fixtures[variant], variant, args, true);
      const key = `${obs.status}\n${obs.stdout}\n${obs.stderr}\n${obs.written.join("\n")}`;
      reference[variant] ??= key;
      if (reference[variant] !== key) timedMismatch.push(`${op} ${variant} run ${index} drifted`);
      // Only a successful call is timed work; a shared failure would otherwise pass as equivalent.
      if (obs.status !== 0) throw new Error(`timed op ${op} (${variant}) exited ${obs.status}`);
      if (index >= WARMUP) samples[op]![variant].push(sample);
    }
  }
  if (reference.jit !== reference.aot) timedMismatch.push(`${op}: jit and aot differ`);
}
// Timed MCP sessions all send the same requests in the same order, so each session's whole masked stdout is compared:
// with its own variant's first timed session (drift), and per round with the other variant's session (JIT vs AOT).
const mcp: Record<Timed, McpRun[]> = { jit: [], aot: [] };
const mcpReference: Partial<Record<Timed, McpRun>> = {};
for (let index = 0; index < WARMUP + RUNS; index++) {
  const round: Partial<Record<Timed, McpRun>> = {};
  for (const variant of index % 2 === 0 ? VARIANTS : [...VARIANTS].reverse()) {
    const run = await runMcp(fixtures[variant], variant, false);
    round[variant] = run;
    mcpReference[variant] ??= run;
    if (sessionKey(run) !== sessionKey(mcpReference[variant]!) || run.written.length !== 0) {
      timedMismatch.push(`mcp ${variant} run ${index} drifted`);
    }
    if (index >= WARMUP) mcp[variant].push(run);
  }
  if (sessionKey(round.jit!) !== sessionKey(round.aot!)) timedMismatch.push(`mcp run ${index}: the jit and aot sessions differ`);
}
// The family sessions (one per variant) are compared in full the same way.
const familySame = sessionKey(mcpEquivalence.jit) === sessionKey(mcpEquivalence.aot);

// Report.
const bunVersion = sh([BUN, "--version"], ROOT).stdout.trim();
// A remote mirror carries no .git, so the caller names the commit there.
const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { version: string };
const lines: string[] = [];
lines.push(`### ${platform()} ${arch()}`, "",
  `- commit \`${commit}\` (agent-tex ${pkg.version}), Bun ${bunVersion} for both variants, ${cpus().length} CPUs, kernel ${release()}`,
  `- JIT: \`bun bin/atex.js\` (the shebang's command); AOT: \`bun compile bin/atex.js ${ASSETS.join(" ")}\`, moved out of its build tree`,
  `- executable ${(exeBytes / 1e6).toFixed(1)} MB, built in ${(build.ms / 1000).toFixed(1)} s`,
  `- ${RUNS} timed runs per op and variant after ${WARMUP} warm-ups, variants interleaved, cwd the fixture repository`, "",
  "| op | JIT p50 / p95 wall ms | AOT p50 / p95 wall ms | JIT p50 CPU ms | AOT p50 CPU ms | JIT peak RSS MiB | AOT peak RSS MiB | p50 wall change | >=25% lower |",
  "|---|---|---|---|---|---|---|---|---|");
const gate: Record<string, boolean | null> = {};
const verdictOf = (met: boolean | null) => met === null ? "not evaluated (needs 15 runs after a warm-up)" : met ? "met" : "not met";
for (const [op, byVariant] of Object.entries(samples)) {
  const j = byVariant.jit, a = byVariant.aot;
  const jw = pct(j.map(s => s.wallMs), 50), aw = pct(a.map(s => s.wallMs), 50);
  const change = (aw - jw) / jw * 100;
  const gated = op === "--version" || op === "manifest";
  if (gated) gate[op] = GATED ? change <= -25 : null;
  lines.push(`| \`${op}\` | ${f1(jw)} / ${f1(pct(j.map(s => s.wallMs), 95))} | ${f1(aw)} / ${f1(pct(a.map(s => s.wallMs), 95))} | ` +
    `${f1(pct(j.map(s => s.cpuMs), 50))} | ${f1(pct(a.map(s => s.cpuMs), 50))} | ${f1(Math.max(...j.map(s => s.rssMb)))} | ` +
    `${f1(Math.max(...a.map(s => s.rssMb)))} | ${change.toFixed(1)}% | ${gated ? verdictOf(gate[op]!) : "not gated"} |`);
}
const mj = mcp.jit, ma = mcp.aot;
const mcpRow = (label: string, pick: (run: McpRun) => number) =>
  `| ${label} | ${f1(pct(mj.map(pick), 50))} / ${f1(pct(mj.map(pick), 95))} | ${f1(pct(ma.map(pick), 50))} / ${f1(pct(ma.map(pick), 95))} |`;
const startChange = (pct(ma.map(r => r.startMs), 50) - pct(mj.map(r => r.startMs), 50)) / pct(mj.map(r => r.startMs), 50) * 100;
gate["mcp start to tools/list"] = GATED ? startChange <= -25 : null;
lines.push("", "| MCP over stdio | JIT p50 / p95 | AOT p50 / p95 |", "|---|---|---|",
  mcpRow("start to `tools/list` ms", r => r.startMs), mcpRow("idle RSS MiB (300 ms after `tools/list`)", r => r.idleRssMb),
  mcpRow("one call (`atex_manifest`) ms", r => r.callMs), mcpRow(platform() === "linux" ? "peak RSS MiB up to the last reply" : "peak RSS MiB over the session", r => r.peakRssMb),
  "", `MCP start to \`tools/list\` p50 change ${startChange.toFixed(1)}%: ${verdictOf(gate["mcp start to tools/list"]!)}.`);
lines.push("", "Equivalence (exit status, masked stdout and stderr, files written):", "");
for (const row of equivalence) lines.push(`- \`atex ${row.call}\`: ${row.same ? "same" : `DIFFERS (${row.detail})`} (exit ${row.jit.status})`);
lines.push(`- MCP family session, whole masked stdout and stderr (initialize, tools/list, every call): ${familySame ? "same" : "DIFFERS"}`);
lines.push(`- MCP session exit status: ${mcpEquivalence.jit.status === mcpEquivalence.aot.status ? "same" : "DIFFERS"} (${mcpEquivalence.jit.status})`);
lines.push(`- MCP session files written: ${JSON.stringify(mcpEquivalence.jit.written) === JSON.stringify(mcpEquivalence.aot.written) ? "same" : "DIFFERS"}`);
lines.push(`- MCP tool list: ${mcpEquivalence.jit.tools === mcpEquivalence.aot.tools ? "same" : "DIFFERS"}`);
for (const name of Object.keys(mcpEquivalence.jit.results)) {
  lines.push(`- MCP \`${name}\` result: ${mcpEquivalence.jit.results[name] === mcpEquivalence.aot.results[name] ? "same" : "DIFFERS"}`);
}
lines.push(`- timed calls: ${timedMismatch.length === 0 ? "every timed call matched its variant's first run and the other variant" : timedMismatch.join("; ")}`);
lines.push("", "Without `--asset` (AC2 only):", "");
for (const { call, obs } of bare) lines.push(`- \`atex ${call}\`: exit ${obs.status}; ${JSON.stringify((obs.stderr || obs.stdout).trim().slice(0, 300))}`);
const checkText = (check.stdout + check.stderr).split(ROOT).join("<ROOT>").trim();
lines.push("", `\`bun check --aot bin/atex.js\` (exit ${check.status}):`, "", "```text", checkText, "```");
console.log(lines.join("\n"));

if (OUT) {
  writeFileSync(OUT, JSON.stringify({ platform: platform(), arch: arch(), cpus: cpus().length, kernel: release(), commit,
    version: pkg.version, bun: bunVersion, exeBytes, buildMs: build.ms, runs: RUNS, warmup: WARMUP,
    check: { status: check.status, output: checkText },
    build: [build.output, bareBuild?.output ?? ""].map(text => text.split(ROOT).join("<ROOT>").split(stage).join("<STAGE>")), bare,
    samples, mcp, equivalence, mcpEquivalence, familySame, timedMismatch, gate }, null, 2));
}
if (existsSync(join(ROOT, "atex"))) throw new Error("a compiled executable appeared in the package root");

