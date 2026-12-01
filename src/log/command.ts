// atex log (issue #5): diagnostics and the raw log of the last build, read from the state directory.
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { projectId } from "../build.ts";
import { ConfigError, loadConfig } from "../config.ts";
import { renderError, renderLog, type OutputStream } from "../output.ts";
import { parseLog } from "./parse.ts";

export interface LogIo { out: (text: string) => void; err: (text: string) => void; stdout?: OutputStream; stderr?: OutputStream }
export interface LogOptions { cwd: string; json: boolean; env?: Record<string, string | undefined> }

const MAX_LOG = 64 * 1024 * 1024;

function fail(io: LogIo, json: boolean, code: number, what: string, next: string): number {
  io.err(json ? `atex log: ${what}\n  next: ${next}\n` : renderError(what, next, io.stderr, "atex log"));
  return code;
}

export function logCommand(args: string[], opts: LogOptions, io: LogIo): number {
  if (args.length) return fail(io, opts.json, 2, `unknown argument: ${args[0]}`, "atex help log");
  let dir: string;
  try {
    const cfg = loadConfig({ cwd: opts.cwd, env: opts.env });
    dir = join(cfg.stateDir, "projects", projectId(cfg.root), "last");
  } catch (error) {
    if (error instanceof ConfigError) return fail(io, opts.json, 2, error.message, error.next);
    throw error;
  }
  const file = join(dir, "log");
  if (!existsSync(file)) return fail(io, opts.json, 2, "no build log for this project yet", "atex build");
  if (statSync(file).size > MAX_LOG) return fail(io, opts.json, 1, `the last build log is over ${MAX_LOG} bytes`, `read ${file} directly`);
  const raw = readFileSync(file, "utf8");
  const report = parseLog(raw);
  io.out(opts.json ? `${JSON.stringify({ ...report, log: file, raw })}\n` : renderLog(report, raw, file, io.stdout ?? {}));
  return 0;
}
