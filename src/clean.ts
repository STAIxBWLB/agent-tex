// atex clean [DIR] [--confirm FINGERPRINT] (issue #8): list LaTeX intermediates by the snapshot's patterns, and delete
// exactly that list only when the fingerprint, recomputed at delete time, matches. PDFs are never deleted; symlinks are
// neither followed nor deleted.
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, statSync, unlinkSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { renderClean, renderError, type OutputStream } from "./output.ts";
import { INTERMEDIATE_EXTS, secret } from "./snapshot.ts";

const SKIP_DIRS = new Set([".git", "node_modules", ".worktrees"]);
const LIST_MAX = 50_000;
const PATTERN = new RegExp(`\\.(${INTERMEDIATE_EXTS.map(e => e.replace(/\./g, "\\.")).join("|")})$`);

export interface CleanEntry { path: string; size: number; mtimeMs: number }
export interface CleanList { dir: string; entries: CleanEntry[]; bytes: number; fingerprint: string }

export function fingerprint(entries: CleanEntry[]): string {
  const h = createHash("sha256");
  for (const e of entries) h.update(`${e.path}\0${e.size}\0${e.mtimeMs}\n`);
  return h.digest("hex").slice(0, 16);
}

export function listIntermediates(dir: string): CleanList {
  const entries: CleanEntry[] = [];
  const visit = (d: string) => {
    let list;
    try { list = readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of list) {
      const abs = join(d, e.name);
      const rel = relative(dir, abs).split(sep).join("/");
      if (secret(rel)) continue;
      let st;
      try { st = lstatSync(abs); } catch { continue; }
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) { if (!SKIP_DIRS.has(e.name)) visit(abs); continue; }
      if (!st.isFile() || !PATTERN.test(e.name) || /\.pdf$/i.test(e.name)) continue;
      if (entries.length >= LIST_MAX) return;
      entries.push({ path: rel, size: st.size, mtimeMs: st.mtimeMs });
    }
  };
  visit(dir);
  entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { dir, entries, bytes: entries.reduce((n, e) => n + e.size, 0), fingerprint: fingerprint(entries) };
}

export interface CleanReport extends CleanList { v: 1; status: "preview" | "deleted"; deleted: string[]; failed: { path: string; error: string }[] }

export interface CleanIo { out: (text: string) => void; err: (text: string) => void; cwd?: string; stdout?: OutputStream; stderr?: OutputStream }

export function cleanCommand(args: string[], json: boolean, io: CleanIo, usage: (message: string) => number): number {
  let target: string | undefined;
  let confirm: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--confirm" && args[i + 1] !== undefined && !args[i + 1]!.startsWith("-")) confirm = args[++i];
    else if (!arg.startsWith("-") && target === undefined) target = arg;
    else return usage(`unknown or incomplete argument: ${arg}`);
  }
  const fail = (code: number, what: string, next: string) => {
    io.err(json ? `atex clean: ${what}\n  next: ${next}\n` : renderError(what, next, io.stderr, "atex clean"));
    return code;
  };
  const dir = resolve(io.cwd ?? process.cwd(), target ?? ".");
  if (!existsSync(dir) || !lstatSync(dir).isDirectory() || !statSync(dir).isDirectory()) return fail(2, `${target ?? dir} is not a directory`, "pass the project folder");
  // Recomputed now, so a file added or changed since the preview changes the fingerprint and nothing is deleted.
  const list = listIntermediates(dir);
  const shown = target ?? ".";
  if (confirm === undefined) {
    const report: CleanReport = { v: 1, status: "preview", ...list, deleted: [], failed: [] };
    io.out(json ? `${JSON.stringify(report)}\n` : renderClean(report, `atex clean ${shown} --confirm ${list.fingerprint}`, io.stdout ?? {}));
    return 0;
  }
  if (confirm !== list.fingerprint) {
    return fail(2, `fingerprint ${confirm} does not match the files now in ${shown} (${list.fingerprint})`, `atex clean ${shown}, check the list, then confirm the fingerprint it prints`);
  }
  const deleted: string[] = [];
  const failed: { path: string; error: string }[] = [];
  for (const e of list.entries) {
    const abs = join(dir, e.path);
    try {
      const st = lstatSync(abs);
      // Same file as listed: a regular file of the listed size and time, never a symlink put in its place.
      if (!st.isFile() || st.size !== e.size || st.mtimeMs !== e.mtimeMs) { failed.push({ path: e.path, error: "changed since it was listed" }); continue; }
      unlinkSync(abs);
      deleted.push(e.path);
    } catch (error) { failed.push({ path: e.path, error: (error as NodeJS.ErrnoException).code ?? String(error) }); }
  }
  const report: CleanReport = { v: 1, status: "deleted", ...list, deleted, failed };
  io.out(json ? `${JSON.stringify(report)}\n` : renderClean(report, null, io.stdout ?? {}));
  return failed.length ? 1 : 0;
}
