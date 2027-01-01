import { closeSync, constants, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createHash } from "node:crypto";
import { brotliDecompressSync, gunzipSync, inflateRawSync, inflateSync, zstdDecompressSync } from "node:zlib";
import type { VenueConfig } from "./check/codes.ts";
import { ConfigError, ENGINES, parseVenue, type Engine } from "./config.ts";
import { secret } from "./snapshot.ts";

const BUILT_INS = resolve(import.meta.dir, "../templates");
const ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
const MANIFEST = "template.toml";
const MAX_FILES = 256;
const MAX_BYTES = 32 << 20;
const MAX_MANIFEST = 64 << 10;
const MAX_GUIDELINES = 64 << 10;
type TemplateFetch = (url: URL, options: RequestInit) => Promise<Response>;
const hint = "check template.toml and the template paths";
const invalid = (message: string) => new ConfigError(message, hint);

export interface Template {
  id: string;
  kind: "paper" | "slides";
  engine: Engine;
  description: string;
  files: string[];
  checks?: { maxPages?: number };
  /** A guidelines file for the writer (issue #14): stored and printed, never interpreted, never copied into a project. */
  guidelines?: string;
  venue?: Omit<VenueConfig, "identity" | "lockedSha256">;
}

function userRoot(env: NodeJS.ProcessEnv): string {
  return join(env.XDG_CONFIG_HOME || join(homedir(), ".config"), "atex", "templates");
}

function stat(path: string) {
  return lstatSync(path, { throwIfNoEntry: false });
}

/** Reject links in the template or output tree, including the root itself. */
export function safePath(root: string, relative: string, leafDirectory = false, next = hint): string {
  let path = root;
  const parts = relative.replace(/\/$/, "").split("/").filter(Boolean);
  for (let i = 0; i <= parts.length; i++) {
    if (i > 0) path = join(path, parts[i - 1]!);
    const info = stat(path);
    if (!info) continue;
    const directory = i === 0 || i < parts.length || leafDirectory;
    if (directory ? !info.isDirectory() : !info.isFile()) throw new ConfigError(`unsafe template or output path: ${path}`, next);
  }
  return path;
}

function readFile(path: string, cap: number): Buffer {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd);
    if (!info.isFile()) throw invalid(`not a regular file: ${path}`);
    if (info.size > cap) throw invalid(`template exceeds its byte limit at ${path}`);
    const bytes = Buffer.alloc(info.size);
    let offset = 0;
    for (let count; offset < bytes.length && (count = readSync(fd, bytes, offset, bytes.length - offset, offset)) > 0;) offset += count;
    return bytes.subarray(0, offset);
  } finally { closeSync(fd); }
}

function parseManifest(bytes: Uint8Array): Template {
  let data: Partial<Template> & { venue?: unknown };
  try { data = Bun.TOML.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as Partial<Template>; }
  catch { throw invalid("template.toml is not valid UTF-8 TOML"); }
  for (const key of Object.keys(data)) {
    if (!["id", "kind", "engine", "description", "files", "checks", "guidelines", "venue"].includes(key)) throw invalid(`unknown template key: ${key}`);
  }
  if (typeof data.id !== "string" || !ID.test(data.id)) throw invalid("template id must use lowercase ASCII letters, digits and hyphens");
  if (data.kind !== "paper" && data.kind !== "slides") throw invalid("template kind must be paper or slides");
  if (!data.engine || !ENGINES.includes(data.engine)) throw invalid("template engine must be pdflatex, xelatex or lualatex");
  if (typeof data.description !== "string" || !data.description.trim()) throw invalid("template description is missing");
  if (!Array.isArray(data.files) || data.files.length > MAX_FILES) throw invalid(`template needs a files array with at most ${MAX_FILES} entries`);
  const entries = new Map<string, boolean>();
  for (const name of data.files) {
    if (typeof name !== "string" || name.length > 512) throw invalid("invalid template file name");
    const path = name.replace(/\/$/, "");
    const key = path.normalize("NFC").toLowerCase();
    if (path.split("/").some(part => !/^[\p{L}\p{N}_. -]+$/u.test(part) || part === "." || part === ".." || /[. ]$/.test(part)) ||
        secret(key) || ["atex.toml", MANIFEST].includes(key.split("/")[0]!) || entries.has(key)) {
      throw invalid(`unsafe or duplicate template file: ${name}`);
    }
    entries.set(key, name.endsWith("/"));
  }
  for (const key of entries.keys()) {
    for (let parent = dirname(key); parent !== "."; parent = dirname(parent)) {
      if (entries.get(parent) === false) throw invalid(`template file also serves as a directory: ${parent}`);
    }
  }
  if (data.files.filter(name => !name.includes("/") && name.endsWith(".tex")).length !== 1) {
    throw invalid("template files must include exactly one top-level .tex main");
  }
  if (data.checks !== undefined) {
    if (!data.checks || typeof data.checks !== "object" || Array.isArray(data.checks) ||
        Object.keys(data.checks).some(k => k !== "maxPages") ||
        (data.checks.maxPages !== undefined && (!Number.isSafeInteger(data.checks.maxPages) || data.checks.maxPages < 1))) {
      throw invalid("template checks may contain a positive maxPages");
    }
  }
  if (data.guidelines !== undefined) {
    const g = data.guidelines;
    if (typeof g !== "string" || g.includes("/") || !/^[\p{L}\p{N}_.-]+\.(md|txt)$/u.test(g) || g.startsWith(".") || entries.has(g.toLowerCase()) ||
        ["atex.toml", MANIFEST].includes(g.toLowerCase())) {
      throw invalid("template guidelines must name a top-level .md or .txt file that is not in files");
    }
  }
  if (data.venue !== undefined) {
    const { identity: _i, lockedSha256: _h, ...venue } = parseVenue(data.venue, "template.toml", true);
    for (const f of venue.lockedFiles) if (!data.files.includes(f) || f.endsWith("/")) throw invalid(`template locked file is not in files: ${f}`);
    data.venue = venue;
  }
  return data as Template;
}

