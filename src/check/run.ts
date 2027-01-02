import { frameForPage, parseFrameMap, type FrameRange } from "../beamer/framemap.ts";
import { floatMap } from "../floats/map.ts";
import { floatArtifact, floatEvidence, floatSources } from "../floats/evidence.ts";
import { DEFAULT_FLOATS, floatFindings, type FloatChecks } from "./floats.ts";
import { slideFindings } from "./slides.ts";
// atex check (issue #5): a build with the check step, then host-side findings from the log, the raw PDF tool outputs and the sources.
import { createHash } from "node:crypto";
import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { bibFiles, bibitemKeys, bibKeys, citeKeys, stripComments } from "../bib.ts";
import { build, fail, type AfterBuild, type BuildIo } from "../build.ts";
import { readBounded, type Config } from "../config.ts";
import { CHECK_FINDINGS_MAX, CHECK_MESSAGE_MAX } from "../console/state.ts";
import { readEntry, type Entry } from "../snapshot.ts";
import { parseLog, type Diagnostic } from "../log/parse.ts";
import { renderCheck, renderWarning } from "../output.ts";
import { jobnames, type Result } from "../protocol.ts";
import type { CheckCode } from "./codes.ts";
import { bboxPages, layoutOverrides, type LockedFile, lockedFileFindings, pdfVenueFindings } from "./venue.ts";
import { chktexReadable, flsInputs, labelPage, outsidePageBox, parseChktex, parsePdffonts, parsePdfinfo } from "./pdf.ts";

export interface Finding {
  code: CheckCode;
  severity: "blocking" | "warning";
  file: string | null;
  line: number | null;
  page: number | null;
  frame?: number | null;
  variant: string | null;
  message: string;
}

export interface CheckReport {
  v: 1;
  status: "ok" | "failed" | "build-failed";
  counts: { blocking: number; warning: number };
  pages: Record<string, number | null>;
  frameMaps?: Record<string, FrameRange[]>;
  findings: Finding[];
  /** Log errors of a failed build, which stop the PDF checks. */
  errors: Diagnostic[];
  /** What the checks could not use: tool outputs (the codes that depend on them are reported as findings too), logs, recorder files, project files, or `float-placement`. */
  incomplete: string[];
}

/** One PDF a check read, kept in check.json; not `complete` when some of its evidence was missing or unusable. */
export interface CheckedPdf { variant: string; sha256: string; complete: boolean }

const SOURCE_MAX = 8 << 20;
const GENERATED = /\.(aux|bbl|toc|lof|lot|ind|idx|gls|glo|nav|snm|out|bcf|run\.xml|vrb|brf|blg|fls|xdv)$/;
const dec = new TextDecoder();

// ChkTeX exits 2 after warnings and 3 after errors it found; 1 means it could not run.
const CHKTEX_RAN = new Set([0, 2, 3]);

export interface CheckInput {
  cfg: Pick<Config, "root" | "main" | "variants" | "check" | "slides"> & { floats?: FloatChecks };
  ok: boolean;
  /** Exit codes of the container tools, from result.json. */
  tools?: Result["tools"];
  files: Map<string, Uint8Array>;
  log: string;
  /** A real build: a missing or unreadable tool output is reported, never read as a clean result. */
  requireEvidence?: boolean;
  /** Filled with the job names of the PDFs whose evidence is incomplete. */
  partial?: Set<string>;
  /** Read a project file by path relative to the root; null when absent or outside the root. */
  read?: (rel: string) => string | null;
  /** The files the build sent, by their names in the snapshot (`src/...` for the project, `ext/<as>/...` for its extras), and whether each is really outside the project. */
  sent?: ReadonlyMap<string, boolean>;
  /** Read a sent file of an extra by its name in the snapshot. */
  readExtra?: (name: string) => string | null;
  /** Filled by both readers with the sent files that could not be read or are too large. */
  unread?: ReadonlySet<string>;
  /** Venue checks: the project's .tex files (relative paths) and raw bytes of a project file. */
  texFiles?: string[];
  readBytes?: (rel: string) => LockedFile;
}

