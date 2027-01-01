import { COMPILED_REFUSAL } from "./compiled.ts";
import type { FloatMap } from "./floats/map.ts";
import { Report, asciiMarkers, errorSpans, paint, resolveColor, streamEnv, streamWidth } from "@staix/cli-output";
import type { EnvReport } from "./env.ts";
import type { AdoptReport } from "./adopt/command.ts";
import type { CheckReport } from "./check/run.ts";
import type { CleanReport } from "./clean.ts";
import type { CompareReport } from "./compare.ts";
import type { LogReport } from "./log/parse.ts";
import type { PackReport } from "./pack.ts";
import type { RenderReport } from "./render.ts";
import type { SetupReport } from "./setup.ts";

export interface OutputStream {
  isTTY?: boolean;
  columns?: number;
  env?: Readonly<Record<string, string | undefined>>;
  color?: string;
}

function settings(stream: OutputStream) {
  const env = stream.env ?? process.env;
  const tty = stream.isTTY === true;
  return {
    tty,
    color: resolveColor(stream.color, streamEnv(tty, env), "atex") === true,
    ascii: asciiMarkers(env),
    columns: streamWidth(tty, stream.columns, env),
  };
}

export function render(report: Report, stream: OutputStream): string {
  return report.render(settings(stream).color).join("\n") + "\n";
}

function reportFor(stream: OutputStream, maxWidth?: number): Report {
  const { columns, ascii } = settings(stream);
  return new Report(maxWidth === undefined ? columns : Math.min(columns ?? maxWidth, maxWidth), ascii);
}

export function renderError(what: string, next: string, stream: OutputStream = {}, tool = "atex"): string {
  const { tty, ascii, columns, color } = settings(stream);
  return errorSpans(tool, what, "", { tty, ascii, next }, columns)
    .map(line => paint(line, color)).join("\n") + "\n";
}

/** A problem that does not fail the command, for stderr. */
export function renderWarning(what: string, next: string, stream: OutputStream = {}, tool = "atex"): string {
  return render(reportFor(stream).bullet("warn", `${tool}: ${what}`).next(next), stream);
}

export function colorError(flag: string | undefined): Error | undefined {
  const result = resolveColor(flag, { isTTY: false }, "atex");
  return result instanceof Error ? result : undefined;
}

export function renderEnv(value: EnvReport, stream: OutputStream, command: "check" | "pull"): string {
  const rt = value.runtime;
  const report = reportFor(stream)
    .header("atex", `env ${command}`)
    .bullet(value.status === "ready" ? "ok" : "fail", value.status)
    .kv([
      ["runtime", rt ? `${rt.cli} ${rt.version}${rt.arch ? ` (${rt.arch})` : ""}` : "missing"],
      ["image", `${value.image.ref}${value.image.present ? ` present${value.image.arch ? ` (${value.image.arch})` : ""}` : " not present"}`],
      ["detail", value.detail],
    ], 2, { omitEmpty: true });
  if (value.next) report.next(value.next);
  return render(report, stream);
}

export function renderBuild(outputs: string[], pages: readonly (number | null)[], id: string, stream: OutputStream = {}): string {
  const report = reportFor(stream).header("atex", "build");
  outputs.forEach((path, index) => report.bullet("ok", `${path} (${pages[index] ?? "?"} pages)`));
  return render(report.kv([["receipt", id]]), stream);
}

export function renderLog(value: LogReport, raw: string, file: string, stream: OutputStream = {}): string {
  const { error, warning, info } = value.counts;
  const report = reportFor(stream).header("atex", "log")
    .bullet(error ? "fail" : warning ? "warn" : "ok", `${error} errors, ${warning} warnings, ${info} info`);
  for (const d of value.diagnostics) {
    const where = d.file ? `${d.file}${d.line === null ? "" : `:${d.line}`}: ` : "";
    report.bullet(d.kind === "error" ? "fail" : d.kind === "warning" ? "warn" : "unknown", `${where}${d.code}: ${d.message}${d.frame ? ` (frame ${d.frame})` : ""}`, true);
  }
  report.kv([["unparsed", String(value.unparsed.count)], ["log", file]]);
  return `${raw}${raw.endsWith("\n") ? "" : "\n"}${render(report, stream)}`;
}

