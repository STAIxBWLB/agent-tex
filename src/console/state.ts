// Console state (issue #13): the listed projects, what the last build left in the state directory, and page notes.
// Everything here reads the state directory and the declared output PDFs only; nothing reads the working folder.
import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { lock, projectId, type Receipt } from "../build.ts";
import type { CheckedPdf, CheckReport } from "../check/run.ts";
import { canonicalDirectory, ConfigError, loadConfig } from "../config.ts";
import { OUTPUT_CAPS, type Result } from "../protocol.ts";

type Env = Record<string, string | undefined>;
const JSON_MAX = 8 << 20;
const NOTES_JSON_MAX = 32 << 20;
export const ASSET_MAX = OUTPUT_CAPS.png;
export const PROJECTS_MAX = 200;
export const NOTES_MAX = 500;
export const NOTE_TEXT_MAX = 4000;
/** The Build panel's findings. atex check keeps no more than these, so that its report stays below JSON_MAX. */
export const CHECK_FINDINGS_MAX = 500;
export const CHECK_MESSAGE_MAX = 2000;

export interface Note {
  id: string; project: string; variant: string | null; page: number; rect: [number, number, number, number] | null;
  text: string; under: string | null; pdfSha256: string | null; createdAt: string; author: string; state: "open" | "resolved";
}

export interface ConsoleProject { root: string; stateDir: string; outputs: string[]; variant: string | null }
type ProjectEntry = ConsoleProject | string;
/** What atex check keeps for the Build panel: the report without what only the command prints. */
type ConsoleCheck = Omit<CheckReport, "errors" | "frameMaps"> & { pdfSha256?: string | null; checked?: CheckedPdf[]; bboxSha256?: string | null; buildId?: string; sourceTreeSha256?: string };

export interface ProjectView {
  root: string; id: string; error?: string; project?: ConsoleProject; last: string; renderDir: string;
  result: (Result & { buildId?: string; sourceTreeSha256?: string }) | null; receipt: Receipt | null; check: ConsoleCheck | null;
}

const home = (env: Env) => env.HOME || homedir();
export const projectsFile = (env: Env) => join(env.XDG_CONFIG_HOME || join(home(env), ".config"), "atex", "console.json");

function readJson<T>(path: string, max = JSON_MAX): T | null {
  try {
    const bytes = readFileBounded(path, max);
    return bytes ? JSON.parse(new TextDecoder().decode(bytes)) as T : null;
  } catch { return null; }
}

function absent(path: string): boolean {
  try { lstatSync(path); return false; }
  catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT"; }
}

/** Write through a sibling temporary file and a rename, so a reader never sees half a file. */
function writeJson(path: string, value: unknown, notesLimit?: number): void {
  const payload = `${JSON.stringify(value, null, 2)}\n`;
  if (notesLimit !== undefined && Buffer.byteLength(payload) > notesLimit) {
    throw new NotesError("the notes have reached the storage size limit", "back up the notes before starting a new store");
  }
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temp = `${path}.${randomUUID()}.tmp`;
  writeFileSync(temp, payload, { flag: "wx", mode: 0o600 });
  renameSync(temp, path);
}

export const entryRoot = (entry: ProjectEntry): string => typeof entry === "string" ? entry : entry.root;
const absolute = (value: unknown): value is string => typeof value === "string" && isAbsolute(value) && !value.includes("\0");

function isProjectEntry(value: unknown): value is ProjectEntry {
  if (absolute(value)) return true; // Existing lists can be refreshed by adding each project again.
  if (!value || typeof value !== "object" || Array.isArray(value)
    || Object.keys(value).some(key => !["root", "stateDir", "outputs", "variant"].includes(key))) return false;
  const p = value as Partial<ConsoleProject>;
  return absolute(p.root) && absolute(p.stateDir) && Array.isArray(p.outputs) && p.outputs.length > 0
    && p.outputs.every(absolute) && (p.variant === null || typeof p.variant === "string");
}

