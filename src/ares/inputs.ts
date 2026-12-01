// atex ares build (issue #10): read and verify what `ares paper build` committed. Read-only: nothing here writes into the study.
import { closeSync, constants, fstatSync, openSync, readSync, realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import { safePath } from "../templates.ts";

/** exit: 1 stale or invalid study inputs, 2 usage or config, 3 an ares format newer than this atex reads. */
export class AresError extends Error {
  constructor(message: string, readonly next: string, readonly exit: 1 | 2 | 3 = 1) { super(message); }
}

export const REBUILD = "run ares paper check and ares paper build in the study, then rerun atex ares build";
const UPGRADE = "update atex (npm install -g @staix/agent-tex@latest), then rerun atex ares build";
/** paperEvidence versions this atex reads (ares manifest formats.paperEvidence). */
export const EVIDENCE_VERSIONS: readonly number[] = [1, 2, 3, 4];
// Bounds follow ares: 2 MiB rendered manuscript, 8 MiB evidence, 64 MiB ledger.
const MANUSCRIPT_MAX = 2 << 20;
const EVIDENCE_MAX = 8 << 20;
const LEDGER_MAX = 64 << 20;
const BIB_MAX = 8 << 20;
const META_MAX = 64 << 10;

export interface AresMeta { template?: string; title?: string; authors?: string[]; abstract?: string }

export interface AresInputs {
  root: string;
  manuscript: Uint8Array;
  /** SHA-256 of paper/build/manuscript.md and of paper/build/evidence.json, as ares records them in paper.built. */
  manuscriptSha256: string;
  evidenceSha256: string;
  bib: Uint8Array | null;
  meta: AresMeta;
}

export const sha256 = (data: Uint8Array) => new Bun.CryptoHasher("sha256").update(data).digest("hex");

/** A regular file under the study, reached without symlinks, at most `max` bytes; null when absent. */
export function readStudyFile(root: string, rel: string, max: number): Uint8Array | null {
  let path: string;
  try { path = safePath(root, rel); }
  catch { throw new AresError(`${rel} in the study is not a regular file or passes through a symlink`, `restore ${rel} as ares wrote it`); }
  let fd: number;
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new AresError(`${rel} in the study cannot be opened`, `check that ${rel} is readable`);
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new AresError(`${rel} in the study is not a regular file`, `restore ${rel} as ares wrote it`);
    if (st.size > max) throw new AresError(`${rel} in the study is over ${max} bytes`, REBUILD);
    const data = Buffer.alloc(st.size);
    let off = 0;
    for (let n; off < data.length && (n = readSync(fd, data, off, data.length - off, off)) > 0;) off += n;
    return data.subarray(0, off);
  } finally { closeSync(fd); }
}

const plain = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const dec = new TextDecoder("utf-8", { fatal: true });

function json(bytes: Uint8Array, what: string): unknown {
  try { return JSON.parse(dec.decode(bytes)); }
  catch { throw new AresError(`${what} is not valid UTF-8 JSON`, REBUILD); }
}

/** The last paper.built event of the manuscript (no doc field) in ledger.jsonl (ares ledgerEvent v1). */
function lastBuild(ledger: Uint8Array): Record<string, unknown> | null {
  let text: string;
  try { text = dec.decode(ledger); } catch { throw new AresError("ledger.jsonl is not valid UTF-8", "restore the study's ledger.jsonl; atex never edits it"); }
  const lines = text.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!.trim();
    if (!line) continue;
    let event: unknown;
    try { event = JSON.parse(line); } catch { throw new AresError(`ledger.jsonl line ${i + 1} is not JSON`, "restore the study's ledger.jsonl; atex never edits it"); }
    if (!plain(event)) continue;
    if (event.v !== 1) throw new AresError(`ledger.jsonl line ${i + 1} uses ledger event version ${JSON.stringify(event.v)}, which this atex does not read`, UPGRADE, 3);
    if (event.type === "paper.built" && plain(event.data) && event.data.doc === undefined) return event.data;
  }
  return null;
}

