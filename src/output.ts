import { Report, asciiMarkers, errorSpans, paint, resolveColor, streamEnv, streamWidth } from "@staix/cli-output";
import type { EnvReport } from "./env.ts";
import type { LogReport } from "./log/parse.ts";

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

const COMMANDS = {
  build: {
    usage: "atex build [MAIN] [--out PATH] [--fresh] [--executor NAME] [--json]",
    summary: "Build a PDF in the pinned container",
    flags: [["--out PATH", "Write the PDF to a file or directory"], ["--fresh", "Reset the build cache"], ["--executor NAME", "Select a build executor"], ["--json", "Emit a machine-readable result"]],
    example: "atex build paper.tex --out build",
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
