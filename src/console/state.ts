// Console state (issue #13): the listed projects, what the last build left in the state directory, and page notes.
// Everything here reads the state directory and the declared output PDFs only; nothing reads the working folder.
import { randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, mkdirSync, openSync, readdirSync, readSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { projectId, type Receipt } from "../build.ts";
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
  result: Result | null; receipt: Receipt | null; check: (CheckReport & { pdfSha256?: string | null }) | null;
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

/** The page PNGs atex render last wrote to the default render folder, in page order (sheets left out). */
export function renderedPages(view: ProjectView): { page: number; file: string }[] {
  let names: string[];
  try { names = readdirSync(view.renderDir); } catch { return []; }
  return names.flatMap(file => {
    const m = /-(\d{1,5})\.png$/.exec(file);
    return m && /^[A-Za-z0-9._-]+$/.test(file) ? [{ page: Number(m[1]), file }] : [];
  }).sort((a, b) => a.page - b.page).slice(0, 100);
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

export function loadNotes(view: ProjectView): Note[] {
  if (!view.last) return [];
  const data = readJson<{ notes?: unknown }>(notesFile(view));
  return Array.isArray(data?.notes) ? (data.notes as Note[]).slice(0, NOTES_MAX) : [];
}

export function saveNotes(view: ProjectView, notes: Note[]): void {
  writeJson(notesFile(view), { v: 1, notes });
}

/** The current PDF's hash: a note with another one was written against an earlier build. */
export const currentPdf = (view: ProjectView) => view.receipt?.outputs?.[0]?.sha256 ?? null;

export function addNote(view: ProjectView, fields: { page: number; rect: Note["rect"]; text: string; author: string }): Note | string {
  const notes = loadNotes(view);
  if (notes.length >= NOTES_MAX) return `the project has ${NOTES_MAX} notes; resolve and remove older ones first`;
  const text = fields.text.trim();
  if (!text || text.length > NOTE_TEXT_MAX) return `a note needs 1 to ${NOTE_TEXT_MAX} characters`;
  const bbox = readFileBounded(join(view.last, "bbox.html"), 64 << 20);
  const note: Note = {
    id: randomUUID().slice(0, 8), project: view.root, variant: view.cfg?.variants[0]?.name ?? null, page: fields.page, rect: fields.rect, text,
    under: bbox ? textUnder(new TextDecoder().decode(bbox), fields.page, fields.rect) : null,
    pdfSha256: currentPdf(view), createdAt: new Date().toISOString(), author: fields.author, state: "open",
  };
  saveNotes(view, [...notes, note]);
  return note;
}

export function resolveNote(view: ProjectView, id: string): Note | null {
  const notes = loadNotes(view);
  const note = notes.find(n => n.id === id);
  if (!note) return null;
  note.state = "resolved";
  saveNotes(view, notes);
  return note;
}

export const stale = (view: ProjectView, note: Note) => note.pdfSha256 !== null && note.pdfSha256 !== currentPdf(view);
export const projectRoot = (dir: string) => resolve(dir);
