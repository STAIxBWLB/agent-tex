import { join, resolve } from "node:path";
import { build, fail, type AfterBuild, type BuildIo } from "../build.ts";
import { projectReader, projectTexFiles } from "../check/run.ts";
import { renderFloats } from "../output.ts";
import { floatMap, type FloatMap } from "./map.ts";

import { floatEvidence, floatSources } from "./evidence.ts";

export function builtFloatMap(ctx: AfterBuild): FloatMap | null {
  const name = ctx.result.outputs[0]?.path.slice(4, -4);
  if (!name) return null;
  const { aux, bbox, links } = floatEvidence(ctx.files, name, ctx.result.tools);
  if (aux === null) return null;
  return floatMap({ aux, bbox, links, sources: floatSources(() => projectTexFiles(ctx.cfg), projectReader(ctx.cfg.root)) });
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
  return build({
    cwd, ...(main ? { main: resolve(cwd, main) } : {}), executor, json, env: io.env, job: { check: true },
    after: ctx => {
      if (!ctx.ok) return fail(tio, 1, "the build failed; no float map was produced", `atex log, then fix the first error (the full log is ${join(ctx.last, "log")})`);
      if (ctx.cfg.slides) return fail(tio, 2, "float maps are unavailable for Beamer", "use atex render --frames for a Beamer project");
      const map = builtFloatMap(ctx);
      if (!map) return fail(tio, 3, "the build returned no auxiliary file for the float map", "rerun atex floats; if it repeats, run atex env check");
      tio.out(json ? `${JSON.stringify({ v: 1, ...map })}\n` : renderFloats(map, tio.stdout));
      return 0;
    },
  }, tio);
}
