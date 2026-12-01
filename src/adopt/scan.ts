// atex adopt (issue #8), scanner: a read-only, host-side survey of an existing LaTeX folder. It never runs TeX, a
// latexmkrc or a Makefile, never follows a symlink out of the root, and reads each file only up to a bound.
import { lstatSync, readdirSync, realpathSync, type Stats } from "node:fs";
import { join, posix, relative, sep } from "node:path";
import { detectEngine, documentClass, readBounded, type Engine } from "../config.ts";
import { INTERMEDIATE_EXTS, secret } from "../snapshot.ts";

const TEX_MAX = 1 << 20;
const TEXT_MAX = 64 << 10;
const FILES_MAX = 20_000;
const SKIP_DIRS = new Set([".git", "node_modules", ".atex", ".worktrees"]);
const GRAPHICS_EXTS = [".pdf", ".png", ".jpg", ".jpeg", ".eps", ".svg", ".mps", ".jbig2"];

export type RefKind = "input" | "include" | "includegraphics" | "bibliography" | "addbibresource";
export interface Reference { kind: RefKind; target: string; from: string; line: number; status: "present" | "missing" | "unresolved"; path?: string }
export interface Link { path: string; target: string; inside: boolean }

export interface ScanReport {
  v: 1;
  root: string;
  mainCandidates: string[];
  main: string | null;
  engine: Engine;
  engineEvidence: string[];
  bibliography: { tool: "bibtex" | "biber" | null; package: "natbib" | "biblatex" | null; styles: string[] };
  references: Reference[];
  /** Path-referenced files that are in no place the scan can see: the build reports them again as missing-input. */
  missing: string[];
  /** Targets built by macros, reported rather than guessed. */
  unresolved: Reference[];
  localStyles: string[];
  /** Classes, packages and .bst files the sources ask for that are not in the folder; TeX Live may supply them at build time. */
  external: { kind: "class" | "package" | "bst"; name: string }[];
  latexmkrc: { path: string; settings: { name: string; value: string }[] }[];
  makefiles: { path: string; commands: string[] }[];
  intermediates: string[];
  pdfs: string[];
  links: Link[];
  /** Files the scan did not list because the walk hit its cap. */
  truncated: boolean;
}

interface Walk { files: Map<string, Stats>; links: Link[]; truncated: boolean }

function walk(root: string): Walk {
  const real = realpathSync(root);
  const files = new Map<string, Stats>();
  const links: Link[] = [];
  let truncated = false;
  const visit = (dir: string) => {
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const abs = join(dir, e.name);
      const rel = relative(root, abs).split(sep).join("/");
      if (secret(rel)) continue;
      let st: Stats;
      try { st = lstatSync(abs); } catch { continue; }
      if (st.isSymbolicLink()) {
        let target = "";
        try { target = realpathSync(abs); } catch { target = "(dangling)"; }
        links.push({ path: rel, target: relative(real, target).split(sep).join("/"), inside: target === real || target.startsWith(real + sep) });
        continue; // never followed, inside or out
      }
      if (st.isDirectory()) { if (!SKIP_DIRS.has(e.name)) visit(abs); continue; }
      if (!st.isFile()) continue;
      if (files.size >= FILES_MAX) { truncated = true; return; }
      files.set(rel, st);
    }
  };
  visit(root);
  return { files, links, truncated };
}

