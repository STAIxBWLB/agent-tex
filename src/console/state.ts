// Console state (issue #13): the listed projects, what the last build left in the state directory, and page notes.
// Everything here reads the state directory and the declared output PDFs only; nothing reads the working folder.
import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, existsSync, fstatSync, mkdirSync, openSync, readSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { lock, projectId, type Receipt } from "../build.ts";
import type { CheckReport } from "../check/run.ts";
import { ConfigError, loadConfig, readBounded, type Config } from "../config.ts";
import type { Result } from "../protocol.ts";

type Env = Record<string, string | undefined>;
const JSON_MAX = 8 << 20;
export const ASSET_MAX = 32_000_000;
export const NOTES_MAX = 500;
export const NOTE_TEXT_MAX = 4000;

export interface Note {
  id: string; project: string; variant: string | null; page: number; rect: [number, number, number, number] | null;
  text: string; under: string | null; pdfSha256: string | null; createdAt: string; author: string; state: "open" | "resolved";
}

export interface ProjectView {
  root: string; id: string; error?: string; cfg?: Config; last: string; renderDir: string;
  result: Result | null; receipt: Receipt | null; check: (CheckReport & { pdfSha256?: string | null; bboxSha256?: string | null }) | null;
}

const home = (env: Env) => env.HOME || homedir();
export const projectsFile = (env: Env) => join(env.XDG_CONFIG_HOME || join(home(env), ".config"), "atex", "console.json");

function readJson<T>(path: string, max = JSON_MAX): T | null {
  try { return JSON.parse(readBounded(path, max, basename(path))) as T; } catch { return null; }
}

/** Write through a sibling temporary file and a rename, so a reader never sees half a file. */
function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temp = `${path}.${randomUUID()}.tmp`;
  writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { flag: "wx", mode: 0o600 });
  renameSync(temp, path);
}

export function listProjects(env: Env): string[] {
  const data = readJson<{ v?: unknown; projects?: unknown }>(projectsFile(env), 1 << 20);
  return Array.isArray(data?.projects) ? data.projects.filter((p): p is string => typeof p === "string" && p.startsWith("/")).slice(0, 200) : [];
}

export function saveProjects(env: Env, projects: string[]): void {
  writeJson(projectsFile(env), { v: 1, projects });
}

export function projectView(root: string, env: Env): ProjectView {
  let cfg: Config;
  try { cfg = loadConfig({ cwd: root, env }); }
  catch (error) {
    const message = error instanceof ConfigError ? error.message : `cannot read the project (${(error as NodeJS.ErrnoException).code ?? "error"})`;
    return { root, id: projectId(root), error: message, last: "", renderDir: "", result: null, receipt: null, check: null };
  }
  const dir = join(cfg.stateDir, "projects", projectId(cfg.root));
  const last = join(dir, "last");
  return {
    root: cfg.root, id: projectId(cfg.root), cfg, last, renderDir: join(dir, "render"),
    result: readJson<Result>(join(last, "result.json")), receipt: readJson<Receipt>(join(last, "receipt.json")), check: readJson<CheckReport>(join(last, "check.json")),
  };
}

/** A regular file read whole, refusing links, special files and anything over `max` bytes. */
export function readFileBounded(path: string, max = ASSET_MAX): Uint8Array | null {
  let fd: number;
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); } catch { return null; }
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > max) return null;
    const data = Buffer.alloc(st.size);
    let off = 0;
    for (let n; off < data.length && (n = readSync(fd, data, off, data.length - off, off)) > 0;) off += n;
    return data.subarray(0, off);
  } finally { closeSync(fd); }
}

/** Width and height from a PNG's IHDR chunk, or null for anything else. */
export function pngSize(bytes: Uint8Array): { width: number; height: number } | null {
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (bytes.length < 24 || !sig.every((b, i) => bytes[i] === b)) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const width = view.getUint32(16);
  const height = view.getUint32(20);
  return width && height ? { width, height } : null;
}

/**
 * The render folder when it is where the state directory puts it: its canonical path must be the state directory's own
 * projects/<id>/render, so a linked folder or ancestor cannot lead outside the state.
 */
export function renderFolder(view: ProjectView): string | null {
  if (!view.cfg) return null;
  try {
    const expected = join(realpathSync(view.cfg.stateDir), "projects", view.id, "render");
    return realpathSync(view.renderDir) === expected ? expected : null;
  } catch { return null; }
}

/** What atex render last wrote to the default folder: the PDF those PNGs show and its pages (render.json). */
export function renderedPages(view: ProjectView): { pdfSha256: string | null; pages: { page: number; file: string }[] } {
  const dir = renderFolder(view);
  const data = dir ? readJson<{ pdfSha256?: unknown; pages?: unknown }>(join(dir, "render.json"), 1 << 20) : null;
  // Pages without the PDF they show are never offered: a note must name the images it was drawn on.
  if (!data || !Array.isArray(data.pages) || typeof data.pdfSha256 !== "string" || !/^[0-9a-f]{64}$/.test(data.pdfSha256)) return { pdfSha256: null, pages: [] };
  const pages = (data.pages as { page?: unknown; file?: unknown }[]).flatMap(p =>
    Number.isInteger(p.page) && typeof p.file === "string" && /^[A-Za-z0-9._-]{1,200}-\d{1,5}\.png$/.test(p.file) ? [{ page: p.page as number, file: p.file }] : []);
  return { pdfSha256: typeof data.pdfSha256 === "string" && /^[0-9a-f]{64}$/.test(data.pdfSha256) ? data.pdfSha256 : null, pages: pages.sort((a, b) => a.page - b.page).slice(0, 100) };
}

