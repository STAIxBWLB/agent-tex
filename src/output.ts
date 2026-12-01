import { Report, asciiMarkers, errorSpans, paint, resolveColor, streamEnv, streamWidth } from "@staix/cli-output";
import type { EnvReport } from "./env.ts";
import type { CheckReport } from "./check/run.ts";
import type { CompareReport } from "./compare.ts";
import type { LogReport } from "./log/parse.ts";
import type { RenderReport } from "./render.ts";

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
    report.bullet(d.kind === "error" ? "fail" : d.kind === "warning" ? "warn" : "unknown", `${where}${d.code}: ${d.message}`, true);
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
    const where = f.file ? `${f.file}${f.line ? `:${f.line}` : ""}: ` : f.page ? `page ${f.page}: ` : "";
    report.bullet(f.severity === "blocking" ? "fail" : "warn", `${f.code}: ${where}${f.message}${f.variant ? ` [${f.variant}]` : ""}`, true);
  }
  const pages = Object.entries(value.pages).map(([k, v]) => (k === "default" ? `${v ?? "?"}` : `${k} ${v ?? "?"}`)).join(", ");
  return render(report.kv([["pages", pages], ["log", log]], 2, { omitEmpty: true }), stream);
}

export function renderRender(value: RenderReport, stream: OutputStream = {}): string {
  const report = reportFor(stream).header("atex", "render");
  for (const p of value.pages) report.bullet("ok", p.path);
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

const COMMANDS = {
  new: {
    usage: "atex new paper|slides DIR [--template ID] [--title TITLE] [--author AUTHOR] [--force] [--json]",
    summary: "Create a TeX project from a template",
    flags: [["--template ID", "Select a template"], ["--title TITLE", "Set the title"], ["--author AUTHOR", "Set the author"], ["--force", "Allow a non-empty target"], ["--json", "Emit the target and template ID"]],
    example: "atex new paper draft --template article",
  },
  template: {
    usage: "atex template list | show ID | add DIR_OR_URL | remove ID",
    summary: "List, inspect or manage templates",
    flags: [["--json", "Emit a machine-readable result"]],
    example: "atex template show article",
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
  render: {
    usage: "atex render [MAIN] [--pages N-M] [--dpi N] [--sheet] [--out DIR] [--executor NAME] [--json]",
    summary: "Build, then render pages to PNG (state directory by default)",
    flags: [["--pages N-M", "Pages to render, at most 20 (default 1-3)"], ["--dpi N", "Resolution, 30 to 300 (default 110)"], ["--sheet", "Add a contact sheet"], ["--out DIR", "Write the PNGs to DIR"], ["--executor NAME", "Select a build executor"], ["--json", "Emit the PNG paths"]],
    example: "atex render --pages 1-3 --sheet",
  },
  compare: {
    usage: "atex compare A.pdf B.pdf [--threshold X] [--executor NAME] [--json]",
    summary: "Compare page counts and per-page text of two PDFs",
    flags: [["--threshold X", "Exit 1 when a page's similarity is below X (0 to 1) or page counts differ"], ["--executor NAME", "Select a build executor"], ["--json", "Emit the per-page similarity"]],
    example: "atex compare old.pdf paper.pdf --threshold 0.98",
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
