import { frameForPage, readFrameMap, type FrameRange } from "./beamer/framemap.ts";
// atex render (issue #5): a build with the render step; PNGs of a page range go to the state directory unless --out is given.
import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { build, fail, projectId, type AfterBuild, type BuildIo } from "./build.ts";
import { renderRender } from "./output.ts";
import { canonicalDirectory } from "./config.ts";
import { builtFloatMap, paperPreflight } from "./floats/command.ts";
import type { FloatTile, RenderJob } from "./protocol.ts";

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

export interface RenderReport { v: 1; status: "ok"; dir: string; pages: { page: number; path: string; frame?: number | null }[]; sheet: string | null; frameMap?: FrameRange[]; sheetFrames?: number[]; floats?: { label: string; page: number; path: string }[] }

/** The render entries a complete reply must hold: every page of the range that the PDF has, and the sheet when asked. */
export function missingRender(files: Map<string, Uint8Array>, jobname: string, job: RenderJob, pageCount: number): string[] {
  const last = Math.min(job.last, pageCount);
  const want: string[] = [];
  for (let page = job.first; page <= last; page++) want.push(`render/${jobname}-${page}.png`);
  if (job.sheet && last >= job.first) want.push(`render/${jobname}-sheet.png`);
  return want.filter(name => !files.has(name));
}

/**
 * Write the validated PNGs (names from the protocol allow-list: render/<jobname>-<page|sheet>.png) all or nothing. They are
 * staged in a private directory, then renamed into place; a destination that already exists is first moved into the
 * staging area, so any failure puts every earlier file back. In the default directory (clean), older PNGs are removed
 * only after the new set is in place. Rename replaces a symlink at a destination instead of following it.
 */
export class RestoreError extends Error {
  constructor(readonly files: string[], readonly kept: string, readonly dir: string) {
    super(`could not put back ${files.join(", ")}; the previous images are kept in ${kept}`);
  }
}