/** SHA-256 of each locked file as the template ships it, for atex new to record. */
export function lockedHashes(bundle: TemplateBundle): Record<string, string> {
  const out: Record<string, string> = {};
  for (const f of bundle.template.venue?.lockedFiles ?? []) {
    const bytes = bundle.files.get(f);
    if (!bytes) throw invalid(`template locked file is not in files: ${f}`);
    out[f] = createHash("sha256").update(bytes).digest("hex");
  }
  return out;
}

export interface TemplateBundle { template: Template; manifest: Uint8Array; files: Map<string, Uint8Array>; guidelines?: Uint8Array }

export function loadTemplate(root: string): TemplateBundle {
  const manifest = readFile(safePath(root, MANIFEST), MAX_MANIFEST);
  const template = parseManifest(manifest);
  const files = new Map<string, Uint8Array>();
  let remaining = MAX_BYTES - manifest.length;
  for (const name of template.files) {
    const directory = name.endsWith("/");
    const path = safePath(root, name, directory);
    if (directory) continue;
    const data = readFile(path, remaining);
    files.set(name, data);
    remaining -= data.length;
  }
  if (template.guidelines) {
    const path = safePath(root, template.guidelines);
    if (!stat(path)) throw invalid(`template guidelines file is missing: ${template.guidelines}`);
    const guidelines = readFile(path, MAX_GUIDELINES);
    utf8(guidelines);
    return { template, manifest, files, guidelines };
  }
  return { template, manifest, files };
}

function utf8(bytes: Uint8Array): void {
  try { new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
  catch { throw invalid("template guidelines file is not valid UTF-8"); }
}

function builtInIds(): string[] {
  return readdirSync(BUILT_INS, { withFileTypes: true }).filter(item => item.isDirectory() && ID.test(item.name)).map(item => item.name);
}

export function findTemplate(id: string, env: NodeJS.ProcessEnv): TemplateBundle {
  if (!ID.test(id)) throw invalid(`invalid template id: ${id}`);
  const root = builtInIds().includes(id) ? BUILT_INS : userRoot(env);
  const dir = safePath(root, id, true);
  if (!stat(dir)) throw new ConfigError(`unknown template: ${id}`, "atex template list");
  const bundle = loadTemplate(dir);
  if (bundle.template.id !== id) throw invalid(`template id does not match its directory: ${id}`);
  return bundle;
}

export function listTemplates(env: NodeJS.ProcessEnv): Template[] {
  const user = safePath(userRoot(env), "", true);
  const ids = new Set(builtInIds());
  if (stat(user)) for (const item of readdirSync(user, { withFileTypes: true })) {
    if (item.isDirectory() && ID.test(item.name)) ids.add(item.name);
  }
  return [...ids].sort().map(id => findTemplate(id, env).template);
}

type Decode = (body: Uint8Array, options: { maxOutputLength: number }) => Uint8Array;
// Servers send both zlib-wrapped and raw deflate under the name "deflate".
const inflate: Decode = (body, options) => ((body[0]! & 15) === 8 && (body[0]! * 256 + body[1]!) % 31 === 0 ? inflateSync : inflateRawSync)(body, options);
const DECODE = new Map<string, Decode>([["gzip", gunzipSync], ["x-gzip", gunzipSync], ["deflate", inflate], ["br", brotliDecompressSync], ["zstd", zstdDecompressSync]]);

async function download(url: URL, cap: number, fetcher: TemplateFetch, signal: AbortSignal): Promise<Uint8Array> {
  // Bun 1.5's fetch decodes a cut-off compressed body to its prefix without an error; node:zlib refuses it.
  // decompress: false also drops the codings Bun offers by default, and some servers hold only a compressed copy.
  const init: BunFetchRequestInit = { redirect: "error", signal, headers: { "accept-encoding": "gzip, deflate, br, zstd" }, decompress: false };
  const res = await fetcher(url, init);
  if (!res.ok || !res.body) throw invalid(`template download returned HTTP ${res.status}`);
  const decode = DECODE.get(res.headers.get("content-encoding")?.trim().toLowerCase() ?? "");
  // The cap is for the file itself; an encoding can add framing bytes to data it cannot shrink.
  const wireCap = decode ? 2 * cap + 1024 : cap;
  const tooBig = () => invalid("template download exceeds its byte limit");
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > wireCap) throw tooBig();
      chunks.push(value);
    }
  } finally { await reader.cancel().catch(() => {}); }
  const body = Buffer.concat(chunks);
  // As fetch always did: an empty body, an unknown coding and a list of codings are kept as they came.
  if (!decode || !body.length) return body;
  let file: Uint8Array;
  // Any other decode error is a damaged transfer: it stays an I/O error (exit 3), like a failed read.
  try { file = decode(body, { maxOutputLength: Math.max(1, cap) }); }
  catch (error) { throw (error as NodeJS.ErrnoException).code === "ERR_BUFFER_TOO_LARGE" ? tooBig() : error; }
  if (file.length > cap) throw tooBig();
  return file;
}

