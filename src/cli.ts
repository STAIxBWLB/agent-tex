import { cache } from "./cache.ts";
import { ConfigError, userConfig } from "./config.ts";
import { checkExecutor, ExecutorError, selectExecutor } from "./executor/select.ts";
import { build } from "./build.ts";
import { envCheck, envPull, exec, type Exec } from "./env.ts";
import type { Runner } from "./executor/docker.ts";
import { imageRef, IMAGE, type ImagePin } from "./image.ts";
import { adoptCommand } from "./adopt/command.ts";
import { aresCommand } from "./ares/build.ts";
import { checkCommand } from "./check/run.ts";
import { cleanCommand } from "./clean.ts";
import { compareCommand } from "./compare.ts";
import { guidelinesCommand, newCommand, templateCommand } from "./new.ts";
import { logCommand } from "./log/command.ts";
import { manifest } from "./manifest.ts";
import { floatsCommand } from "./floats/command.ts";
import { packCommand } from "./pack.ts";
import { watchCommand } from "./watch.ts";
import { serveMcp } from "./mcp.ts";
import { setupCommand } from "./setup.ts";
import { consoleCommand, notesCommand } from "./console/command.ts";
import { skillCommand } from "./skill.ts";
import { renderCommand } from "./render.ts";
import { colorError, renderEnv, renderFields, renderError, renderHelp, type OutputStream } from "./output.ts";
import { version } from "../package.json";

// `image` exists so CI can drive the real CLI path against a small pinned image; the CLI itself always uses IMAGE.
// `run` and `cli` let tests drive build without a container runtime.
export interface Io { out: (text: string) => void; err: (text: string) => void; exec: Exec; image?: ImagePin; run?: Runner; cli?: string; stdout?: OutputStream; stderr?: OutputStream; cwd?: string; env?: Record<string, string | undefined>; /** Issue #9 AC2: receives each PNG atex render wrote, path and bytes, while the project lock is held. */ images?: (path: string, data: Uint8Array) => void; }

const defaultIo: Io = {
  out: text => process.stdout.write(text), err: text => process.stderr.write(text), exec,
  get stdout() { return { isTTY: process.stdout.isTTY, columns: process.stdout.columns }; },
  get stderr() { return { isTTY: process.stderr.isTTY, columns: process.stderr.columns }; },
};

function usageError(io: Io, message: string, json: boolean, tool = "atex"): number {
  io.err(json ? `${tool}: ${message}\n  next: atex --help\n` : renderError(message, "atex --help", io.stderr, tool));
  return 2;
}

export async function main(argv: string[], io: Io = defaultIo): Promise<number> {
  const json = argv.includes("--json");
  const colorArgs = argv.filter(arg => arg.startsWith("--color="));
  const color = colorArgs.at(-1)?.slice("--color=".length);
  const invalid = colorError(color);
  if (invalid) return usageError(io, `invalid --color value ${color}; use auto, always or never`, json);
  io = { ...io, stdout: { ...io.stdout, color: json ? "never" : color }, stderr: { ...io.stderr, color: json ? "never" : color } };
  const args = argv.filter(arg => arg !== "--json" && !arg.startsWith("--color="));
  if (args.length === 0 || args[0] === "help" || args[0] === "--help" || args[0] === "-h") {
    const command = args[0] === "help" ? args.slice(1).join(" ") : "";
    const help = renderHelp(command, io.stdout ?? {});
    if (help === undefined) return usageError(io, `unknown help topic: ${command}`, json);
    io.out(help);
    return 0;
  }
  if (args.length === 1 && args[0] === "--version") {
    io.out(`${version}\n`);
    return 0;
  }
  if (args[0] === "build") return buildCommand(args.slice(1), json, io);
  const usageOf = (tool: string) => (message: string) => usageError(io, message, json, tool);
  const cmdIo = { ...io, cwd: io.cwd ?? process.cwd() };
  if (args[0] === "new") return newCommand(args.slice(1), json, cmdIo, usageOf("atex new"));
  if (args[0] === "template") return templateCommand(args.slice(1), json, cmdIo, usageOf("atex template"));
  if (args[0] === "guidelines") return guidelinesCommand(args.slice(1), json, cmdIo, usageOf("atex guidelines"));
  if (args[0] === "check") return checkCommand(args.slice(1), json, cmdIo, usageOf("atex check"));
  if (args[0] === "render") return renderCommand(args.slice(1), json, cmdIo, usageOf("atex render"));
  if (args[0] === "compare") return compareCommand(args.slice(1), json, cmdIo, usageOf("atex compare"));
  if (args[0] === "floats") return floatsCommand(args.slice(1), json, cmdIo, usageOf("atex floats"));
  if (args[0] === "pack") return packCommand(args.slice(1), json, cmdIo, usageOf("atex pack"));
  if (args[0] === "watch") {
    const stop = new AbortController();
    const abort = () => stop.abort();
    process.once("SIGINT", abort);
    process.once("SIGTERM", abort);
    try { return await watchCommand(args.slice(1), json, cmdIo, usageOf("atex watch"), stop.signal); }
    finally { process.off("SIGINT", abort); process.off("SIGTERM", abort); }
  }
  if (args[0] === "adopt") return adoptCommand(args.slice(1), json, cmdIo, usageOf("atex adopt"));
  if (args[0] === "clean") return cleanCommand(args.slice(1), json, cmdIo, usageOf("atex clean"));
  if (args[0] === "ares") return aresCommand(args.slice(1), json, cmdIo, usageOf("atex ares build"));
  if (args[0] === "console") return consoleCommand(args.slice(1), json, cmdIo, usageOf("atex console"));
  if (args[0] === "notes") return notesCommand(args.slice(1), json, cmdIo, usageOf("atex notes"));
  if (args[0] === "setup") return setupCommand(args.slice(1), json, cmdIo, usageOf("atex setup"));
  if (args[0] === "skill") return skillCommand(args.slice(1), json, cmdIo, usageOf("atex skill"));
  if (args[0] === "mcp" || args[0] === "manifest") {
    if (args.length > 1) return usageError(io, `unknown argument: ${args[1]}`, json, `atex ${args[0]}`);
    if (args[0] === "mcp") { await serveMcp(main, io); return 0; }
    const value = manifest();
    io.out(json ? `${JSON.stringify(value)}\n` : renderFields("manifest", [
      ["version", value.version], ["image", value.image.ref], ["commands", value.commands.map(c => c.name).join(", ")],
      ["tools", value.mcp.tools.map(t => t.name).join(", ")], ["formats", Object.entries(value.formats).map(([k, v]) => `${k} ${v}`).join(", ")],
    ], io.stdout));
    return 0;
  }
  if (args[0] === "log") return logCommand(args.slice(1), { cwd: io.cwd ?? process.cwd(), json, env: io.env }, io);
  const [command, sub, ...rest] = args;
  if (command === "executor" && sub === "check" && rest.length <= 1 && !rest[0]?.startsWith("-")) {
    return executorCommand("check", rest[0], json, io);
  }
  if (command === "cache" && (sub === "list" || sub === "prune")) {
    if (rest.length === 0) return executorCommand(sub, undefined, json, io);
    if (rest.length === 2 && rest[0] === "--executor" && !rest[1]?.startsWith("-")) {
      return executorCommand(sub, rest[1], json, io);
    }
  }
  if (command !== "env" || (sub !== "check" && sub !== "pull") || rest.length) {
    return usageError(io, `unknown command or argument: ${args.join(" ")}`, json);
  }
  const image = io.image ?? IMAGE;
  const report = sub === "check" ? await envCheck(io.exec, image) : await envPull(io.exec, image);
  io.out(json ? `${JSON.stringify(report)}\n` : renderEnv(report, io.stdout ?? {}, sub));
  return report.status === "ready" ? 0 : 3;
}