/** The project's .tex files among those the build sent (so .atexignore and [snapshot] exclude apply), relative to the root. */
export function sentTexFiles(sent: Entry[]): string[] {
  return sent.map(e => e.name).filter(n => n.startsWith("src/") && n.endsWith(".tex")).map(n => n.slice(4));
}

/**
 * Reads a sent file by its name in the snapshot: the content that was sent, or null. One replaced during the build is not
 * what the PDF was made from. `unread` gets the project's name of each sent file that was skipped. Each file is read once,
 * so that all variants and checks see the same content.
 */
export function sentReader(entries: Entry[], unread: Set<string>): (name: string) => string | null {
  const sent = new Map(entries.map(e => [e.name, e]));
  const known = new Map<string, string | null>();
  const load = (name: string, entry: Entry): string | null => {
    try {
      // The digest decides, so a file that an editor saved again unchanged, as a new file, is still the one that was sent.
      // Its path was resolved when it was sent; a folder in it that has become a link could lead out of the project.
      const { dev, ino } = lstatSync(entry.path);
      const data = entry.size <= SOURCE_MAX && realpathSync(entry.path) === entry.path ? readEntry({ ...entry, dev, ino }) : null;
      if (data && createHash("sha256").update(data).digest("hex") === entry.sha256) return dec.decode(data);
    } catch { /* named in unread */ }
    unread.add(label(name));
    return null;
  };
  return name => {
    const entry = sent.get(name);
    if (!entry) return null;
    if (!known.has(name)) known.set(name, load(name, entry));
    return known.get(name)!;
  };
}

/** Says on stderr which sent files the source checks left out. */
export function warnUnread(unread: Set<string>, tool: string, json: boolean, io: BuildIo): void {
  if (!unread.size) return;
  const message = `the source checks skipped ${[...unread].join(", ")}`, next = `make each one a readable file of at most ${SOURCE_MAX} bytes that does not change during the build, then rerun ${tool}`;
  io.err(json ? `${tool}: ${message}\n  next: ${next}\n` : renderWarning(message, next, io.stderr, tool));
}

/** Raw bytes of a project file, contained by realpath like projectReader; otherwise why it could not be read. */
export function projectBytes(root: string): (rel: string) => Uint8Array | string {
  const real = realpathSync(root);
  return rel => {
    const path = join(root, rel);
    if (!existsSync(path)) return "is missing";
    let resolved: string;
    try { resolved = realpathSync(path); } catch { return "cannot be resolved"; }
    if (resolved !== real && !resolved.startsWith(real + sep)) return "resolves outside the project";
    let fd: number;
    try { fd = openSync(resolved, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); } catch { return "cannot be opened"; }
    try {
      const st = fstatSync(fd);
      if (!st.isFile()) return "is not a regular file";
      if (st.size > SOURCE_MAX) return `is over ${SOURCE_MAX} bytes`;
      const buf = Buffer.alloc(st.size);
      let off = 0;
      for (let n; off < buf.length && (n = readSync(fd, buf, off, buf.length - off, off)) > 0;) off += n;
      return buf.subarray(0, off);
    } finally { closeSync(fd); }
  };
}

/** The project's name for a sent file; one of an extra keeps its name in the snapshot. */
const label = (name: string) => name.startsWith("src/") ? name.slice(4) : name;

/**
 * Looks a bibliography path up among the sent files as TeX does in the container. An absolute path, or one that starts
 * with a dot, names one place. Any other is searched in the project, since latexmk puts the main file's folder first, and
 * then in each extra by name, in its own folder and the visible ones in it. An exact name anywhere in an extra comes before
 * one that differs in ASCII case. Several files mean that the check cannot tell which one counts: BibTeX searches the folder
 * of an earlier match first. Null is a path that goes into a folder and back (`x/..`): whether x is there depends on earlier builds.
 */