/** HTTPS imports point to template.toml. Fetch only manifest-declared paths from that same directory. */
async function downloadTemplate(source: string, fetcher: TemplateFetch): Promise<TemplateBundle> {
  const url = new URL(source);
  if (url.protocol !== "https:" || url.username || url.password || !url.pathname.endsWith(`/${MANIFEST}`)) {
    throw invalid("template URL must be an HTTPS URL to template.toml without credentials");
  }
  const signal = AbortSignal.timeout(60_000);
  const manifest = await download(url, MAX_MANIFEST, fetcher, signal);
  const template = parseManifest(manifest);
  const files = new Map<string, Uint8Array>();
  let remaining = MAX_BYTES - manifest.length;
  for (const name of template.files) {
    if (name.endsWith("/")) continue;
    const data = await download(new URL(name.split("/").map(encodeURIComponent).join("/"), url), remaining, fetcher, signal);
    files.set(name, data);
    remaining -= data.length;
  }
  if (template.guidelines) {
    const guidelines = await download(new URL(encodeURIComponent(template.guidelines), url), Math.min(MAX_GUIDELINES, remaining), fetcher, signal);
    utf8(guidelines);
    return { template, manifest, files, guidelines };
  }
  return { template, manifest, files };
}

export async function addTemplate(source: string, env: NodeJS.ProcessEnv, fetcher: TemplateFetch = fetch): Promise<Template> {
  const bundle = /^[a-z][a-z\d+.-]*:\/\//i.test(source) ? await downloadTemplate(source, fetcher) : loadTemplate(source);
  const { template } = bundle;
  if (builtInIds().includes(template.id)) throw invalid(`template id belongs to a built-in: ${template.id}`);
  const root = safePath(userRoot(env), "", true);
  const dest = safePath(root, template.id, true);
  if (stat(dest)) throw invalid(`template already exists: ${template.id}`);
  mkdirSync(root, { recursive: true });
  const stage = mkdtempSync(join(root, ".add-"));
  try {
    writeFileSync(join(stage, MANIFEST), bundle.manifest, { flag: "wx" });
    for (const name of template.files) {
      const path = join(stage, name);
      mkdirSync(name.endsWith("/") ? path : dirname(path), { recursive: true });
      const bytes = bundle.files.get(name);
      if (bytes) writeFileSync(path, bytes, { flag: "wx" });
    }
    if (bundle.guidelines && template.guidelines) writeFileSync(join(stage, template.guidelines), bundle.guidelines, { flag: "wx" });
    renameSync(stage, dest);
  } finally { rmSync(stage, { recursive: true, force: true }); }
  return template;
}

export function removeTemplate(id: string, env: NodeJS.ProcessEnv): void {
  if (!ID.test(id) || builtInIds().includes(id)) throw invalid(`cannot remove template: ${id}`);
  const dest = safePath(userRoot(env), id, true);
  if (!stat(dest)) throw new ConfigError(`unknown user template: ${id}`, "atex template list");
  rmSync(dest, { recursive: true });
}
