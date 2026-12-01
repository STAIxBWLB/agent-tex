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

/** Pages of `pdftotext -bbox` output: size and text lines (words grouped by baseline, left to right). */
export function bboxPages(html: string): PdfPage[] {
  const pages: PdfPage[] = [];
  let words: { y: number; x: number; t: string }[] = [];
  const flush = () => {
    const page = pages.at(-1);
    if (!page) return;
    words.sort((a, b) => a.y - b.y || a.x - b.x);
    let y = Number.NaN;
    for (const w of words) {
      if (!page.lines.length || Math.abs(w.y - y) > 2) { page.lines.push(w.t); y = w.y; }
      else page.lines[page.lines.length - 1] += ` ${w.t}`;
    }
    words = [];
  };
  const tag = /<page width="([\d.]+)" height="([\d.]+)">|<word xMin="(-?[\d.]+)" yMin="-?[\d.]+" xMax="-?[\d.]+" yMax="(-?[\d.]+)">([^<]*)<\/word>/g;
  for (const m of html.matchAll(tag)) {
    if (m[1] !== undefined) { flush(); pages.push({ width: Number(m[1]), height: Number(m[2]), lines: [] }); continue; }
    words.push({ x: Number(m[3]), y: Number(m[4]), t: unescape(m[5]!) });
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
export const IDENTIFYING_HOSTS = ["github.com", "gitlab.com", "bitbucket.org", "codeberg.org", "huggingface.co", "gitee.com", "sourceforge.net", "kaggle.com", "osf.io", "zenodo.org"];
// Path segments that name a site page rather than an account.
const SITE_PAGES = new Set(["about", "features", "pricing", "docs", "login", "join", "explore", "topics", "marketplace", "search", "blog", "models", "datasets", "spaces", "projects", "record", "records", "communities"]);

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
        for (const m of line.matchAll(/(?:https?:\/\/)?(?:www\.)?([a-z0-9.-]+\.[a-z]{2,})(\/[^\s)\]}>"',;]*)/gi)) {
          const host = m[1]!.toLowerCase();
          const site = IDENTIFYING_HOSTS.find(h => host === h || host.endsWith(`.${h}`));
          if (!site || venue.allowHosts.some(h => host === h || host.endsWith(`.${h}`))) continue;
          const segments = m[2]!.split("/").filter(Boolean);
          const owner = segments.find(s => !SITE_PAGES.has(s.toLowerCase()));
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
      if (!fits(w, h) && !fits(h, w)) add("page-size", i + 1, `page ${i + 1} is ${p.width.toFixed(1)} x ${p.height.toFixed(1)} pt, not ${venue.pageSize} (${w} x ${h} pt)`);
    });
  }
  return out;
}

const DIMENSIONS = ["textheight", "textwidth", "topmargin", "oddsidemargin", "evensidemargin", "columnsep", "floatsep", "textfloatsep", "intextsep", "abovecaptionskip", "belowcaptionskip"];
// Packages that change the page layout or squeeze space (owner judgment, issue #14 T3).
export const SPACE_SAVING_PACKAGES = ["geometry", "savetrees", "fullpage", "a4wide", "vmargin", "typearea", "titlesec", "setspace", "paralist", "compactitem", "layout", "anysize"];

interface Rule { what: string; re: RegExp }
const RULES: Rule[] = [
  { what: "negative \\vspace, \\vskip or \\hspace", re: /\\(?:[vh]space\*?\s*\{\s*-|vskip\s*-|hskip\s*-)/ },
  { what: "\\geometry call", re: /\\(?:new|restore)?geometry\b/ },
  { what: "layout dimension assignment", re: new RegExp(`\\\\(?:(?:set|addto)length\\s*\\{?\\s*\\\\(?:${DIMENSIONS.join("|")})\\b|(?:global\\s*\\\\)?(?:${DIMENSIONS.join("|")})\\s*=?\\s*-?[\\d.])`) },
  { what: "line spacing change", re: /\\(?:linespread\s*\{|setstretch\s*\{|(?:re)?newcommand\s*\{?\s*\\baselinestretch|def\s*\\baselinestretch|baselinestretch\s*=)/ },
  { what: "space-saving package", re: new RegExp(`\\\\(?:usepackage|RequirePackage)\\s*(?:\\[[^\\]]*\\])?\\s*\\{[^}]*\\b(?:${SPACE_SAVING_PACKAGES.join("|")})\\b[^}]*\\}`) },
];

/** layout-override findings for one source file, line by line, with comments removed. */
export function layoutOverrides(file: string, tex: string): VenueFinding[] {
  const out: VenueFinding[] = [];
  stripComments(tex).split("\n").forEach((line, i) => {
    for (const rule of RULES) {
      const m = rule.re.exec(line);
      if (m) out.push({ code: "layout-override", file, line: i + 1, page: null, message: `${rule.what}: ${m[0].trim()}` });
    }
  });
  return out;
}

/** locked-file-modified findings: each locked file against its recorded SHA-256. `read` returns null when absent. */
export function lockedFileFindings(venue: VenueConfig, read: (rel: string) => Uint8Array | null): VenueFinding[] {
  const out: VenueFinding[] = [];
  for (const file of venue.lockedFiles) {
    const bytes = read(file);
    const want = venue.lockedSha256[file];
    if (bytes === null) out.push({ code: "locked-file-modified", file, line: null, page: null, message: `locked file ${file} is missing` });
    else if (createHash("sha256").update(bytes).digest("hex") !== want) out.push({ code: "locked-file-modified", file, line: null, page: null, message: `locked file ${file} differs from the template's copy` });
  }
  return out;
}