function readMeta(root: string): AresMeta {
  const bytes = readStudyFile(root, "paper/atex.toml", META_MAX);
  if (!bytes) return {};
  let data: unknown;
  try { data = Bun.TOML.parse(dec.decode(bytes)); }
  catch (error) { throw new AresError(`paper/atex.toml is not valid TOML (${(error as Error).message})`, "fix the syntax of paper/atex.toml", 2); }
  const str = (v: unknown) => typeof v === "string" && v.length > 0 && v.length <= 4096;
  const schema: Record<string, (v: unknown) => boolean> = {
    template: str, title: str, abstract: v => typeof v === "string" && v.length <= 8192,
    authors: v => Array.isArray(v) && v.length <= 64 && v.every(str),
  };
  for (const [key, value] of Object.entries(data as Record<string, unknown>)) {
    if (!Object.hasOwn(schema, key)) throw new AresError(`paper/atex.toml: unknown key ${key}`, "use template, title, authors and abstract", 2);
    if (!schema[key]!(value)) throw new AresError(`paper/atex.toml: ${key} has the wrong type or length`, "template and title are strings, authors a list of strings, abstract a string", 2);
  }
  return data as AresMeta;
}

export function readStudy(dir: string): AresInputs {
  let root: string;
  try { root = realpathSync(dir); if (!statSync(root).isDirectory()) throw new Error(); }
  catch { throw new AresError(`${dir} is not a directory`, "pass the ares study directory", 2); }
  const manuscript = readStudyFile(root, "paper/build/manuscript.md", MANUSCRIPT_MAX);
  const evidence = readStudyFile(root, "paper/build/evidence.json", EVIDENCE_MAX);
  if (!manuscript || !evidence) throw new AresError("the study has no paper/build/manuscript.md and evidence.json", REBUILD);
  const ev = json(evidence, "paper/build/evidence.json");
  if (!plain(ev) || typeof ev.v !== "number" || typeof ev.manuscriptSha256 !== "string") throw new AresError("paper/build/evidence.json has no version or manuscript hash", REBUILD);
  if (!EVIDENCE_VERSIONS.includes(ev.v)) {
    throw new AresError(`paper/build/evidence.json is evidence format v${ev.v}; this atex reads v${EVIDENCE_VERSIONS[0]}-v${EVIDENCE_VERSIONS.at(-1)}`, UPGRADE, 3);
  }
  const ledger = readStudyFile(root, "ledger.jsonl", LEDGER_MAX);
  const built = ledger ? lastBuild(ledger) : null;
  if (!built) throw new AresError("the study ledger records no paper build", REBUILD);
  const manuscriptSha256 = sha256(manuscript);
  const evidenceSha256 = sha256(evidence);
  if (built.manuscriptSha256 !== manuscriptSha256 || built.evidenceSha256 !== evidenceSha256) {
    throw new AresError("paper/build/manuscript.md or evidence.json differs from the last ares paper build", REBUILD);
  }
  // The evidence keeps the hash of the input manuscript (ares README): an edit after the build makes the build stale.
  const source = readStudyFile(root, "paper/manuscript.md", MANUSCRIPT_MAX);
  if (source && sha256(source) !== ev.manuscriptSha256) throw new AresError("paper/manuscript.md changed after the last ares paper build", REBUILD);
  return { root, manuscript, manuscriptSha256, evidenceSha256, bib: readStudyFile(root, "refs/references.bib", BIB_MAX), meta: readMeta(root) };
}

/** A figure the manuscript references, read from paper/ (no absolute paths, no .., no URLs, no symlinks). */
export function readAsset(root: string, target: string): Uint8Array {
  const rel = target.split(/[?#]/)[0]!;
  if (!rel || /^[A-Za-z][A-Za-z0-9+.-]*:/.test(rel) || rel.startsWith("/") || rel.includes("\\") || rel.split("/").some(p => p === ".." || p === "." || p === "")) {
    throw new AresError(`the manuscript references ${JSON.stringify(target)}, which is not a relative path inside paper/`, "reference figures by a relative path under paper/, then rerun ares paper build");
  }
  const bytes = readStudyFile(root, join("paper", rel), 64 << 20);
  if (!bytes) throw new AresError(`the manuscript references paper/${rel}, which does not exist`, "add the figure under paper/ or fix the reference, then rerun ares paper build");
  return bytes;
}