export function renderFields(command: string, fields: readonly (readonly [string, string])[], stream: OutputStream = {}): string {
  return render(reportFor(stream).header("atex", command).kv(fields), stream);
}

export function renderCheck(value: CheckReport, log: string, stream: OutputStream = {}): string {
  const report = reportFor(stream).header("atex", "check");
  const { blocking, warning } = value.counts;
  if (value.status === "build-failed") {
    report.bullet("fail", "the build failed; PDF checks did not run");
    for (const d of value.errors) report.bullet("fail", `${d.file ?? "?"}${d.line === null ? "" : `:${d.line}`}: ${d.message}`, true);
  } else report.bullet(blocking ? "fail" : warning ? "warn" : "ok", `${blocking} blocking, ${warning} warnings`);
  for (const f of value.findings) {
    const where = f.file ? `${f.file}${f.line ? `:${f.line}` : ""}: ` : f.page ? `page ${f.page}${f.frame ? ` (frame ${f.frame})` : ""}: ` : "";
    report.bullet(f.severity === "blocking" ? "fail" : "warn", `${f.code}: ${where}${f.message}${f.variant ? ` [${f.variant}]` : ""}`, true);
  }
  const pages = Object.entries(value.pages).map(([k, v]) => (k === "default" ? `${v ?? "?"}` : `${k} ${v ?? "?"}`)).join(", ");
  return render(report.kv([["pages", pages], ["log", log]], 2, { omitEmpty: true }), stream);
}

export function renderFloats(value: FloatMap, stream: OutputStream = {}): string {
  const report = reportFor(stream).header("atex", "floats").kv([["placement", value.placement]]);
  for (const row of value.rows) {
    report.bullet("ok", `${row.kind} ${row.number}${row.label ? ` (${row.label})` : ""}: printed page ${row.page ?? "?"}, PDF page ${row.pdfPage ?? "?"}${row.caption ? ` · ${row.caption}` : ""}`);
  }
  return render(report, stream);
}

export function renderRender(value: RenderReport, stream: OutputStream = {}): string {
  const report = reportFor(stream).header("atex", "render");
  for (const p of value.pages) report.bullet("ok", p.frame ? `${p.path} (frame ${p.frame}, page ${p.page})` : p.path);
  for (const f of value.floats ?? []) report.bullet("ok", `${f.label} (page ${f.page}): ${f.path}`);
  if (value.sheet) report.bullet("ok", `${value.sheet} (contact sheet)`);
  return render(report, stream);
}

export function renderCompare(value: CompareReport, stream: OutputStream = {}): string {
  const report = reportFor(stream).header("atex", "compare");
  report.bullet(value.failed ? "fail" : value.status === "same" ? "ok" : "warn",
    value.status === "same" ? "same text on every page" : `changed pages: ${value.changed.join(", ") || "none"}`);
  report.kv([["a", `${value.a.path} (${value.a.pages} pages)`], ["b", `${value.b.path} (${value.b.pages} pages)`]]);
  for (const p of value.pages) if (p.similarity < 1) report.bullet("warn", `page ${p.page}: similarity ${p.similarity.toFixed(4)}`, true);
  if (value.threshold !== null) report.kv([["threshold", String(value.threshold)]]);
  return render(report, stream);
}

export function renderPack(value: PackReport, stream: OutputStream = {}): string {
  const report = reportFor(stream).header("atex", `pack --target ${value.target}`);
  report.bullet(value.warnings.length ? "warn" : "ok", `${value.out} (${value.files.length} files, ${value.bytes} bytes; the bundle builds alone to the same ${value.pages} pages)`);
  for (const w of value.warnings) report.bullet("warn", `${w.code}: ${w.message}`, true);
  return render(report.kv([["files", value.files.join(", ")]]), stream);
}