/** TeX source without comments: an unescaped % to the end of the line. */
const uncomment = (tex: string) => tex.replace(/(^|[^\\])%.*$/gm, "$1");
const lineAt = (text: string, index: number) => text.slice(0, index).split("\n").length;
const unresolvable = (target: string) => /[\\#$]/.test(target);

export function scanProject(root: string): ScanReport {
  const { files, links, truncated } = walk(root);
  const read = (rel: string, max: number) => { try { return readBounded(join(root, rel), max, rel, true); } catch { return null; } };
  const has = (rel: string) => files.has(rel);

  const texFiles = [...files.keys()].filter(f => f.endsWith(".tex"));
  const mainCandidates = texFiles.filter(f => { const t = read(f, TEX_MAX); return t !== null && documentClass(t) !== null && /\\begin\s*\{document\}/.test(uncomment(t)); });
  const top = mainCandidates.filter(f => !f.includes("/"));
  const pick = (list: string[]) => list.length === 1 ? list[0]! : list.find(f => /(^|\/)(main|paper|article|thesis|manuscript)\.tex$/.test(f)) ?? null;
  const main = pick(top) ?? pick(mainCandidates);

  const references: Reference[] = [];
  const styles = new Set<string>();
  const packages = new Map<string, string>();
  let cls: string | null = null;
  let mainText = "";
  const seen = new Set<string>();
  let graphicsPaths: string[] = [""];

  const resolve = (from: string, target: string, exts: string[]): string | null => {
    const base = posix.dirname(main ?? from) === "." ? "" : posix.dirname(main ?? from);
    for (const dir of target.startsWith("/") ? [""] : graphicsPaths.map(g => posix.join(base, g))) {
      const p = posix.normalize(posix.join(dir, target));
      if (p.startsWith("..")) continue;
      for (const ext of ["", ...exts]) if (has(p + ext)) return p + ext;
    }
    return null;
  };

  const visitTex = (rel: string) => {
    if (seen.has(rel) || seen.size > 2000) return;
    seen.add(rel);
    const raw = read(rel, TEX_MAX);
    if (raw === null) return;
    const text = uncomment(raw);
    if (rel === main) mainText = raw;
    for (const m of text.matchAll(/\\graphicspath\s*\{((?:\{[^}]*\})+)\}/g)) graphicsPaths = ["", ...[...m[1]!.matchAll(/\{([^}]*)\}/g)].map(g => g[1]!)];
    const add = (kind: RefKind, target: string, index: number, exts: string[]) => {
      const t = target.trim();
      if (!t) return;
      const ref: Reference = { kind, target: t, from: rel, line: lineAt(text, index), status: "missing" };
      if (unresolvable(t)) ref.status = "unresolved";
      else {
        const found = resolve(rel, t, exts);
        if (found) { ref.status = "present"; ref.path = found; }
      }
      references.push(ref);
      if (ref.path?.endsWith(".tex") && (kind === "input" || kind === "include")) visitTex(ref.path);
    };
    for (const m of text.matchAll(/\\(input|include|subfile|import\s*\{[^}]*\})\s*\{([^}]*)\}/g)) {
      add(m[1] === "include" ? "include" : "input", m[2]!, m.index!, [".tex"]);
    }
    // TeX primitive \input file (no braces)
    for (const m of text.matchAll(/\\input\s+([A-Za-z0-9_./-]+)/g)) add("input", m[1]!, m.index!, [".tex"]);
    for (const m of text.matchAll(/\\includegraphics\s*\*?\s*(?:\[[^\]]*\]\s*){0,2}\{([^}]*)\}/g)) add("includegraphics", m[1]!, m.index!, GRAPHICS_EXTS);
    for (const m of text.matchAll(/\\bibliography\s*\{([^}]*)\}/g)) {
      for (const name of m[1]!.split(",")) add("bibliography", name.trim().endsWith(".bib") ? name.trim() : `${name.trim()}.bib`, m.index!, []);
    }
    for (const m of text.matchAll(/\\addbibresource\s*(?:\[[^\]]*\])?\s*\{([^}]*)\}/g)) add("addbibresource", m[1]!, m.index!, []);
    for (const m of text.matchAll(/\\bibliographystyle\s*\{([^}]*)\}/g)) styles.add(m[1]!.trim());
    for (const m of text.matchAll(/\\(?:usepackage|RequirePackage)\s*(\[[^\]]*\])?\s*\{([^}]*)\}/g)) {
      for (const p of m[2]!.split(",")) if (p.trim()) packages.set(p.trim(), m[1] ?? "");
    }
    if (rel === main) cls = documentClass(raw);
  };
  if (main) visitTex(main);

  // Engine evidence: what detectEngine uses, plus hints it does not act on.
  const engine = main ? detectEngine(mainText) : "pdflatex";
  const engineEvidence: string[] = [];
  const magic = /^%\s*!\s*TeX\s+(?:TS-)?program\s*=\s*([A-Za-z]+)/im.exec(mainText)?.[1];
  if (magic) engineEvidence.push(`% !TeX program = ${magic}`);
  for (const p of ["fontspec", "xeCJK", "unicode-math", "polyglossia", "luatexja", "luacode", "kotex", "CJK", "CJKutf8", "inputenc"]) {
    if (packages.has(p)) engineEvidence.push(`\\usepackage{${p}}`);
  }
  if (/\\directlua\b/.test(mainText)) engineEvidence.push("\\directlua");
  if (!engineEvidence.length) engineEvidence.push("no engine-specific packages: pdflatex");

  const biblatex = packages.has("biblatex");
  const backend = /backend\s*=\s*(\w+)/.exec(packages.get("biblatex") ?? "")?.[1];
  const bibliography = {
    tool: biblatex ? (backend === "bibtex" ? "bibtex" as const : "biber" as const) : references.some(r => r.kind === "bibliography") ? "bibtex" as const : null,
    package: biblatex ? "biblatex" as const : packages.has("natbib") ? "natbib" as const : null,
    styles: [...styles],
  };

  const localStyles = [...files.keys()].filter(f => /\.(cls|sty|bst|bbx|cbx)$/.test(f));
  const local = (name: string, ext: string) => localStyles.some(f => f === `${name}${ext}` || posix.basename(f) === `${name}${ext}`);
  const external: ScanReport["external"] = [];
  if (cls && !local(cls, ".cls")) external.push({ kind: "class", name: cls });
  for (const p of packages.keys()) if (!local(p, ".sty")) external.push({ kind: "package", name: p });
  for (const s of styles) if (!local(s, ".bst")) external.push({ kind: "bst", name: s });

  const latexmkrc: ScanReport["latexmkrc"] = [];
  for (const f of files.keys()) {
    if (!/(^|\/)\.?latexmkrc$/.test(f)) continue;
    const text = read(f, TEXT_MAX) ?? "";
    const settings = [...text.matchAll(/^\s*\$(\w+)\s*=\s*(.+?);?\s*$/gm)].map(m => ({ name: m[1]!, value: m[2]!.replace(/;\s*$/, "") }));
    latexmkrc.push({ path: f, settings });
  }
  const makefiles: ScanReport["makefiles"] = [];
  for (const f of files.keys()) {
    if (!/(^|\/)(GNUmakefile|[Mm]akefile)$/.test(f)) continue;
    const text = read(f, TEXT_MAX) ?? "";
    makefiles.push({ path: f, commands: text.split("\n").filter(l => /^\t.*\b(latexmk|pdflatex|xelatex|lualatex|bibtex|biber|makeindex)\b/.test(l)).map(l => l.trim()).slice(0, 20) });
  }

  const intermediate = new RegExp(`\\.(${INTERMEDIATE_EXTS.map(e => e.replace(/\./g, "\\.")).join("|")})$`);
  const intermediates = [...files.keys()].filter(f => intermediate.test(f));
  const pdfs = [...files.keys()].filter(f => f.toLowerCase().endsWith(".pdf") && !references.some(r => r.path === f));
  const missing = [...new Set(references.filter(r => r.status === "missing").map(r => r.target))];

  return {
    v: 1, root, mainCandidates, main, engine, engineEvidence, bibliography, references, missing,
    unresolved: references.filter(r => r.status === "unresolved"), localStyles, external, latexmkrc, makefiles,
    intermediates, pdfs, links, truncated,
  };
}