async function buildCommand(args: string[], json: boolean, io: Io): Promise<number> {
  let main: string | undefined;
  let out: string | undefined;
  let fresh = false;
  let executor: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--fresh") fresh = true;
    else if (arg === "--out" && args[i + 1] !== undefined && !args[i + 1]!.startsWith("-")) out = args[++i];
    else if (arg === "--executor" && args[i + 1] !== undefined && !args[i + 1]!.startsWith("-")) executor = args[++i];
    else if (!arg.startsWith("-") && main === undefined) main = arg;
    else {
      return usageError(io, `unknown or incomplete argument: ${arg}`, json, "atex build");
    }
  }
  return build({ cwd: io.cwd ?? process.cwd(), main, out, fresh, executor, json, env: io.env }, io);
}

async function executorCommand(action: "check" | "list" | "prune", name: string | undefined, json: boolean, io: Io): Promise<number> {
  const tool = action === "check" ? "executor check" : `cache ${action}`;
  try {
    const executor = await selectExecutor(name, userConfig(), process.env, io.exec);
    if (action === "check") {
      const report = await checkExecutor(executor, imageRef(io.image ?? IMAGE), io.exec);
      io.out(json ? `${JSON.stringify(report)}\n` : renderFields(tool, [
        ["executor", report.executor], ["status", report.status], ["runtime", report.runtimeVersion ?? "unknown"],
        ["volume driver", report.volumeDriver ?? "unknown"], ["image", report.image],
        ["image present", String(report.imagePresent)], ["networkIsolated", String(report.networkIsolated)],
        ...(report.detail ? [["detail", report.detail]] as const : []),
      ], io.stdout));
      return report.status === "ready" ? 0 : 3;
    }
    const report = await cache(executor, action, io.exec);
    io.out(json ? `${JSON.stringify(report)}\n` : renderFields(tool, [
      ["executor", report.executor], ["volumes", report.volumes.join(", ") || "none"],
      ...(action === "prune" ? [["removed", report.removed.join(", ") || "none"], ["retained", report.retained.join(", ") || "none"]] as const : []),
    ], io.stdout));
    return report.retained.length > 0 ? 3 : 0;
  } catch (error) {
    if (!(error instanceof ConfigError || error instanceof ExecutorError)) throw error;
    const next = error instanceof ConfigError ? error.next : "check that the selected runtime is running and accessible";
    io.err(json ? `atex ${tool}: ${error.message}\n  next: ${next}\n` : renderError(error.message, next, io.stderr, `atex ${tool}`));
    return error instanceof ConfigError ? 2 : 3;
  }
}