export function renderAdopt(value: AdoptReport, stream: OutputStream = {}): string {
  const scan = value.scan;
  const report = reportFor(stream).header("atex", `adopt ${value.dir}`);
  const status = { preview: "preview: nothing was written", applied: "wrote atex.toml (no other file changed)", kept: "atex.toml already exists and was kept" }[value.status];
  report.bullet(value.status === "kept" ? "warn" : "ok", status);
  report.kv([
    ["main", scan.main ?? `none found${scan.mainCandidates.length ? ` (candidates: ${scan.mainCandidates.join(", ")})` : ""}`],
    ["engine", `${scan.engine} (${scan.engineEvidence.join(", ")})`],
    ["bibliography", scan.bibliography.package || scan.bibliography.tool ? `${scan.bibliography.package ?? "plain"} with ${scan.bibliography.tool ?? "none"}${scan.bibliography.styles.length ? `, style ${scan.bibliography.styles.join(", ")}` : ""}` : "none"],
    ["local styles", scan.localStyles.join(", ")],
    ["from TeX Live", scan.external.map(e => e.name).join(", ")],
    ["intermediates", scan.intermediates.length ? `${scan.intermediates.length} files` : ""],
    ["PDFs", scan.pdfs.join(", ")],
  ], 2, { omitEmpty: true });
  if (scan.missing.length) {
    report.section("Missing");
    for (const r of scan.references.filter(x => x.status === "missing")) report.bullet("fail", `${r.target} (\\${r.kind} in ${r.from}:${r.line})`);
  }
  if (scan.unresolved.length) {
    report.section("Unresolved (built by macros)");
    for (const r of scan.unresolved) report.bullet("unknown", `${r.target} (\\${r.kind} in ${r.from}:${r.line})`);
  }
  if (scan.latexmkrc.length || scan.makefiles.length) {
    report.section("Build files (read, not run)");
    for (const r of scan.latexmkrc) report.bullet("warn", `${r.path}: ${r.settings.map(s => `$${s.name} = ${s.value}`).join("; ") || "no settings found"}`);
    for (const m of scan.makefiles) report.bullet("warn", `${m.path}: ${m.commands.join("; ") || "no TeX commands found"}`);
  }
  for (const l of scan.links) if (!l.inside) report.bullet("warn", `${l.path} links outside the folder (${l.target}); the build refuses it`);
  if (value.unused?.length) { report.section("Not read by the last build"); for (const f of value.unused) report.bullet("absent", f); }
  if (value.proposal && value.status !== "kept") report.section("atex.toml").note(value.proposal.toml.trimEnd(), "value");
  if (value.fingerprint && value.status === "preview") report.kv([["fingerprint", value.fingerprint]]);
  for (const n of value.next) report.next(n);
  return render(report, stream);
}

export function renderClean(value: CleanReport, confirm: string | null, stream: OutputStream = {}): string {
  const report = reportFor(stream).header("atex", "clean");
  if (value.status === "preview") {
    report.bullet(value.entries.length ? "warn" : "ok", value.entries.length ? `${value.entries.length} intermediate files, ${value.bytes} bytes (PDFs are never removed)` : "no intermediate files");
    for (const e of value.entries) report.bullet("pending", e.path, true);
    if (value.entries.length) report.kv([["fingerprint", value.fingerprint]]);
    if (confirm && value.entries.length) report.next(confirm);
  } else {
    report.bullet(value.failed.length ? "fail" : "ok", `deleted ${value.deleted.length} files`);
    for (const f of value.failed) report.bullet("fail", `${f.path}: ${f.error}`, true);
  }
  return render(report, stream);
}

