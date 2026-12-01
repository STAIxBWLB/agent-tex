import { build } from "./build.ts";
import { envCheck, envPull, exec, type Exec } from "./env.ts";
import type { Runner } from "./executor/docker.ts";
import { IMAGE, type ImagePin } from "./image.ts";
import { logCommand } from "./log/command.ts";
import { colorError, renderEnv, renderError, renderHelp, type OutputStream } from "./output.ts";
import { version } from "../package.json";

// `image` exists so CI can drive the real CLI path against a small pinned image; the CLI itself always uses IMAGE.
// `run` and `cli` let tests drive build without a container runtime.
export interface Io { out: (text: string) => void; err: (text: string) => void; exec: Exec; image?: ImagePin; run?: Runner; cli?: string; stdout?: OutputStream; stderr?: OutputStream; cwd?: string; env?: Record<string, string | undefined> }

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
  if (args[0] === "log") return logCommand(args.slice(1), { cwd: io.cwd ?? process.cwd(), json, env: io.env }, io);
  const [command, sub, ...rest] = args;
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
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--fresh") fresh = true;
    else if (arg === "--out" && args[i + 1] !== undefined && !args[i + 1]!.startsWith("-")) out = args[++i];
    else if (!arg.startsWith("-") && main === undefined) main = arg;
    else {
      return usageError(io, `unknown or incomplete argument: ${arg}`, json, "atex build");
    }
  }
  return build({ cwd: process.cwd(), main, out, fresh, json }, io);
}