export function listProjects(env: Env): ProjectEntry[] {
  const path = projectsFile(env);
  const next = "restore console.json from a backup or correct it before running atex console add or remove";
  let st;
  try { st = lstatSync(path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const max = 1 << 20;
  if (!st.isFile() || st.size > max) throw new ConfigError("console.json must be a regular file of at most 1 MiB", next);
  const bytes = readFileBounded(path, max);
  if (!bytes) throw new Error("console.json could not be read");
  let data: { v?: unknown; projects?: unknown } | null;
  try { data = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
  catch { throw new ConfigError("console.json is not valid UTF-8 JSON", next); }
  if (data?.v !== 1 || Object.keys(data).some(key => key !== "v" && key !== "projects")
    || !Array.isArray(data.projects) || data.projects.length > PROJECTS_MAX || !data.projects.every(isProjectEntry)) {
    throw new ConfigError("console.json must contain v: 1 and a valid projects list without unknown fields", next);
  }
  return data.projects;
}

export function updateProjects(env: Env, update: (projects: ProjectEntry[]) => ProjectEntry[]): ProjectEntry[] {
  const path = projectsFile(env);
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const release = lock(dir);
  if (!release) throw new Error("another process is changing the console project list; retry when it finishes");
  try {
    const projects = update(listProjects(env));
    writeJson(path, { v: 1, projects });
    return projects;
  } finally { release(); }
}

/** Explicit CLI commands may read the project to declare or refresh its console metadata. */
export function inspectProject(root: string, env: Env): ConsoleProject {
  const cfg = loadConfig({ cwd: realpathSync(root), env });
  return {
    root: realpathSync(cfg.root),
    stateDir: canonicalDirectory(resolve(cfg.stateDir)),
    // Build publication replaces the final PDF entry rather than following a link at its name.
    outputs: cfg.outputs.map(path => join(canonicalDirectory(dirname(path)), basename(path))),
    variant: cfg.variants[0]?.name ?? null,
  };
}

function unavailable(root: string, error: string): ProjectView {
  return { root, id: projectId(root), error, last: "", renderDir: "", result: null, receipt: null, check: null };
}

/** Provider view from stored metadata, with no project configuration or source reads. */
export function projectView(entry: ProjectEntry): ProjectView {
  if (typeof entry === "string") return unavailable(entry, "refresh this project with atex console add DIR");
  const { root, stateDir } = entry;
  const id = projectId(root);
  const dir = join(stateDir, "projects", id);
  const last = join(dir, "last");
  const safe = stateFolder(stateDir, last);
  return {
    root, id, project: entry, last, renderDir: join(dir, "render"),
    result: safe ? readJson<Result & { buildId?: string; sourceTreeSha256?: string }>(join(safe, "result.json")) : null,
    receipt: safe ? readJson<Receipt>(join(safe, "receipt.json")) : null,
    check: safe ? readJson<ConsoleCheck>(join(safe, "check.json")) : null,
  };
}

export function cliProjectView(root: string, env: Env): ProjectView {
  try { return projectView(inspectProject(root, env)); }
  catch (error) {
    return unavailable(root, error instanceof ConfigError ? error.message : `cannot read the project (${(error as NodeJS.ErrnoException).code ?? "error"})`);
  }
}

function stateFolder(stateDir: string, dir: string): string | null {
  try {
    const base = realpathSync(stateDir);
    const candidate = realpathSync(dir);
    const expected = base + dir.slice(stateDir.length);
    return candidate === expected && candidate.startsWith(base + sep) ? candidate : null;
  } catch { return null; }
}

export function lastArtifact(view: ProjectView, name: "log" | "bbox.html", max: number): Uint8Array | null {
  const folder = view.project && stateFolder(view.project.stateDir, view.last);
  return folder ? readFileBounded(join(folder, name), max) : null;
}

/** A regular file read whole, refusing links, special files and anything over `max` bytes. */
export function readFileBounded(path: string, max = ASSET_MAX, head?: number): Uint8Array | null {
  let fd: number;
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); } catch { return null; }
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > max) return null;
    const data = Buffer.alloc(Math.min(st.size, head ?? max));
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
  return view.project ? stateFolder(view.project.stateDir, view.renderDir) : null;
}

/** A rendered PNG basename must be one filesystem component, independent of its alphabet. */
function isPageFile(file: unknown, page: unknown): file is string {
  return typeof file === "string" && typeof page === "number" && Number.isSafeInteger(page) && page > 0
    && Buffer.byteLength(file) <= 255 && !file.includes("/") && !file.includes("\0") && file.endsWith(`-${page}.png`);
}

/** What atex render last wrote to the default folder: the PDF those PNGs show and its pages (render.json). */
function renderedPages(view: ProjectView): { pdfSha256: string | null; pages: { page: number; file: string }[] } {
  const dir = renderFolder(view);
  const data = dir ? readJson<{ pdfSha256?: unknown; pages?: unknown }>(join(dir, "render.json"), 1 << 20) : null;
  // Pages without the PDF they show are never offered: a note must name the images it was drawn on.
  if (!data || !Array.isArray(data.pages) || typeof data.pdfSha256 !== "string" || !/^[0-9a-f]{64}$/.test(data.pdfSha256)) return { pdfSha256: null, pages: [] };
  const pages = (data.pages as { page?: unknown; file?: unknown }[]).flatMap(p =>
    p && isPageFile(p.file, p.page) ? [{ page: p.page as number, file: p.file }] : []);
  return { pdfSha256: data.pdfSha256, pages: pages.sort((a, b) => a.page - b.page).slice(0, 100) };
}