export function renderSetup(value: SetupReport, stream: OutputStream = {}): string {
  const report = reportFor(stream).header("atex", `setup ${value.target}${value.mode === "preview" ? "" : ` --${value.mode}`}`);
  // An apply that another row blocked wrote nothing, so its planned rows are still only planned.
  const blocked = value.mode === "apply" && !value.applied && value.actions.some(a => a.change !== "unchanged" && a.change !== "refused");
  const pending = value.mode === "preview" || blocked;
  for (const a of value.actions) {
    const settled = a.change === "unchanged" || a.change === "refused";
    report.bullet(a.change === "refused" ? "fail" : pending && !settled ? "pending" : "ok",
      `${a.agent}${a.item ? ` ${a.item}` : ""}: ${pending && !settled ? `would ${a.change}` : a.change}${a.code && !a.reason ? ` (${a.code})` : ""}${a.file ? ` ${a.file}` : ""}`);
    if (a.reason) report.bullet(a.change === "refused" ? "fail" : "ok", `${a.code}: ${a.reason}`, true);
  }
  report.kv([["entry", `atex = ${value.entry.command} ${value.entry.args.join(" ")}`], ["receipts", value.receipts]]);
  if (blocked) report.note("nothing was written: resolve the refused entry, then run the command again");
  for (const note of value.notes) report.note(note);
  if (value.mode === "preview" && value.actions.some(a => a.change !== "unchanged" && a.change !== "refused") && !value.actions.some(a => a.change === "refused" && a.code !== COMPILED_REFUSAL)) report.next(`atex setup ${value.target} --apply`);
  return render(report, stream);
}

/** A template's guidelines file, printed byte for byte (issue #14). */
export function renderGuidelines(text: string): string {
  return text;
}

