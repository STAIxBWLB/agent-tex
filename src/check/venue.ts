// Venue rules (issue #14): anonymity checks on the PDF text and metadata, and layout-integrity checks on the sources.
// Identity strings are never echoed: findings name the entry index and the page or metadata field.
import { createHash } from "node:crypto";
import { stripComments } from "../bib.ts";
import type { CheckCode, VenueConfig } from "./codes.ts";

export interface VenueFinding {
  code: CheckCode;
  file: string | null;
  line: number | null;
  page: number | null;
  message: string;
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'" };
const unescape = (s: string) => s.replace(/&(amp|lt|gt|quot|apos|#\d+);/g, (_, e: string) =>
  e.startsWith("#") ? String.fromCodePoint(Math.min(Number(e.slice(1)), 0x10ffff)) : ENTITIES[e]!);

export interface PdfPage { width: number; height: number; lines: string[] }

/**
 * Pages of `pdftotext -bbox` output: size and text lines. Words on one baseline form a line, split where a horizontal gap
 * wider than GAP points separates them (a column gutter). When a page has several segments on each side of its middle,
 * it reads as two columns: the left column top to bottom, then the right one.
 */
export function bboxPages(html: string): PdfPage[] {
  const GAP = 12;
  const pages: PdfPage[] = [];
  let words: { y: number; x0: number; x1: number; t: string }[] = [];
  const flush = () => {
    const page = pages.at(-1);
    if (!page) return;
    words.sort((a, b) => a.y - b.y || a.x0 - b.x0);
    const segs: { y: number; x0: number; x1: number; t: string }[] = [];
    for (const w of words) {
      const last = segs.at(-1);
      if (last && Math.abs(w.y - last.y) <= 2 && w.x0 - last.x1 <= GAP) { last.t += ` ${w.t}`; last.x1 = w.x1; }
      else segs.push({ ...w });
    }
    const mid = page.width / 2;
    const left = segs.filter(s => s.x1 <= mid + GAP).length;
    const right = segs.filter(s => s.x0 >= mid - GAP).length;
    const twoColumn = left >= 3 && right >= 3;
    const col = (s: { x0: number }) => twoColumn && s.x0 >= mid - GAP ? 1 : 0;
    segs.sort((a, b) => col(a) - col(b) || a.y - b.y || a.x0 - b.x0);
    page.lines.push(...segs.map(s => s.t));
    words = [];
  };
  const tag = /<page width="([\d.]+)" height="([\d.]+)">|<word xMin="(-?[\d.]+)" yMin="-?[\d.]+" xMax="(-?[\d.]+)" yMax="(-?[\d.]+)">([^<]*)<\/word>/g;
  for (const m of html.matchAll(tag)) {
    if (m[1] !== undefined) { flush(); pages.push({ width: Number(m[1]), height: Number(m[2]), lines: [] }); continue; }
    words.push({ x0: Number(m[3]), x1: Number(m[4]), y: Number(m[5]), t: unescape(m[6]!) });
  }
  flush();
  return pages;
}

/** Information dictionary fields of `pdfinfo` output that can carry text. */
export function pdfinfoFields(text: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const m of text.matchAll(/^(Title|Subject|Keywords|Author|Creator|Producer):[ \t]*(.*)$/gm)) out.set(m[1]!, m[2]!.trim());
  return out;
}

const SIZES = { letter: [612, 792], a4: [595.28, 841.89] } as const;

// Code and model hosting sites whose first path segment names a user or organisation (owner judgment, issue #14 T2).
export const IDENTIFYING_HOSTS = ["github.com", "gitlab.com", "bitbucket.org", "codeberg.org", "huggingface.co", "gitee.com", "sourceforge.net", "kaggle.com", "osf.io", "zenodo.org", "raw.githubusercontent.com"];
// Hosts whose subdomain is the account (user.github.io), flagged with or without a path.
export const ACCOUNT_SUBDOMAIN_HOSTS = ["github.io"];
// Path segments that name a site page rather than an account.
const SITE_PAGES = new Set(["about", "features", "pricing", "docs", "login", "join", "explore", "topics", "marketplace", "search", "blog", "models", "datasets", "spaces", "projects", "p", "u", "code", "competitions"]);

const norm = (s: string) => s.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();

/** Anonymity and page-size findings for one built PDF. */
export function pdfVenueFindings(venue: VenueConfig, pages: PdfPage[], pdfinfo: string): VenueFinding[] {
  const out: VenueFinding[] = [];
  const add = (code: CheckCode, page: number | null, message: string) => out.push({ code, file: null, line: null, page, message });
  if (venue.anonymous) {
    if (!venue.identity.length) add("identity-unset", null, "anonymous = true but [venue] identity is empty, so no identity string is checked; add author names, affiliations and mail domains");
    const fields = pdfinfoFields(pdfinfo);
    const texts = pages.map(p => norm(p.lines.join(" ")));
    venue.identity.forEach((raw, index) => {
      const needle = norm(raw);
      if (!needle) return;
      texts.forEach((t, i) => { if (t.includes(needle)) add("identity-string", i + 1, `identity entry ${index} appears in the text of page ${i + 1}`); });
      for (const [field, value] of fields) if (norm(value).includes(needle)) add("identity-string", null, `identity entry ${index} appears in the PDF ${field} field`);
    });
    if (fields.get("Author")) add("pdf-author-metadata", null, "the PDF Author field is set; clear it (for example \\hypersetup{pdfauthor={}})");
    pages.forEach((p, i) => {
      for (const line of p.lines) {
        if (/^(?:[\dIVX]+(?:\.\d+)*\.?\s+)?acknowledge?ments?\.?$/i.test(line.trim())) add("acknowledgments-present", i + 1, `an acknowledgments heading is on page ${i + 1}; drop it for review`);
      }
      const seen = new Set<string>();
      for (const line of p.lines) {
        for (const m of line.matchAll(/(?:https?:\/\/)?(?:www\.)?([a-z0-9.-]+\.[a-z]{2,})(\/[^\s)\]}>"',;]*)?/gi)) {
          const host = m[1]!.toLowerCase().replace(/\.$/, "");
          if (venue.allowHosts.some(h => host === h || host.endsWith(`.${h}`))) continue;
          const sub = ACCOUNT_SUBDOMAIN_HOSTS.find(h => host.endsWith(`.${h}`) && host.split(".").length === h.split(".").length + 1);
          const site = sub ?? IDENTIFYING_HOSTS.find(h => host === h || host.endsWith(`.${h}`));
          if (!site) continue;
          const segments = (m[2] ?? "").split("/").filter(Boolean);
          // A record path (zenodo.org/records/<id>) names a deposit, not an account.
          const owner = sub ? host.split(".")[0] : /^records?$/i.test(segments[0] ?? "") ? undefined : segments.find(s => !SITE_PAGES.has(s.toLowerCase()));
          if (!owner) continue;
          const key = `${site}/${owner}`;
          if (seen.has(key)) continue;
          seen.add(key);
          add("identifying-link", i + 1, `a ${site} link on page ${i + 1} names an account; use an anonymous mirror or add its host to allowHosts`);
        }
      }
    });
  }
  if (venue.pageSize) {
    const [w, h] = SIZES[venue.pageSize];
    pages.forEach((p, i) => {
      const fits = (a: number, b: number) => Math.abs(p.width - a) <= 1.5 && Math.abs(p.height - b) <= 1.5;
      if (!fits(w, h) && !fits(h, w)) add("page-size", i + 1, `page ${i + 1} is ${p.width.toFixed(1)} x ${p.height.toFixed(1)} pt, not ${venue.pageSize} (${w} x ${h} pt); use the class's ${venue.pageSize} paper option, or fix pageSize in [venue]`);
    });
  }
  return out;
}

const DIMENSIONS = ["textheight", "textwidth", "topmargin", "oddsidemargin", "evensidemargin", "columnsep", "floatsep", "textfloatsep", "intextsep", "abovecaptionskip", "belowcaptionskip"];
// Packages that change the page layout or squeeze space (owner judgment, issue #14 T3).
export const SPACE_SAVING_PACKAGES = ["geometry", "savetrees", "fullpage", "a4wide", "vmargin", "typearea", "titlesec", "setspace", "paralist", "layout", "anysize"];

const D = DIMENSIONS.join("|");
interface Rule { what: string; re: RegExp }
const RULES: Rule[] = [
  { what: "negative \\vspace, \\vskip, \\hspace or \\hskip", re: /\\(?:[vh]space\*?\s*\{\s*-|[vh]skip\s*-)/g },
  { what: "\\geometry call", re: /\\(?:new|restore)?geometry(?![A-Za-z@])/g },
  // \setlength, \addtolength, \advance, or a direct assignment; not a read such as 0.5\textwidth, \the\textwidth or \dimexpr\textwidth-4pt.
  { what: "layout dimension assignment", re: new RegExp(String.raw`\\(?:(?:setlength|addtolength)\s*\{?\s*\\(?:${D})(?![A-Za-z@])|advance\s*\\(?:${D})(?![A-Za-z@])|(?<!(?:\\the|\\dimexpr|\\glueexpr|[\d.=+\-*/(]|width|height)\s*\\?)(?:global\s*\\)?(?:${D})(?![A-Za-z@])(?:\s*=\s*\S|[ \t]+-?[\d.]))`, "g") },
  { what: "line spacing change", re: /\\(?:linespread(?![A-Za-z@])|setstretch\s*\{|(?:re)?newcommand\*?\s*\{?\s*\\baselinestretch|def\s*\\baselinestretch|baselinestretch\s*=)/g },
];
const PACKAGES = /\\(?:usepackage|RequirePackage)\s*(?:\[[^\]]*\])?\s*\{([^}]*)\}/g;
const NEXT = "remove it: keep the venue's layout and meet the page limit by cutting text";

/** layout-override findings for one source file, over the comment-stripped text; lines come from the match offset. */
export function layoutOverrides(file: string, tex: string): VenueFinding[] {
  const text = stripComments(tex);
  const lineAt = (i: number) => text.slice(0, i).split("\n").length;
  const found: { at: number; message: string }[] = [];
  for (const rule of RULES) for (const m of text.matchAll(rule.re)) found.push({ at: m.index, message: `${rule.what}: ${m[0].replace(/\s+/g, " ").trim()}; ${NEXT}` });
  for (const m of text.matchAll(PACKAGES)) {
    const names = m[1]!.split(",").map(n => n.trim()).filter(n => SPACE_SAVING_PACKAGES.includes(n));
    for (const name of names) found.push({ at: m.index, message: `space-saving package: ${name}; ${NEXT}` });
  }
  return found.sort((a, b) => a.at - b.at).map(f => ({ code: "layout-override", file, line: lineAt(f.at), page: null, message: f.message }));
}

export type LockedFile = Uint8Array | { sha256: string } | string;

/** locked-file-modified findings: each locked file against its recorded SHA-256. `read` gives the bytes, a known digest, or why it could not. */
export function lockedFileFindings(venue: VenueConfig, read: (rel: string) => LockedFile): VenueFinding[] {
  const out: VenueFinding[] = [];
  const restore = "restore the template's copy (atex new with the same template into an empty folder has it)";
  for (const file of venue.lockedFiles) {
    const bytes = read(file);
    const want = venue.lockedSha256[file];
    if (typeof bytes === "string") out.push({ code: "locked-file-modified", file, line: null, page: null, message: `locked file ${file} ${bytes}; ${restore}` });
    else if (("sha256" in bytes ? bytes.sha256 : createHash("sha256").update(bytes).digest("hex")) !== want) out.push({ code: "locked-file-modified", file, line: null, page: null, message: `locked file ${file} differs from the template's copy; ${restore}` });
  }
  return out;
}
