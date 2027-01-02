import { bboxPages, type PdfPage } from "../check/venue.ts";
import { type AuxFloat, type AuxLabel, parseAux, type ParsedAux } from "./aux.ts";
import { scanSourceRefs, type SourceLocation } from "./refs.ts";

export type FloatRow = {
  kind: "figure" | "table"; number: string; label: string | null; caption: string;
  page: number | null; pdfPage: number | null; refs: SourceLocation[]; firstRefPage: number | null;
  source: SourceLocation | null;
};
export type FloatMap = { rows: FloatRow[]; placement: "links" | "text" | "unsupported" };
export type FloatMapInput = { aux: string; bbox: string | null; links: string | null; sources: Iterable<[string, string]> };

type PdfLinks = { links: { page: number; dest: string }[]; dests: Record<string, number> };
function parseLinks(value: string | null): PdfLinks | null {
  if (value === null) return null;
  try {
    const x: unknown = JSON.parse(value);
    if (!x || typeof x !== "object" || !Array.isArray((x as PdfLinks).links) || !(x as PdfLinks).dests || typeof (x as PdfLinks).dests !== "object") return null;
    const data = x as PdfLinks;
    if (!data.links.every(l => Number.isInteger(l.page) && l.page > 0 && typeof l.dest === "string")) return null;
    return data;
  } catch { return null; }
}
function normalizedDest(dest: string): string { return dest.replace(/^\(|\)$/g, "").replace(/^\//, ""); }
function destinationPage(links: PdfLinks, dest: string): number | null {
  const cleaned = normalizedDest(dest);
  const page = links.dests[cleaned];
  return Number.isSafeInteger(page) && page! > 0 ? page! : null;
}
function refPagesForLinks(links: PdfLinks, anchor: string | null): number[] {
  if (!anchor) return [];
  const targetName = normalizedDest(anchor);
  return links.links.filter(l => normalizedDest(l.dest) === targetName).map(l => l.page);
}

/** The label of a float whose list entry has no target, as plain LaTeX writes it. An ambiguous one is left out, never guessed. */
function plainLabel(f: AuxFloat, { floats, labels }: ParsedAux): string | null {
  // The target names the counter and the label has the printed number, so the page does not matter. The target's own number
  // can differ from the printed one: figure.0.1 is Figure 1 before the first chapter, and figure.1.1 can be Figure A.1.
  const named = labels.filter(l => l.number === f.number && l.anchor?.startsWith(`${f.kind}.`));
  if (named.length === 1 && floats.filter(other => other.kind === f.kind && other.number === f.number).length === 1) return named[0]!.name;
  if (f.page === null) return null;
  const here = (x: AuxFloat | AuxLabel) => x.number === f.number && x.page === f.page;
  const near = labels.filter(l => here(l) && (!l.anchor || l.anchor.startsWith(`${f.kind}.`)));
  if (near.length !== 1) return null;
  // Without a target, the label can belong to a float of the other kind too.
  return floats.filter(other => here(other) && (!near[0]!.anchor || other.kind === f.kind)).length === 1 ? near[0]!.name : null;
}

const bare = (text: string) => text.normalize("NFKC").toLowerCase().replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
/** The words of a page, normalized, with their place in the line. */
type Word = { text: string; first: boolean; last: boolean };
const pageWords = (page: PdfPage): Word[] => page.lines.flatMap(line => line.split(/\s+/).filter(Boolean).map((text, i, all) => ({ text: bare(text), first: i === 0, last: i === all.length - 1 })));
const NAMES = { figure: new Set(["figure", "fig"]), table: new Set(["table"]) };
const captionHead = (f: AuxFloat) => f.caption.split(" ").map(bare).filter(Boolean).slice(0, 6);

/** Whether the words from `at` start the float's caption. Math and macros in it print differently, so most of its first words are enough. */
function startsCaption(f: AuxFloat, words: Word[], at: number): boolean {
  const head = captionHead(f);
  const shown = words.slice(at, at + head.length + 3).map(w => w.text);
  let from = 0, found = 0;
  for (const word of head) {
    const i = shown.indexOf(word, from);
    // Only a symbol may stand before the first word: in "Figure 1 shows the overview" the caption "Overview" does not start.
    if (i < 0 || (!found && shown.slice(0, i).some(w => w.length > 1))) continue;
    found++; from = i + 1;
  }
  return found * 2 > head.length;
}

/** Whether the page shows the float's entry of a list of figures or tables: a line with its number, its caption, and then its page at the end of a line. */
function listed(f: AuxFloat, words: Word[], own: boolean): boolean {
  return words.some((w, i) => {
    if (!w.first) return false;
    // Some classes print "Figure 1" in the list. On the float's own page that is its caption.
    const at = !own && NAMES[f.kind].has(w.text) ? i + 1 : i;
    // A caption of symbols alone has no words to compare.
    return words[at]?.text === bare(f.number) && (!captionHead(f).length || startsCaption(f, words, at + 1)) && words.slice(at + 1).some(x => x.last && x.text === bare(f.printed));
  });
}

/** Whether the text of the page refers to the float by name, as in "Figure 1", apart from its caption and its list entry. */
function mentioned(f: AuxFloat, words: Word[]): boolean {
  return words.some((w, i) => NAMES[f.kind].has(w.text) && words[i + 1]?.text === bare(f.number) && !startsCaption(f, words, i + 2));
}

/** Build the paper float index from the captured aux file, PDF evidence and exact snapshot sources. */
export function floatMap(input: FloatMapInput): FloatMap {
  const parsed = parseAux(input.aux);
  const scanned = scanSourceRefs(input.sources);
  const links = parseLinks(input.links);
  const parsedPages = input.bbox === null ? [] : bboxPages(input.bbox);
  const usableLinkAnchor = links !== null && parsed.floats.some(f => f.anchor !== null && destinationPage(links, f.anchor) !== null);
  const pages = parsedPages.length > 0 ? parsedPages : null;
  const placement: FloatMap["placement"] = usableLinkAnchor ? "links" : pages ? "text" : "unsupported";
  const anchorOf = (f: AuxFloat, label: string | null) => f.anchor ?? parsed.labels.find(l => l.name === label)?.anchor ?? null;
  const labelOf = (f: AuxFloat) => f.anchor ? parsed.labels.find(l => l.anchor === f.anchor)?.name ?? null : plainLabel(f, parsed);
  // The links of a list of figures or tables have the same targets as references. The text of the pages tells them apart.
  const words = placement === "links" && (scanned.lists.figure || scanned.lists.table) ? parsedPages.map(pageWords) : [];
  const entries = new Map(parsed.floats.map(f => {
    const own = links && f.anchor ? destinationPage(links, f.anchor) : null;
    return [f, scanned.lists[f.kind] ? words.flatMap((w, i) => listed(f, w, own === i + 1) ? [i + 1] : []) : []];
  }));
  /** Pages with a link that is a reference; none when that cannot be told from the links of a list. */
  const bodyPages = (f: AuxFloat, pages: number[]): number[] => {
    const entry = entries.get(f)!;
    if (!entry.length) return parsed.floats.some(other => other.kind === f.kind && entries.get(other)!.length) ? [] : pages;
    const body = pages.filter(page => !entry.includes(page));
    const unsure = pages.filter(page => entry.includes(page) && mentioned(f, words[page - 1]!));
    return Math.min(...unsure) < Math.min(...body) ? [] : body;
  };
  const rows: FloatRow[] = parsed.floats.map(f => {
    const label = labelOf(f);
    const source = label ? scanned.labels.get(label) ?? null : null;
    const refs = label ? scanned.refs.get(label) ?? [] : [];
    const anchor = anchorOf(f, label);
    let refPages: number[] = [];
    if (placement === "links" && links) refPages = bodyPages(f, refPagesForLinks(links, anchor));
    else if (pages) {
      const pattern = f.kind === "figure" ? new RegExp(`\\b(?:figure|fig\\.)\\s*${escapeRegExp(f.number)}\\b`, "i") : new RegExp(`\\btable\\s*${escapeRegExp(f.number)}\\b`, "i");
      pages.forEach((p, i) => {
        const pageNum = i + 1;
        for (const line of p.lines) for (const m of line.matchAll(new RegExp(pattern.source, "gi"))) {
          const after = line.slice(m.index! + m[0].length);
          if (pageNum === f.page && /^\s*[.:]/.test(after)) continue;
          refPages.push(pageNum);
        }
      });
    }
    // A printed page outside the PDF, or below 1, says nothing about the PDF page.
    const printed = f.page !== null && f.page >= 1 && !(pages && f.page > pages.length) ? f.page : null;
    return { kind: f.kind, number: f.number, label, caption: f.caption, page: f.page,
      pdfPage: anchor && links ? destinationPage(links, anchor) ?? printed : printed,
      refs, firstRefPage: refPages.reduce<number | null>((min, page) => min === null ? page : Math.min(min, page), null), source };
  });
  return { rows, placement: placement === "text" && rows.some(row => row.refs.length) && !rows.some(row => row.firstRefPage !== null) ? "unsupported" : placement };
}
function escapeRegExp(s: string): string { return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"); }