function bibliographyFinder(names: Iterable<string>, mainDir: string): (path: string) => string[] | null {
  const fold = (name: string) => name.slice(0, name.lastIndexOf("/") + 1) + basename(name).replace(/[A-Z]/g, c => c.toLowerCase());
  const exact = new Set(names), folded = Map.groupBy(exact, fold), dirs = new Set<string>();
  for (const name of exact) for (let d = dirname(name); d !== "."; d = dirname(d)) dirs.add(d);
  const search = (folders: string[], path: string): string[] => {
    const places = folders.map(d => join(d, path));
    const same = places.filter(name => exact.has(name));
    return same.length ? same : places.flatMap(name => folded.get(fold(name)) ?? []);
  };
  return path => {
    const steps = path.split("/").filter(part => part && part !== ".");
    if (steps.some((part, i) => part === ".." && (isAbsolute(path) || steps[i - 1] !== undefined && steps[i - 1] !== ".."))) return null;
    // The image unpacks the files under /work.
    if (isAbsolute(path)) return steps[0] === "work" ? search([""], steps.slice(1).join("/")) : [];
    const own = search([mainDir ? `src/${mainDir}` : "src"], path);
    if (own.length || /^\.{1,2}\//.test(path)) return own;
    for (const extra of [...dirs].filter(d => /^ext\/[^/]+$/.test(d)).sort()) {
      const found = search([...dirs].filter(d => d === extra || (d.startsWith(`${extra}/`) && !d.slice(extra.length).includes("/."))), path);
      if (found.length) return found;
    }
    return [];
  };
}

export function projectReader(root: string): (rel: string) => string | null {
  const real = realpathSync(root);
  return rel => {
    const path = join(root, rel);
    if (!existsSync(path)) return null;
    let resolved: string;
    try { resolved = realpathSync(path); } catch { return null; }
    if (resolved !== real && !resolved.startsWith(real + sep)) return null;
    try { return readBounded(resolved, SOURCE_MAX, rel); } catch { return null; }
  };
}

export function analyze(input: CheckInput): CheckReport {
  const { cfg, files } = input;
  const conf = cfg.check;
  const findings: Finding[] = [];
  const seen = new Set<string>();
  const maps = new Map<string, FrameRange[]>();
  const add = (f: Omit<Finding, "severity" | "page" | "variant"> & { page?: number | null; variant?: string | null }) => {
    const key = `${f.code}\0${f.file}\0${f.line}\0${f.variant ?? ""}\0${f.page ?? ""}\0${f.message}`;
    if (seen.has(key)) return;
    seen.add(key);
    findings.push({ page: null, variant: null, ...f, severity: conf.blocking.includes(f.code) ? "blocking" : "warning" });
  };
  const text = (name: string) => { const b = files.get(name); return b ? dec.decode(b) : null; };
  const names = jobnames({ v: 1, main: cfg.main, engine: "pdflatex", variants: cfg.variants, dateEpoch: 0, shellEscape: "restricted", latexmkrc: false, fresh: false });
  const variantOf = (n: string) => cfg.variants[names.indexOf(n)]?.name ?? null;
  const mainDir = dirname(cfg.main) === "." ? "" : dirname(cfg.main);
  const rel = (p: string) => join(mainDir, p).split(sep).join("/");

  // Log: references, citations, labels, overfull boxes and missing inputs.
  const report = parseLog(input.log);
  for (const d of report.diagnostics) {
    const where = { file: d.file && !d.file.startsWith("/") ? rel(d.file) : d.file, line: d.line };
    if (d.code === "undefined-reference" || d.code === "undefined-citation" || d.code === "duplicate-label") add({ code: d.code, ...where, message: d.message });
    else if (d.code === "overfull-hbox") {
      const width = Number(/\(([\d.]+)pt too wide\)/.exec(d.message)?.[1] ?? 0);
      if (width > conf.overfullPt) add({ code: "overfull-hbox", ...where, message: d.message });
    } else if (d.code === "missing-file" || d.code === "missing-package") add({ code: "missing-input", ...where, message: d.message });
  }
  const read = new Set(names.flatMap(n => flsInputs(text(`deps/${n}.fls`) ?? "")));
  for (const m of input.log.matchAll(/^No file (\S+)\.$/gm)) {
    const name = m[1]!;
    if (!GENERATED.test(name) && !read.has(name.replace(/^\.\//, ""))) add({ code: "missing-input", file: null, line: null, message: m[0] });
  }

  // PDF tools, per variant; they exist only for a successful build.
  const pages: Record<string, number | null> = {};
  const incomplete: string[] = [];
  const NEXT = "rerun atex check; if it repeats, run atex env check and report it with the image version";
  // `tool` is false only for outputs no separate tool produces (the .aux); every other entry needs its own exit record.
  const evidence = (n: string, variant: string | null, entry: string, valid: (t: string) => boolean, codes: CheckCode[], tool = true) => {
    if (!input.ok || !input.requireEvidence) return;
    const t = text(entry);
    const run = input.tools?.find(x => x.path === entry), exit = run?.exitCode;
    // Every tool but ChkTeX must exit 0.
    const chktex = entry.endsWith(".chktex.txt");
    const toolFailed = !tool ? false : exit === undefined ? true : chktex ? !CHKTEX_RAN.has(exit) : exit !== 0;
    if (t !== null && !toolFailed && valid(t) && (!chktex || chktexReadable(t, exit, run?.marked))) return;
    if (!incomplete.includes(entry)) incomplete.push(entry);
    // ChkTeX reads the sources all variants share, and runs once.
    for (const name of chktex ? names : [n]) input.partial?.add(name);
    const why = t === null ? "missing from the container output" : toolFailed ? `from a tool that ${exit === 124 ? "timed out" : exit === 127 ? "is not in the image" : exit === undefined ? "reported no exit code" : `exited ${exit}`}` : "unreadable";
    const next = chktex && (exit === 1 || (t !== null && !toolFailed)) ? "correct the project's .chktexrc, which is the usual cause, then rerun atex check" : NEXT;
    for (const code of codes) add({ code, file: null, line: null, variant, message: `could not check: ${entry} is ${why}; ${next}` });
  };
  for (const n of names) {
    const variant = variantOf(n);
    const venue = conf.venue;
    const anon: CheckCode[] = venue?.anonymous ? ["identity-string", "pdf-author-metadata", "acknowledgments-present", "identifying-link"] : [];
    const sized: CheckCode[] = venue?.pageSize ? ["page-size"] : [];
    evidence(n, variant, `check/${n}.pdfinfo.txt`, t => parsePdfinfo(t).pages !== null, [...(conf.maxPages !== undefined ? ["page-limit" as const] : []), ...(venue?.anonymous ? ["identity-string" as const, "pdf-author-metadata" as const] : [])]);
    if (conf.bodyEndLabel) evidence(n, variant, `aux/${n}.aux`, () => true, ["page-limit"], false);
    evidence(n, variant, `check/${n}.pdffonts.txt`, t => /^-+( -+)+\s*$/m.test(t), ["font-not-embedded", "type3-font"]);
    evidence(n, variant, `check/${n}.bbox.html`, t => /<page width=/.test(t), ["outside-page-box", ...anon.filter(c => c !== "pdf-author-metadata"), ...sized]);
    if (venue && input.ok) {
      const bbox = text(`check/${n}.bbox.html`);
      const info = text(`check/${n}.pdfinfo.txt`);
      if (bbox !== null || info !== null) {
        for (const f of pdfVenueFindings(venue, bboxPages(bbox ?? ""), info ?? "")) add({ ...f, variant });
      }
    }
    if (n === names[0]) evidence(n, variant, `check/${n}.chktex.txt`, () => true, ["chktex"]);
    const info = text(`check/${n}.pdfinfo.txt`);
    const total = info === null ? null : parsePdfinfo(info).pages;
    if (info !== null) pages[variant ?? "default"] = total;
    const notesOnly = cfg.variants.find(v => v.name === variant)?.beamerNotes === "only";
    const frames = cfg.slides && !notesOnly
      ? parseFrameMap(text(`nav/${n}.nav`) ?? "", total ?? undefined) : [];
    if (frames.length) maps.set(variant ?? "slides", frames);
    if (conf.maxPages !== undefined && info !== null) {
      let counted = total;
      let what = "the PDF";
      if (conf.bodyEndLabel) {
        const page = labelPage(text(`aux/${n}.aux`) ?? "", conf.bodyEndLabel);
        if (page === undefined || page === null) {
          add({ code: "page-limit", file: null, line: null, variant, message: `bodyEndLabel ${conf.bodyEndLabel} ${page === undefined ? "is not in the .aux" : "has no numeric page"}; add \\label{${conf.bodyEndLabel}} at the end of the body` });
          counted = null;
        } else { counted = page; what = `the body (up to \\label{${conf.bodyEndLabel}})`; }
      }
      if (counted !== null && counted > conf.maxPages) add({ code: "page-limit", file: null, line: null, variant, page: counted, message: `${what} has ${counted} pages, over maxPages ${conf.maxPages}` });
    }
    for (const font of parsePdffonts(text(`check/${n}.pdffonts.txt`) ?? "")) {
      if (!font.embedded) add({ code: "font-not-embedded", file: null, line: null, variant, message: `font ${font.name} (${font.type}) is not embedded` });
      if (/^Type 3$/i.test(font.type)) add({ code: "type3-font", file: null, line: null, variant, message: `font ${font.name} is a Type 3 (bitmap or drawn) font` });
    }
    for (const w of outsidePageBox(text(`check/${n}.bbox.html`) ?? "")) {
      add({ code: "outside-page-box", file: null, line: null, variant, page: w.page, ...(cfg.slides && !notesOnly ? { frame: frameForPage(frames, w.page) } : {}), message: `text "${w.text}" crosses the page box (${w.box.map(v => v.toFixed(1)).join(", ")} on ${w.pageSize[0].toFixed(1)} x ${w.pageSize[1].toFixed(1)} pt)` });
    }
    if (cfg.slides && input.ok) {
      if (!notesOnly && !frames.length) {
        const nav = `nav/${n}.nav`;
        incomplete.push(nav);
        input.partial?.add(n);
        if (cfg.slides.maxFrames !== undefined) add({
          code: "frame-count", file: null, line: null, variant,
          message: "could not verify maxFrames because the deck produced no usable Beamer navigation map. Let Beamer write its .nav file and rebuild, or remove maxFrames",
        });
      }
      const entry = `check/${n}.text.txt`;
      evidence(n, variant, entry, () => true, ["dense-frame"]);
      const pageText = input.requireEvidence && input.tools?.find(tool => tool.path === entry)?.exitCode !== 0 ? null : text(entry);
      for (const finding of slideFindings(frames, pageText, cfg.slides)) {
        add({ ...finding, variant, file: null, line: null, ...(notesOnly ? {} : { frame: finding.page === null ? null : frameForPage(frames, finding.page) }) });
      }
    }
    if (!cfg.slides && input.ok) {
      const auxPath = `aux/${n}.aux`;
      const { aux, bbox, links } = input.requireEvidence ? floatEvidence(files, n, input.tools) : {
        aux: floatArtifact(files, auxPath),
        bbox: floatArtifact(files, `check/${n}.bbox.html`),
        links: floatArtifact(files, `links/${n}.json`),
      };
      const floatConfig = cfg.floats ?? DEFAULT_FLOATS;
      if (aux === null && floatConfig.expected.length) {
        evidence(n, variant, auxPath, () => true, ["expected-float-missing"], false);
      }
      // Without the .aux no float check ran, whether or not the project names expected floats.
      if (aux === null) input.partial?.add(n);
      if (aux !== null) {
        const sources = input.texFiles && input.read ? floatSources(input.texFiles, input.read) : [];
        const floats = floatMap({ aux, bbox, links, sources });
        // One referenced figure or table without a page, its own or the reference's, is enough: the distance check skips it. A link is a reference too.
        if (floats.placement === "unsupported" || floats.rows.some(row => row.firstRefUnknown || (row.refs.length || floats.placement === "links" && row.firstRefPage !== null) && (row.firstRefPage === null || row.pdfPage === null))) {
          if (!incomplete.includes("float-placement")) incomplete.push("float-placement");
          input.partial?.add(n);
        }
        for (const finding of floatFindings(floats, floatConfig, aux, bbox, conf.bodyEndLabel, (input.unread?.size ?? 0) > 0)) add({ ...finding, variant });
      }
    }
    const chktex = `check/${n}.chktex.txt`;
    const lines = text(chktex) ?? "";
    const ran = input.tools?.find(x => x.path === chktex);
    // Lines in another format are not findings, and neither are those of a run that did not finish: both are listed as a gap above.
    if ((ran ? CHKTEX_RAN.has(ran.exitCode) : !input.requireEvidence) && chktexReadable(lines, ran?.exitCode, ran?.marked)) for (const c of parseChktex(lines, ran?.marked)) {
      add({ code: "chktex", file: rel(c.file), line: c.line, message: `warning ${c.number}: ${c.message}` });
    }
  }

  // Citations against the bibliography, from the project sources the build read (or the main file).
  if (input.read) {
    const sources = [...read].filter(p => p.endsWith(".tex")).map(rel);
    if (!sources.includes(cfg.main)) sources.unshift(cfg.main);
    const cites: { key: string; file: string; line: number }[] = [];
    const bibs = new Set<string>(), missing = new Set<string>(), unclear = new Map<string, string[] | null>();
    const keys = new Map<string, { file: string; line: number } | null>();
    const find = input.sent && bibliographyFinder(input.sent.keys(), mainDir);
    for (const file of sources) {
      const tex = input.read(file);
      if (tex === null) continue;
      for (const c of citeKeys(tex)) cites.push({ ...c, file });
      for (const b of bibFiles(tex)) {
        const path = isAbsolute(b) ? join(b) : rel(b);
        // Without the build's list, the project's reader decides, on the path as written.
        const files = find ? find(b) : isAbsolute(b) || path.startsWith("../") || input.read(path) === null ? [] : [`src/${path}`];
        if (!files || files.length > 1) unclear.set(b, files); else if (files.length) bibs.add(files[0]!); else missing.add(path);
      }
      for (const k of bibitemKeys(tex)) keys.set(k, { file, line: lineOf(tex, `\\bibitem`, k) });
    }
    for (const file of missing) add({ code: "missing-input", file, line: null, message: `bibliography ${file} is not in the project, or .atexignore or [snapshot] exclude keeps it out of the build` });
    let unread = unclear.size > 0;
    for (const [file, files] of unclear) {
      const why = files ? `can be any of several files in the build (${files.map(label).sort().join(", ")})` : "goes into a folder and back (..), which atex does not look up";
      const next = files ? `, such as ${relative(join("src", mainDir), files.sort()[0]!)}` : ", without that step";
      add({ code: "unused-bib-entry", file, line: null, message: `could not check: bibliography ${file} ${why}, so citations were not compared with it; name the file by its path from the main file's folder${next}` });
      incomplete.push(file);
      for (const n of names) input.partial?.add(n);
    }
    for (const name of bibs) {
      const file = label(name);
      const bib = name === file ? input.readExtra?.(name) ?? null : input.read(file);
      if (bib === null) {
        unread = true;
        add({ code: "unused-bib-entry", file, line: null, message: `could not check: bibliography ${file} was not read, so citations were not compared with it; make it a readable file of at most ${SOURCE_MAX} bytes that does not change during the build` });
      } else for (const k of bibKeys(bib)) if (!keys.get(k)) keys.set(k, input.sent?.get(name) ? null : { file, line: lineOf(bib, "@", k) });
    }
    if (keys.size || bibs.size || missing.size || unclear.size) {
      const cited = new Set(cites.map(c => c.key));
      // A key may be in the bibliography that was not read.
      if (!unread) for (const c of cites) if (c.key !== "*" && !keys.has(c.key)) add({ code: "unknown-cite-key", file: c.file, line: c.line, message: `\\cite key ${c.key} is not in the bibliography` });
      // A file outside the project can serve several papers, so its other entries are no finding (null above).
      if (!cited.has("*")) for (const [k, at] of keys) if (at && !cited.has(k)) add({ code: "unused-bib-entry", file: at.file, line: at.line, message: `bibliography entry ${k} is never cited` });
    }
  }

  // Venue source checks (issue #14): layout overrides outside the locked files, and the locked files' hashes.
  const venue = conf.venue;
  if (venue && input.read && input.texFiles) {
    const locked = new Set(venue.lockedFiles);
    for (const file of input.texFiles) {
      if (locked.has(file)) continue;
      const tex = input.read(file);
      if (tex !== null) for (const f of layoutOverrides(file, tex)) add(f);
    }
  }
  if (venue && input.readBytes) for (const f of lockedFileFindings(venue, input.readBytes)) add(f);

  const blocking = findings.filter(f => f.severity === "blocking").length;
  return {
    v: 1, status: !input.ok ? "build-failed" : blocking ? "failed" : "ok", counts: { blocking, warning: findings.length - blocking }, pages, findings,
    errors: input.ok ? [] : report.diagnostics.filter(d => d.kind === "error"), incomplete,
    ...(cfg.slides ? { frameMaps: Object.fromEntries(maps) } : {}),
  };
}

function lineOf(text: string, marker: string, key: string): number {
  const clean = stripComments(text);
  const at = clean.search(new RegExp(`${marker === "@" ? "@\\s*[A-Za-z]+\\s*[{(]\\s*" : "\\\\bibitem\\s*(?:\\[[^\\]]*\\])?\\s*\\{"}${key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*[,}]`));
  return at < 0 ? 0 : clean.slice(0, at).split("\n").length;
}

export async function checkCommand(args: string[], json: boolean, io: BuildIo & { cwd?: string; env?: Record<string, string | undefined> }, usage: (message: string) => number): Promise<number> {
  let main: string | undefined;
  let executor: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--executor" && args[i + 1] !== undefined && !args[i + 1]!.startsWith("-")) executor = args[++i];
    else if (!arg.startsWith("-") && main === undefined) main = arg;
    else return usage(`unknown or incomplete argument: ${arg}`);
  }
  return build({
    cwd: io.cwd ?? process.cwd(), main, executor, json, env: io.env, job: { check: true },
    after: (ctx: AfterBuild) => {
      const partial = new Set<string>();
      // Files that the build sent and the source checks skipped, such as one over SOURCE_MAX.
      const unread = new Set<string>();
      const inside = realpathSync(ctx.cfg.root) + sep;
      const readSent = sentReader(ctx.sent, unread);
      const bytes = projectBytes(ctx.cfg.root);
      const digests = new Map(ctx.sent.map(e => [e.name, e.sha256]));
      const raw = (rel: string): LockedFile => {
        // A file that the build sent counts as it was sent, whatever its size: its digest is known.
        const sha256 = digests.get(`src/${rel}`);
        if (sha256) return { sha256 };
        const data = bytes(rel);
        if (typeof data === "string" && existsSync(join(ctx.cfg.root, rel))) unread.add(rel);
        return data;
      };
      const report = analyze({ partial, unread, sent: new Map(ctx.sent.map(e => [e.name, !e.path.startsWith(inside)])), cfg: ctx.cfg, ok: ctx.ok, files: ctx.files, log: ctx.log, tools: ctx.result.tools, read: rel => readSent(`src/${rel}`), readExtra: readSent, requireEvidence: true,
        texFiles: sentTexFiles(ctx.sent), readBytes: raw });
      // Kept for the console (issue #13): the report, and the word boxes of the first output for the text under a note.
      const names = jobnames({ v: 1, main: ctx.cfg.main, engine: "pdflatex", variants: ctx.cfg.variants, dateEpoch: 0, shellEscape: "restricted", latexmkrc: false, fresh: false });
      const bbox = ctx.files.get(`check/${names[0]}.bbox.html`);
      // A file over its size cap is left out of the container output, and the checks that read it with it: the log and
      // recorder checks, and for a paper the float checks. A failed build may never have written one, so only those the
      // container reports as left out count there.
      const omitted = new Set(ctx.result.omitted.map(o => o.path));
      for (const n of names) for (const entry of [`log/${n}.log`, `deps/${n}.fls`, ...(ctx.cfg.slides ? [] : [`aux/${n}.aux`])]) {
        if (ctx.files.has(entry) || !(ctx.ok || omitted.has(entry))) continue;
        if (!report.incomplete.includes(entry)) report.incomplete.push(entry);
        partial.add(n);
      }
      // The source checks cover all PDFs together, so a source they skipped leaves every PDF partly checked.
      if (unread.size) { report.incomplete.push(...unread); for (const n of names) partial.add(n); }
      // Each PDF this check read, so that a later change in any of them makes the report stale (issue #61).
      const checked = !ctx.ok ? [] : names.flatMap((n, i): CheckedPdf[] => {
        const output = ctx.result.outputs.find(o => o.path === `out/${n}.pdf`);
        return output ? [{ variant: ctx.cfg.variants[i]?.name ?? "default", sha256: output.sha256, complete: !partial.has(n) }] : [];
      });
      // Publish the boxes before their metadata. Readers verify the digest against the metadata they opened.
      const bboxSha256 = bbox ? createHash("sha256").update(bbox).digest("hex") : null;
      const publish = (name: string, data: string | Uint8Array) => { const temp = join(ctx.last, `.${name}.${process.pid}.tmp`); writeFileSync(temp, data); renameSync(temp, join(ctx.last, name)); };
      // A report over the console's size limit would read as no check at all, so only what the Build panel shows is kept; counts has the totals.
      const { errors: _errors, frameMaps: _frameMaps, ...rest } = report;
      const findings = report.findings.slice(0, CHECK_FINDINGS_MAX).map(f => f.message.length > CHECK_MESSAGE_MAX ? { ...f, message: `${f.message.slice(0, CHECK_MESSAGE_MAX).replace(/[\uD800-\uDBFF]$/, "")}...` } : f);
      try {
        rmSync(join(ctx.last, "check.json"), { force: true });
        if (bbox) publish("bbox.html", bbox); else rmSync(join(ctx.last, "bbox.html"), { force: true });
        publish("check.json", `${JSON.stringify({ ...rest, findings, pdfSha256: checked[0]?.sha256 ?? null, checked, bboxSha256, buildId: ctx.buildId, sourceTreeSha256: ctx.tree })}\n`);
      } catch (error) {
        return fail({ ...io, tool: "atex check", json }, 3, `checked, but could not keep check.json and bbox.html in ${ctx.last} for the console (${(error as NodeJS.ErrnoException).code})`, `check that ${ctx.cfg.stateDir} is writable, or set XDG_STATE_HOME`);
      }
      warnUnread(unread, "atex check", json, io);
      io.out(json ? `${JSON.stringify(report)}\n` : renderCheck(report, join(ctx.last, "log"), io.stdout ?? {}));
      return report.status === "ok" ? 0 : 1;
    },
  }, { ...io, tool: "atex check" });
}