const COMMANDS = {
  new: {
    usage: "atex new paper|slides DIR [--template ID] [--title TITLE] [--author AUTHOR] [--force] [--json]",
    summary: "Create a TeX project from a template",
    flags: [["--template ID", "Select a template"], ["--title TITLE", "Set the title"], ["--author AUTHOR", "Set the author"], ["--force", "Allow a non-empty target"], ["--json", "Emit the target and template ID"]],
    example: "atex new paper draft --template article",
  },
  template: {
    usage: "atex template list | show ID [--guidelines] | add DIR_OR_URL | remove ID",
    summary: "List, inspect or manage templates",
    flags: [["--guidelines", "With show: print the template's guidelines file"], ["--json", "Emit a machine-readable result"]],
    example: "atex template show article",
  },
  guidelines: {
    usage: "atex guidelines [DIR] [--json]",
    summary: "Print the guidelines of the template recorded in atex.toml",
    flags: [["--json", "Emit the template ID and the text"]],
    example: "atex guidelines",
  },
  build: {
    usage: "atex build [MAIN] [--out PATH] [--fresh] [--executor NAME] [--json]",
    summary: "Build a PDF in the pinned container",
    flags: [["--out PATH", "Write the PDF to a file or directory"], ["--fresh", "Reset the build cache"], ["--executor NAME", "Select a build executor"], ["--json", "Emit a machine-readable result"]],
    example: "atex build paper.tex --out build",
  },
  check: {
    usage: "atex check [MAIN] [--executor NAME] [--json]",
    summary: "Build, then check references, pages, fonts, citations and inputs",
    flags: [["--executor NAME", "Select a build executor"], ["--json", "Emit every finding with its code"]],
    example: "atex check --json",
  },
  floats: {
    usage: "atex floats [DIR] [--main FILE] [--executor NAME] [--json]",
    summary: "Build and map figures, tables and their references to pages",
    flags: [["--main FILE", "Main .tex file"], ["--executor NAME", "Select a build executor"], ["--json", "Emit the float map and placement method"]],
    example: "atex floats --json",
  },
  render: {
    usage: "atex render [MAIN] [--pages N-M | --frames N,M | --labels A,B] [--dpi N] [--sheet [--floats]] [--out DIR] [--executor NAME] [--json]",
    summary: "Build, then render pages to PNG (state directory by default)",
    flags: [["--labels A,B", "Render the pages containing these floats"], ["--floats", "Label the contact sheet with float names (requires --sheet)"], ["--frames N,M", "Render selected Beamer frames and overlays"], ["--pages N-M", "Pages to render, at most 20 (default 1-3)"], ["--dpi N", "Resolution, 30 to 300 (default 110)"], ["--sheet", "Add a contact sheet"], ["--out DIR", "Write the PNGs to DIR"], ["--executor NAME", "Select a build executor"], ["--json", "Emit the PNG paths"]],
    example: "atex render --pages 1-3 --sheet",
  },
  pack: {
    usage: "atex pack [DIR] --out FILE.tar.gz [--target arxiv] [--main FILE] [--executor NAME] [--json]",
    summary: "Build, bundle the files the build read plus the .bbl, verify the bundle builds alone, write the archive",
    flags: [["--out FILE.tar.gz", "New archive to write (required; never replaces a file)"], ["--target arxiv", "Submission target (default arxiv)"], ["--main FILE", "Main .tex file"], ["--executor NAME", "Select a build executor"], ["--json", "Emit the files, size, page count and warnings"]],
    example: "atex pack --out ../paper-arxiv.tar.gz",
  },
  watch: {
    usage: "atex watch [DIR] [--main FILE] [--executor NAME] [--json]",
    summary: "Build, then rebuild once per burst of changes until Ctrl-C",
    flags: [["--main FILE", "Main .tex file"], ["--executor NAME", "Select a build executor"], ["--json", "Emit one build result per line"]],
    example: "atex watch",
  },
  compare: {
    usage: "atex compare A.pdf B.pdf [--threshold X] [--executor NAME] [--json]",
    summary: "Compare page counts and per-page text of two PDFs",
    flags: [["--threshold X", "Exit 1 when a page's similarity is below X (0 to 1) or page counts differ"], ["--executor NAME", "Select a build executor"], ["--json", "Emit the per-page similarity"]],
    example: "atex compare old.pdf paper.pdf --threshold 0.98",
  },
  adopt: {
    usage: "atex adopt [DIR] [--apply [--confirm FINGERPRINT]] [--json]",
    summary: "Survey an existing LaTeX folder and propose atex.toml (--apply writes only atex.toml)",
    flags: [["--apply", "Write the proposed atex.toml; an existing one is kept"], ["--confirm FINGERPRINT", "With --apply: write only if the proposal still has this fingerprint"], ["--json", "Emit the scan, the proposal and next steps"]],
    example: "atex adopt ~/papers/old-paper",
  },
  clean: {
    usage: "atex clean [DIR] [--confirm FINGERPRINT] [--json]",
    summary: "List LaTeX intermediates; delete them only with the printed fingerprint",
    flags: [["--confirm FINGERPRINT", "Delete the listed files if the fingerprint still matches"], ["--json", "Emit the list and the fingerprint"]],
    example: "atex clean . --confirm 0123456789abcdef",
  },
  "ares build": {
    usage: "atex ares build STUDY --out FILE.pdf [--template article|acmart] [--executor NAME] [--json]",
    summary: "Typeset an ares study's built manuscript, check it and write a render receipt",
    flags: [["--out FILE.pdf", "Write the PDF here (required)"], ["--template ID", "article or acmart (default: paper/atex.toml, else article)"], ["--executor NAME", "Select a build executor"], ["--json", "Emit the findings, the receipt and the ares command to record it"]],
    example: "atex ares build ~/studies/s1 --out paper.pdf --template acmart",
  },
  log: {
    usage: "atex log [--json]",
    summary: "Print the raw log and diagnostics of the last build",
    flags: [["--json", "Emit the diagnostics, the log path and the raw log as JSON"]],
    example: "atex log --json",
  },
  "executor check": {
    usage: "atex executor check [NAME] [--json]",
    summary: "Check an executor, the pinned image and network isolation",
    flags: [["--json", "Emit a machine-readable report"]],
    example: "atex executor check compute",
  },
  "cache list": {
    usage: "atex cache list [--executor NAME] [--json]",
    summary: "List atex cache volumes",
    flags: [["--executor NAME", "Select an executor"], ["--json", "Emit a machine-readable report"]],
    example: "atex cache list --executor docker",
  },
  "cache prune": {
    usage: "atex cache prune [--executor NAME] [--json]",
    summary: "Remove unused atex cache volumes",
    flags: [["--executor NAME", "Select an executor"], ["--json", "Emit a machine-readable report"]],
    example: "atex cache prune --executor compute",
  },
  mcp: {
    usage: "atex mcp",
    summary: "Serve the atex tools over MCP stdio until the input ends",
    flags: [],
    example: "atex mcp",
  },
  setup: {
    usage: "atex setup claude|codex|kimi|pi|qwen|jcode|agy|all|console [--apply | --undo] [--json]",
    summary: "Register the atex MCP server and skill with an agent, or the plugin with agent-console (preview unless --apply)",
    flags: [["--apply", "Write the entry and a receipt"], ["--undo", "Restore what the receipt recorded"], ["--json", "Emit each file and its change"]],
    example: "atex setup claude --apply",
  },
  console: {
    usage: "atex console add [DIR] | remove [DIR] | list [--json]",
    summary: "Keep the list of projects the agent-console plugin shows",
    flags: [["--json", "Emit the project list"]],
    example: "atex console add",
  },
  notes: {
    usage: "atex notes list | show ID | resolve ID [--json]",
    summary: "Read and resolve the page notes made in agent-console for this project",
    flags: [["--json", "Emit the notes with page, rect, the text under it, the PDF hash and stale"]],
    example: "atex notes list --json",
  },
  "skill export": {
    usage: "atex skill export --out DIR | --install AGENT [--json]",
    summary: "Copy the tex skill into a folder, or link it into an agent's skill root",
    flags: [["--out DIR", "Copy the skill tree into a new or empty folder"], ["--install AGENT", "Link it for claude, codex, kimi, pi, qwen, jcode or agy"], ["--json", "Emit the path and change"]],
    example: "atex skill export --install claude",
  },
  "skill status": {
    usage: "atex skill status [--json]",
    summary: "Show whether each agent has the tex skill, and its version",
    flags: [["--json", "Emit one row per agent: current, suite (linked by agent-suite), outdated, absent or foreign"]],
    example: "atex skill status",
  },
  manifest: {
    usage: "atex manifest [--json]",
    summary: "Print the version, commands, MCP tools, format versions and pinned image",
    flags: [["--json", "Emit the manifest as JSON"]],
    example: "atex manifest --json",
  },
  "env check": {
    usage: "atex env check [--json]",
    summary: "Check the container runtime and pinned image",
    flags: [["--json", "Emit a machine-readable report"]],
    example: "atex env check --json",
  },
  "env pull": {
    usage: "atex env pull [--json]",
    summary: "Pull the pinned container image",
    flags: [["--json", "Emit a machine-readable report"]],
    example: "atex env pull",
  },
} as const;