/** Stage the optional console manifest with the images and publish it last. */
export function writeRender(files: Map<string, Uint8Array>, dir: string, clean: boolean, rename: (from: string, to: string) => void = renameSync, pdfSha256?: string | null): RenderReport {
  mkdirSync(dir, { recursive: true });
  const stage = join(dir, `.atex-render-${randomUUID()}`);
  const backup = join(stage, "old");
  mkdirSync(backup, { recursive: true, mode: 0o700 });
  const entries = [...files].filter(([name]) => name.startsWith("render/")).map(([name, bytes]) => ({ base: basename(name), bytes }));
  const pages: RenderReport["pages"] = [];
  let sheet: string | null = null;
  for (const { base } of entries) {
    const match = /-(\d+)\.png$/.exec(base);
    if (match) pages.push({ page: Number(match[1]), path: join(dir, base) });
    else if (base.endsWith("-sheet.png")) sheet = join(dir, base);
  }
  pages.sort((a, b) => a.page - b.page);

  const identity = "render.json";
  const placed: string[] = [];
  const saved: string[] = [];
  const save = (base: string) => {
    const dest = join(dir, base);
    try {
      if (lstatSync(dest).isDirectory()) throw Object.assign(new Error(`${dest} is a directory`), { code: "EISDIR" });
      rename(dest, join(backup, base));
      saved.push(base);
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  };
  const place = (base: string) => {
    rename(join(stage, base), join(dir, base));
    placed.push(base);
  };
  try {
    for (const { base, bytes } of entries) writeFileSync(join(stage, base), bytes, { flag: "wx" });
    if (pdfSha256 !== undefined) {
      const manifest = { v: 1, pdfSha256, pages: pages.map(({ page, path }) => ({ page, file: basename(path) })) };
      writeFileSync(join(stage, identity), `${JSON.stringify(manifest)}\n`, { flag: "wx" });
      save(identity); // Hide the old association while its page paths are changing.
    }
    for (const { base } of entries) { save(base); place(base); }
    if (pdfSha256 !== undefined) place(identity);
  } catch (error) {
    const unrestored: string[] = [];
    for (const base of placed.reverse()) {
      try { rmSync(join(dir, base), { force: true }); } catch { unrestored.push(base); }
    }
    for (const base of saved.reverse()) {
      if (base === identity && unrestored.length) { unrestored.push(base); continue; }
      try { rename(join(backup, base), join(dir, base)); } catch { unrestored.push(base); }
    }
    // Restore the manifest only after every earlier page is back. Leave any surviving backups for recovery.
    if (unrestored.length) throw new RestoreError([...new Set(unrestored)], backup, dir);
    rmSync(stage, { recursive: true, force: true });
    throw error;
  }
  // The new set is published from here on: leftover cleanup never turns it into a failure.
  try { rmSync(stage, { recursive: true, force: true }); } catch { /* an empty staging directory is harmless */ }
  if (clean) {
    for (const e of readdirSync(dir)) {
      if (!e.endsWith(".png") || placed.includes(e)) continue;
      try { if (!lstatSync(join(dir, e)).isDirectory()) rmSync(join(dir, e), { force: true }); } catch { /* a stale image that cannot be removed stays */ }
    }
  }
  return { v: 1, status: "ok", dir, pages, sheet };
}

export async function renderCommand(args: string[], json: boolean, io: BuildIo & { cwd?: string; env?: Record<string, string | undefined> }, usage: (message: string) => number): Promise<number> {
  let main: string | undefined;
  let out: string | undefined;
  let range = { first: 1, last: 3 };
  let dpi = 110;
  let sheet = false;
  let frames: number[] | undefined;
  let labels: string[] | undefined;
  let floatSheet = false;
  let pagesExplicit = false;
  let executor: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    const value = args[i + 1];
    if (arg === "--sheet") sheet = true;
    else if (arg === "--floats" && !floatSheet) floatSheet = true;
    else if (arg === "--labels" && value !== undefined && !labels) {
      labels = value.split(",");
      if (labels.length > 200 || new Set(labels).size !== labels.length || labels.some(label => !/^[^{}\\%#,\s]{1,128}$/.test(label) || label.startsWith("-"))) {
        return usage("--labels takes distinct label names separated by commas (up to 200)");
      }
      i++;
    } else if (arg === "--pages" && value !== undefined) {
      const parsed = parsePages(value);
      if (!parsed) return usage(`--pages takes N or N-M with at most ${RENDER_PAGES_MAX} pages: ${value}`);
      range = parsed; pagesExplicit = true; i++;
    } else if (arg === "--frames" && value !== undefined) {
      if (frames) return usage("--frames may only be specified once");
      if (!/^[1-9][0-9]{0,4}(,[1-9][0-9]{0,4}){0,19}$/.test(value)) return usage("--frames takes up to 20 distinct frame numbers separated by commas");
      frames = value.split(",").map(Number);
      if (new Set(frames).size !== frames.length) return usage("--frames repeats a frame number");
      i++;
    } else if (arg === "--dpi" && value !== undefined) {
      if (!/^\d{2,3}$/.test(value) || Number(value) < 30 || Number(value) > 300) return usage(`--dpi takes a number from 30 to 300: ${value}`);
      dpi = Number(value); i++;
    } else if (arg === "--executor" && value !== undefined && !value.startsWith("-")) { executor = value; i++; }
    else if (arg === "--out" && value !== undefined && !value.startsWith("-")) { out = value; i++; }
    else if (!arg.startsWith("-") && main === undefined) main = arg;
    else return usage(`unknown or incomplete argument: ${arg}`);
  }
  if (frames && pagesExplicit) return usage("choose either --frames or --pages");
  if (labels && (frames || pagesExplicit || sheet || floatSheet)) return usage("choose --labels, --frames, --pages or --sheet --floats");
  if (floatSheet && (!sheet || frames || pagesExplicit)) return usage("--floats requires --sheet and cannot be used with --pages or --frames");
  const cwd = io.cwd ?? process.cwd();
  let render: RenderJob = { ...range, dpi, sheet, ...(frames ? { frames } : {}) };
  const tio = { ...io, tool: "atex render", json };
  const selection: { pages?: Set<number>; floats?: FloatTile[]; tree?: string; name?: string } = {};
  if (labels || floatSheet) {
    const refused = paperPreflight({ cwd, main, env: io.env }, tio);
    if (refused) return refused;
    const code = await build({
      cwd, main, executor, json, env: io.env, job: { check: true },
      after: ctx => {
        if (!ctx.ok) return fail(tio, 1, "the build failed before float placement could be read", "run atex log and fix the first error");
        if (ctx.cfg.slides) return fail(tio, 2, "float rendering is unavailable for Beamer", "use atex render --frames");
        const map = builtFloatMap(ctx);
        if (!map) return fail(tio, 3, "the build returned no auxiliary file for the float map", "rerun atex floats; if it repeats, run atex env check");
        if (floatSheet && map.rows.length > 200) return fail(tio, 1, "there are more than 200 floats for the contact sheet", "render selected floats with --labels");
        const chosen = labels ? labels.map(label => map.rows.find(row => row.label === label)) : map.rows;
        const count = ctx.result.outputs[0]?.pages;
        if (!chosen.length || chosen.some(row => row?.pdfPage == null || row.pdfPage < 1 || (count != null && row.pdfPage > count))) {
          return fail(tio, 1, "one or more requested floats have no known PDF page", "run atex floats, then choose labels with known PDF pages");
        }
        const tiles = chosen.map(row => ({ page: row!.pdfPage!, label: row!.label ?? `${row!.kind} ${row!.number}` }));
        const sorted = tiles.map(tile => tile.page).sort((a, b) => a - b);
        const first = sorted[0]!;
        const last = sorted.at(-1)!;
        if (labels && last - first >= RENDER_PAGES_MAX) return fail(tio, 1, "the requested float range spans more than 20 pages", "split the labels into narrower page groups");
        selection.pages = new Set(sorted);
        selection.floats = tiles;
        selection.tree = ctx.tree;
        selection.name = ctx.result.outputs[0]?.path;
        render = { first, last: floatSheet ? first : last, dpi, sheet, ...(floatSheet ? { floatSheet: tiles } : {}) };
        return 0;
      },
    }, tio);
    if (code) return code;
  }
  return build({
    cwd, main, executor, json, env: io.env, job: { render },
    after: (ctx: AfterBuild) => {
      if (!ctx.ok) return fail(tio, 1, "the build failed; no pages were rendered", `atex log, then fix the first error (the full log is ${join(ctx.last, "log")})`);
      if (selection.tree && (selection.tree !== ctx.tree || selection.name !== ctx.result.outputs[0]?.path)) {
        return fail(tio, 1, "the project changed between float mapping and rendering; no images were placed", "rerun atex render when the project is no longer being edited");
      }
      const jobname = ctx.result.outputs[0]?.path.slice(4, -4) ?? "";
      const count = ctx.result.outputs[0]?.pages ?? null;
      // Without a page count the reply cannot be checked for completeness.
      if (count === null) return fail(tio, 3, "the container did not report the page count, so the render cannot be verified; nothing was written", "rerun atex render; if it repeats, run atex env check and report it with the image version");
      if (selection.floats?.some(tile => tile.page > count)) {
        return fail(tio, 1, "the rendered PDF no longer contains every mapped float page; no images were placed", "rerun atex floats and check the map");
      }
      const map = readFrameMap(ctx.files, jobname, count);
      const notesOnly = ctx.cfg.variants[0]?.beamerNotes === "only";
      if (frames && !map.length) {
        return fail(tio, 1, "the deck produced no usable Beamer navigation map", "use --pages, or let Beamer write its .nav file and rebuild");
      }
      if (sheet && map.length > 200) return fail(tio, 1, "the deck exceeds the 200-frame contact sheet cap", "split the deck or render selected frames without --sheet");
      let missing: string[];
      if (frames) {
        const selected = map.filter(frame => frames.includes(frame.frame));
        const unknown = frames.filter(frame => frame > map.length);
        if (unknown.length) return fail(tio, 1, `requested frames ${unknown.join(", ")} do not exist in this ${map.length}-frame PDF`, "choose --frames within the PDF's frame count");
        if (selected.reduce((total, frame) => total + frame.last - frame.first + 1, 0) > RENDER_PAGES_MAX) {
          return fail(tio, 1, "the requested frames span more than 20 pages", "render fewer frames per command");
        }
        missing = selected.flatMap(frame => missingRender(ctx.files, jobname, { ...render, first: frame.first, last: frame.last, sheet: false }, count));
        const sheetName = `render/${jobname}-sheet.png`;
        if (sheet && !ctx.files.has(sheetName)) missing.push(sheetName);
      } else {
        if (range.first > count) return fail(tio, 1, `the PDF has ${count} pages, none in ${range.first}-${range.last}`, "choose --pages within the page count");
        missing = missingRender(ctx.files, jobname, render, count);
      }
      if (missing.length) {
        const omitted = ctx.result.omitted.find(o => missing.includes(o.path));
        return fail(tio, omitted ? 1 : 3, omitted ? `${omitted.path} is ${omitted.bytes} bytes, over its ${omitted.cap}-byte cap; nothing was written` : `the container returned an incomplete render (missing ${missing.join(", ")}); nothing was written`,
          omitted ? omitted.next : "rerun atex render; if it repeats, run atex env check and report it with the image version");
      }
      const defaultDir = resolve(ctx.cfg.stateDir, "projects", projectId(ctx.cfg.root), "render");
      let dir = out ? resolve(cwd, out) : defaultDir;
      let report: RenderReport;
      const selected = selection.pages;
      const outputs = selected ? new Map([...ctx.files].filter(([name]) => {
        if (!name.startsWith("render/")) return false;
        return floatSheet ? name.endsWith("-sheet.png") : selected.has(Number(/-(\d+)\.png$/.exec(name)?.[1]));
      })) : ctx.files;
      try {
        dir = canonicalDirectory(dir);
        const isDefault = dir === canonicalDirectory(defaultDir);
        const pdfSha256 = isDefault ? ctx.result.outputs[0]?.sha256 ?? null : undefined;
        report = writeRender(outputs, dir, isDefault, renameSync, pdfSha256);
      }
      catch (error) {
        if (error instanceof RestoreError) return fail(tio, 3, `could not write the page images, and ${error.message}`, `move the files in ${error.kept} back into ${error.dir}`);
        return fail(tio, 3, `could not write the page images or their render metadata (${(error as NodeJS.ErrnoException).code ?? String(error)})`, "check that the output directory is writable, or choose another --out");
      }
      if (map.length && !notesOnly) {
        report.pages = report.pages.map(page => ({ ...page, frame: frameForPage(map, page.page) }));
        report.frameMap = map;
        if (report.sheet && map.length) report.sheetFrames = map.map(frame => frame.frame);
      }
      if (labels && selection.floats) {
        report.floats = selection.floats.map(tile => ({ ...tile, path: report.pages.find(page => page.page === tile.page)!.path }));
      }
      // The validated container bytes that were just written, so a caller never rereads a path another render may replace.
      for (const path of [...report.pages.map(p => p.path), ...(report.sheet ? [report.sheet] : [])]) io.images?.(path, ctx.files.get(`render/${basename(path)}`)!);
      io.out(json ? `${JSON.stringify(report)}\n` : renderRender(report, io.stdout ?? {}));
      return 0;
    },
  }, tio);
}