function readPage(dir: string, file: string, head?: number): Uint8Array | null {
  const path = join(dir, file);
  try { if (!realpathSync(path).startsWith(dir + sep)) return null; } catch { return null; }
  return readFileBounded(path, ASSET_MAX, head);
}

export function renderedPageSizes(view: ProjectView) {
  const dir = renderFolder(view);
  const manifest = renderedPages(view);
  const pdf = manifest.pdfSha256;
  if (!dir || !pdf) return null;
  const pages = manifest.pages.flatMap(page => {
    const bytes = readPage(dir, page.file, 24);
    const size = bytes && pngSize(bytes);
    return size ? [{ ...page, ...size }] : [];
  });
  // Read every header against the same ordered manifest, then refuse the batch if publication raced us.
  const current = renderedPages(view);
  if (current.pdfSha256 !== pdf || current.pages.length !== manifest.pages.length
    || manifest.pages.some((page, i) => page.file !== current.pages[i]?.file || page.page !== current.pages[i]?.page)) return null;
  return { pdf, pages };
}

/** A file of the render folder by a name render.json lists for the PDF `pdfSha256`, read only inside that folder. */
export function readRendered(view: ProjectView, file: string, pdfSha256: string): Uint8Array | null {
  const dir = renderFolder(view);
  const rendered = renderedPages(view);
  if (!dir || rendered.pdfSha256 !== pdfSha256 || !rendered.pages.some(p => p.file === file)) return null;
  const bytes = readPage(dir, file);
  // The writer removes the manifest before replacing PNGs. Refuse bytes if the requested render no longer exists.
  const current = renderedPages(view);
  return current.pdfSha256 === pdfSha256 && current.pages.some(page => page.file === file) ? bytes : null;
}

const XML_ENTITIES: Readonly<Record<string, string>> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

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
    if (cx >= x0 && cx <= x1 && cy >= y0 && cy <= y1) words.push(m[5]!.replace(/&(amp|lt|gt|quot|apos);/g, (_, entity: string) => XML_ENTITIES[entity]!));
  }
  return words.join(" ").slice(0, NOTE_TEXT_MAX);
}

const notesFile = (view: ProjectView) => join(dirname(view.last), "notes.json");

export class NotesError extends Error {
  constructor(message: string, readonly next: string) { super(message); }
}

/** The notes; an existing store that cannot be read is an error, never an empty list. */
export function loadNotes(view: ProjectView): Note[] {
  if (!view.project || absent(notesFile(view))) return [];
  const folder = stateFolder(view.project.stateDir, dirname(view.last));
  const data = folder ? readJson<{ notes?: unknown }>(join(folder, "notes.json"), NOTES_JSON_MAX) : null;
  if (!data || !Array.isArray(data.notes)) throw new NotesError(`${notesFile(view)} cannot be read`, "restore it from a backup or move it away; atex never overwrites it");
  return (data.notes as Note[]).slice(0, NOTES_MAX);
}

/** Read, change and write the notes under a lock on their folder, so concurrent writers never lose an update. */
function updateNotes<T>(view: ProjectView, change: (notes: Note[]) => T, max = NOTES_JSON_MAX): T {
  const dir = view.project && stateFolder(view.project.stateDir, dirname(notesFile(view)));
  if (!dir) {
    throw new NotesError("the notes folder resolves outside the state location", "restore the state folder before changing notes");
  }
  let release: (() => void) | null = null;
  for (let i = 0; i < 50 && !release; i++) {
    release = lock(dir);
    if (!release) Bun.sleepSync(20);
  }
  if (!release) throw new NotesError("another atex process is changing the notes", "try again in a moment");
  try {
    const notes = loadNotes(view);
    const result = change(notes);
    writeJson(join(dir, "notes.json"), { v: 1, notes }, max);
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
  const bbox = bboxDigest ? lastArtifact(view, "bbox.html", 64 << 20) : null;
  const matched = bbox && createHash("sha256").update(bbox).digest("hex") === bboxDigest;
  const note: Note = {
    id: randomUUID().slice(0, 8), project: view.root, variant: view.project?.variant ?? null, page: fields.page, rect: fields.rect, text,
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
  }, NOTES_JSON_MAX - 4096); // Leave room for resolving every existing note.
}

export function resolveNote(view: ProjectView, id: string): Note | null {
  if (!view.project || absent(notesFile(view))) return null;
  return updateNotes(view, notes => {
    const note = notes.find(n => n.id === id);
    if (note) note.state = "resolved";
    return note ?? null;
  });
}

export const stale = (view: ProjectView, note: Note) => note.pdfSha256 !== null && note.pdfSha256 !== currentPdf(view);
export const projectRoot = (dir: string) => resolve(dir);