export function commandList(): { name: string; usage: string }[] {
  return Object.entries(COMMANDS).map(([name, spec]) => ({ name, usage: spec.usage }));
}

export function renderHelp(command: string, stream: OutputStream): string | undefined {
  const report = reportFor(stream, 80);
  if (command === "env") return render(report.header("atex", "env").section("Commands").kv([
    ["atex env check", COMMANDS["env check"].summary], ["atex env pull", COMMANDS["env pull"].summary],
  ], 2, { colon: false }), stream);
  if (command) {
    if (!Object.hasOwn(COMMANDS, command)) return undefined;
    const spec = COMMANDS[command as keyof typeof COMMANDS];
    return render(report.section("Usage").note(spec.usage, "value").note(spec.summary)
      .section("Flags").kv([...spec.flags, ["--color=MODE", "Use auto, always or never"]], 2, { colon: false })
      .section("Example").note(spec.example, "value"), stream);
  }
  return render(report.header("atex", "<command> [--color=auto|always|never]").section("Commands").kv([
    ...Object.entries(COMMANDS).map(([name, spec]) => [`atex ${name}`, spec.summary] as const),
    ["atex --version", "Print the atex version"],
  ], 2, { colon: false }).note("Run 'atex help <command>' for usage and examples.")
    .note("Exit codes: 0 ok, 1 document problem, 2 usage or config error,")
    .note("3 environment problem, 75 build in progress."), stream);
}
