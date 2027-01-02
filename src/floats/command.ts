import { join, resolve } from "node:path";
import { build, fail, type AfterBuild, type BuildIo } from "../build.ts";
import { ConfigError, loadConfig } from "../config.ts";
import { sentReader, sentTexFiles, warnUnread } from "../check/run.ts";
import { renderFloats } from "../output.ts";
import { floatMap, type FloatMap } from "./map.ts";

import { floatEvidence, floatSources } from "./evidence.ts";

/** `unread` gets the sent sources that changed during the build or are too large, whose references the map lacks. */
export function builtFloatMap(ctx: AfterBuild, unread = new Set<string>()): FloatMap | null {
  const name = ctx.result.outputs[0]?.path.slice(4, -4);
  if (!name) return null;
  const { aux, bbox, links } = floatEvidence(ctx.files, name, ctx.result.tools);
  if (aux === null) return null;
  const read = sentReader(ctx.sent, unread);
  return floatMap({ aux, bbox, links, sources: floatSources(sentTexFiles(ctx.sent), file => read(`src/${file}`)) });
}

export function paperPreflight(options: { cwd: string; main?: string; env?: Record<string, string | undefined> }, io: BuildIo): number {
  try {
    if (loadConfig(options).slides) return fail(io, 2, "float mapping and rendering are unavailable for Beamer", "use atex render --frames");
  } catch (error) {
    if (error instanceof ConfigError) return fail(io, 2, error.message, error.next);
    throw error;
  }
  return 0;
}

export async function floatsCommand(args: string[], json: boolean, io: BuildIo & { cwd: string; env?: Record<string, string | undefined> }, usage: (message: string) => number): Promise<number> {
  let dir: string | undefined;
  let main: string | undefined;
  let executor: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    const value = args[i + 1];
    if (arg === "--main" && value && !value.startsWith("-") && main === undefined) { main = value; i++; }
    else if (arg === "--executor" && value && !value.startsWith("-") && executor === undefined) { executor = value; i++; }
    else if (!arg.startsWith("-") && dir === undefined) dir = arg;
    else return usage(`unknown, repeated or incomplete argument: ${arg}`);
  }
  const cwd = resolve(io.cwd, dir ?? ".");
  const tio = { ...io, tool: "atex floats", json };
  const options = { cwd, main, env: io.env };
  const refused = paperPreflight(options, tio);
  if (refused) return refused;
  return build({
    ...options, executor, json, job: { check: true },
    after: ctx => {
      if (!ctx.ok) return fail(tio, 1, "the build failed; no float map was produced", `atex log, then fix the first error (the full log is ${join(ctx.last, "log")})`);
      if (ctx.cfg.slides) return fail(tio, 2, "float maps are unavailable for Beamer", "use atex render --frames for a Beamer project");
      const unread = new Set<string>();
      const map = builtFloatMap(ctx, unread);
      if (!map) return fail(tio, 3, "the build returned no auxiliary file for the float map", "rerun atex floats; if it repeats, run atex env check");
      warnUnread(unread, "atex floats", json, tio);
      tio.out(json ? `${JSON.stringify({ v: 1, ...map })}\n` : renderFloats(map, tio.stdout));
      return 0;
    },
  }, tio);
}