/** Project files a build never read, from a recorder .fls (paths relative to the main file's directory). */
export function unusedFiles(scan: ScanReport, fls: string, all: string[]): string[] {
  const base = scan.main ? posix.dirname(scan.main) : ".";
  const read = new Set<string>();
  let pwd = "";
  for (const line of fls.split("\n")) {
    if (line.startsWith("PWD ")) pwd = line.slice(4).trim();
    if (!line.startsWith("INPUT ")) continue;
    let p = line.slice(6).trim();
    if (pwd && p.startsWith(`${pwd}/`)) p = p.slice(pwd.length + 1);
    if (p.startsWith("/")) continue;
    read.add(posix.normalize(posix.join(base === "." ? "" : base, p)));
  }
  // BibTeX and biber read .bib and .bst files outside the TeX recorder, so the scan's own references count as read.
  for (const r of scan.references) if (r.path) read.add(r.path);
  for (const st of scan.bibliography.styles) read.add(`${st}.bst`);
  const ignore = /\.(pdf|toml)$|(^|\/)(\.atexignore|\.gitignore|README[^/]*|LICENSE[^/]*|\.?latexmkrc|[Mm]akefile)$/;
  return all.filter(f => !read.has(f) && !ignore.test(f) && !scan.intermediates.includes(f));
}

export const listFiles = (root: string) => [...walk(root).files.keys()];
