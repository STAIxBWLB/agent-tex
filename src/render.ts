// atex render (issue #5): a build with the render step; PNGs of a page range go to the state directory unless --out is given.
import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { build, fail, projectId, type AfterBuild, type BuildIo } from "./build.ts";
import { renderRender } from "./output.ts";
import type { RenderJob } from "./protocol.ts";

export const RENDER_PAGES_MAX = 20;

/** "3" or "1-3" into a page range; null when malformed or over the page cap. */
export function parsePages(spec: string): { first: number; last: number } | null {
  const m = /^(\d{1,5})(?:-(\d{1,5}))?$/.exec(spec);
  if (!m) return null;
  const first = Number(m[1]);
  const last = m[2] === undefined ? first : Number(m[2]);
  if (first < 1 || last < first || last - first >= RENDER_PAGES_MAX) return null;
  return { first, last };
}

export interface RenderReport { v: 1; status: "ok"; dir: string; pages: { page: number; path: string }[]; sheet: string | null }

/** The render entries a complete reply must hold: every page of the range that the PDF has, and the sheet when asked. */
export function missingRender(files: Map<string, Uint8Array>, jobname: string, job: RenderJob, pageCount: number | null): string[] {
  const last = pageCount === null ? job.first : Math.min(job.last, pageCount);
  const want: string[] = [];
  for (let page = job.first; page <= last; page++) want.push(`render/${jobname}-${page}.png`);
  if (job.sheet && last >= job.first) want.push(`render/${jobname}-sheet.png`);
  return want.filter(name => !files.has(name));
}

/**
 * Write the validated PNGs (names from the protocol allow-list: render/<jobname>-<page|sheet>.png). They are staged in a
 * private directory first and renamed into place, so a failed write leaves no partial set and a symlink at a destination
 * name is replaced, never followed.
 */
export function writeRender(files: Map<string, Uint8Array>, dir: string, clean: boolean): RenderReport {
  mkdirSync(dir, { recursive: true });
  const stage = join(dir, `.atex-render-${randomUUID()}`);
  mkdirSync(stage, { mode: 0o700 });
  const pages: { page: number; path: string }[] = [];
  let sheet: string | null = null;
  try {
    const entries = [...files].filter(([name]) => name.startsWith("render/"));
    for (const [name, bytes] of entries) writeFileSync(join(stage, basename(name)), bytes, { flag: "wx" });
    // The default directory belongs to atex: drop the PNGs of an earlier render so the listing matches this one.
    if (clean) for (const e of readdirSync(dir)) if (e.endsWith(".png")) rmSync(join(dir, e), { force: true });
    for (const [name] of entries) {
      const path = join(dir, basename(name));
      renameSync(join(stage, basename(name)), path);
      const m = /-(\d+)\.png$/.exec(name);
      if (m) pages.push({ page: Number(m[1]), path });
      else if (name.endsWith("-sheet.png")) sheet = path;
    }
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
  pages.sort((a, b) => a.page - b.page);
  return { v: 1, status: "ok", dir, pages, sheet };
}

export async function renderCommand(args: string[], json: boolean, io: BuildIo & { cwd?: string; env?: Record<string, string | undefined> }, usage: (message: string) => number): Promise<number> {
  let main: string | undefined;
  let out: string | undefined;
  let range = { first: 1, last: 3 };
  let dpi = 110;
  let sheet = false;
  let executor: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    const value = args[i + 1];
    if (arg === "--sheet") sheet = true;
    else if (arg === "--pages" && value !== undefined) {
      const parsed = parsePages(value);
      if (!parsed) return usage(`--pages takes N or N-M with at most ${RENDER_PAGES_MAX} pages: ${value}`);
      range = parsed; i++;
    } else if (arg === "--dpi" && value !== undefined) {
      if (!/^\d{2,3}$/.test(value) || Number(value) < 30 || Number(value) > 300) return usage(`--dpi takes a number from 30 to 300: ${value}`);
      dpi = Number(value); i++;
    } else if (arg === "--executor" && value !== undefined && !value.startsWith("-")) { executor = value; i++; }
    else if (arg === "--out" && value !== undefined && !value.startsWith("-")) { out = value; i++; }
    else if (!arg.startsWith("-") && main === undefined) main = arg;
    else return usage(`unknown or incomplete argument: ${arg}`);
  }
  const cwd = io.cwd ?? process.cwd();
  const render: RenderJob = { ...range, dpi, sheet };
  const tio = { ...io, tool: "atex render", json };
  return build({
    cwd, main, executor, json, env: io.env, job: { render },
    after: (ctx: AfterBuild) => {
      if (!ctx.ok) return fail(tio, 1, "the build failed; no pages were rendered", `atex log, then fix the first error (the full log is ${join(ctx.last, "log")})`);
      const jobname = ctx.result.outputs[0]?.path.slice(4, -4) ?? "";
      const count = ctx.result.outputs[0]?.pages ?? null;
      if (count !== null && range.first > count) return fail(tio, 1, `the PDF has ${count} pages, none in ${range.first}-${range.last}`, "choose --pages within the page count");
      const missing = missingRender(ctx.files, jobname, render, ctx.result.outputs[0]?.pages ?? null);
      if (missing.length) {
        const omitted = ctx.result.omitted.find(o => missing.includes(o.path));
        return fail(tio, omitted ? 1 : 3, omitted ? `${omitted.path} is ${omitted.bytes} bytes, over its ${omitted.cap}-byte cap; nothing was written` : `the container returned an incomplete render (missing ${missing.join(", ")}); nothing was written`,
          omitted ? omitted.next : "rerun atex render; if it repeats, run atex env check and report it with the image version");
      }
      const dir = out ? resolve(cwd, out) : join(ctx.cfg.stateDir, "projects", projectId(ctx.cfg.root), "render");
      let report: RenderReport;
      try { report = writeRender(ctx.files, dir, !out); }
      catch (error) { return fail(tio, 3, `could not write the page images (${(error as NodeJS.ErrnoException).code ?? String(error)})`, "check that the output directory is writable, or choose another --out"); }
      io.out(json ? `${JSON.stringify(report)}\n` : renderRender(report, io.stdout ?? {}));
      return 0;
    },
  }, tio);
}