/** A file of the render folder by a name render.json lists for the PDF `pdfSha256`, read only inside that folder. */
export function readRendered(view: ProjectView, file: string, pdfSha256: string): Uint8Array | null {
  const dir = renderFolder(view);
  const rendered = renderedPages(view);
  if (!dir || rendered.pdfSha256 !== pdfSha256 || !rendered.pages.some(p => p.file === file)) return null;
  try { if (!realpathSync(join(dir, file)).startsWith(dir + sep)) return null; } catch { return null; }
  const bytes = readFileBounded(join(dir, file));
  // The writer removes the manifest before replacing PNGs. Refuse bytes if the requested render no longer exists.
  const current = renderedPages(view);
  return current.pdfSha256 === pdfSha256 && current.pages.some(page => page.file === file) ? bytes : null;
}

/** The words of one page of `pdftotext -bbox` output whose centre lies in a rectangle normalized to the page. */
export function textUnder(html: string, page: number, rect: [number, number, number, number] | null): string | null {
  const pages = html.split(/<page /).slice(1);
  const body = pages[page - 1];
  if (body === undefined) return null;
  const size = /^width="([\d.]+)" height="([\d.]+)"/.exec(body);
  if (!size) return null;
  const [w, h] = [Number(size[1]), Number(size[2])];
  const [x0, y0, x1, y1] = rect ?? [0, 0, 1, 1];
  const words: string[] = [];
  for (const m of body.matchAll(/<word xMin="(-?[\d.]+)" yMin="(-?[\d.]+)" xMax="(-?[\d.]+)" yMax="(-?[\d.]+)">([^<]*)<\/word>/g)) {
    const cx = (Number(m[1]) + Number(m[3])) / 2 / w;
    const cy = (Number(m[2]) + Number(m[4])) / 2 / h;
    if (cx >= x0 && cx <= x1 && cy >= y0 && cy <= y1) words.push(m[5]!.replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, "\""));
  }
  return words.join(" ").slice(0, NOTE_TEXT_MAX);
}

const notesFile = (view: ProjectView) => join(dirname(view.last), "notes.json");

export class NotesError extends Error {
  constructor(message: string, readonly next: string) { super(message); }
}

/** The notes; an existing store that cannot be read is an error, never an empty list. */
export function loadNotes(view: ProjectView): Note[] {
  if (!view.last || !existsSync(notesFile(view))) return [];
  const data = readJson<{ notes?: unknown }>(notesFile(view));
  if (!data || !Array.isArray(data.notes)) throw new NotesError(`${notesFile(view)} cannot be read`, "restore it from a backup or move it away; atex never overwrites it");
  return (data.notes as Note[]).slice(0, NOTES_MAX);
}

/** Read, change and write the notes under a lock on their folder, so concurrent writers never lose an update. */
function updateNotes<T>(view: ProjectView, change: (notes: Note[]) => T): T {
  const dir = dirname(notesFile(view));
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  let release: (() => void) | null = null;
  for (let i = 0; i < 50 && !release; i++) {
    release = lock(dir);
    if (!release) Bun.sleepSync(20);
  }
  if (!release) throw new NotesError("another atex process is changing the notes", "try again in a moment");
  try {
    const notes = loadNotes(view);
    const result = change(notes);
    writeJson(notesFile(view), { v: 1, notes });
    return result;
  } finally { release(); }
}

/** The current PDF's hash: a note with another one was written against an earlier build. */
export const currentPdf = (view: ProjectView) => view.receipt?.outputs?.[0]?.sha256 ?? null;

/**
 * A note on a page of the rendered PDF `pdfSha256`. The text under it comes from the word boxes of the same PDF only
 * (check.json names the PDF bbox.html belongs to). At the cap, the oldest resolved note makes room; with none, it refuses.
 */
export function addNote(view: ProjectView, fields: { page: number; rect: Note["rect"]; text: string; author: string; pdfSha256: string | null }): Note | string {
  const text = fields.text.trim();
  if (!text || text.length > NOTE_TEXT_MAX) return `a note needs 1 to ${NOTE_TEXT_MAX} characters`;
  const bboxDigest = fields.pdfSha256 && view.check?.pdfSha256 === fields.pdfSha256 ? view.check.bboxSha256 : null;
  const bbox = bboxDigest ? readFileBounded(join(view.last, "bbox.html"), 64 << 20) : null;
  const matched = bbox && createHash("sha256").update(bbox).digest("hex") === bboxDigest;
  const note: Note = {
    id: randomUUID().slice(0, 8), project: view.root, variant: view.cfg?.variants[0]?.name ?? null, page: fields.page, rect: fields.rect, text,
    under: matched ? textUnder(new TextDecoder().decode(bbox), fields.page, fields.rect) : null,
    pdfSha256: fields.pdfSha256, createdAt: new Date().toISOString(), author: fields.author, state: "open",
  };
  return updateNotes(view, notes => {
    if (notes.length >= NOTES_MAX) {
      const oldest = notes.findIndex(n => n.state === "resolved");
      if (oldest < 0) return `the project has ${NOTES_MAX} open notes; resolve some with atex notes resolve ID`;
      notes.splice(oldest, 1);
    }
    notes.push(note);
    return note;
  });
}

export function resolveNote(view: ProjectView, id: string): Note | null {
  return updateNotes(view, notes => {
    const note = notes.find(n => n.id === id);
    if (note) note.state = "resolved";
    return note ?? null;
  });
}

export const stale = (view: ProjectView, note: Note) => note.pdfSha256 !== null && note.pdfSha256 !== currentPdf(view);
export const projectRoot = (dir: string) => resolve(dir);
