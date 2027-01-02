import { bboxPages } from "../check/venue.ts";
import { type AuxFloat, type AuxLabel, parseAux, type ParsedAux } from "./aux.ts";
import { scanSourceRefs, type SourceLocation } from "./refs.ts";

export type FloatRow = {
  kind: "figure" | "table"; number: string; label: string | null; caption: string;
  page: number | null; pdfPage: number | null; refs: SourceLocation[]; firstRefPage: number | null;
  /** Set when the first page is not known: an earlier link may be a reference too, or the links to the float's renamed target are not known. */
  firstRefUnknown?: true;
  source: SourceLocation | null;
};
export type FloatMap = { rows: FloatRow[]; placement: "links" | "text" | "unsupported" };
export type FloatMapInput = { aux: string; bbox: string | null; links: string | null; sources: Iterable<[string, string]> };

/** `list` is true for a link in a list of figures or tables, and null when the build does not show whether it is one. Images before 2026.9 never set it. */
type PdfLinks = { links: { page: number; dest: string; list?: true | null }[]; dests: Record<string, number> };
function parseLinks(value: string | null): PdfLinks | null {
  if (value === null) return null;
  try {
    const x: unknown = JSON.parse(value);
    if (!x || typeof x !== "object" || !Array.isArray((x as PdfLinks).links) || !(x as PdfLinks).dests || typeof (x as PdfLinks).dests !== "object") return null;
    const data = x as PdfLinks;
    if (!data.links.every(l => Number.isInteger(l.page) && l.page > 0 && typeof l.dest === "string" && (l.list === undefined || l.list === null || l.list === true))) return null;
    return data;
  } catch { return null; }
}
function destinationPage(links: PdfLinks, dest: string): number | null {
  const page = Object.hasOwn(links.dests, dest) ? links.dests[dest] : null;
  return Number.isSafeInteger(page) && page! > 0 ? page! : null;
}
/** The first page with a reference to the target; null without one, and "unknown" when an earlier link may be one or not. */
function firstLinkedPage(links: PdfLinks, anchor: string | null): number | "unknown" | null {
  if (!anchor) return null;
  const first = (list: null | undefined) => Math.min(...links.links.filter(l => l.list === list && l.dest === anchor).map(l => l.page));
  const known = first(undefined);
  return known === Infinity ? null : known <= first(null) ? known : "unknown";
}

/** The label of a float whose list entry has no target, as plain LaTeX writes it. An ambiguous one is left out, never guessed. */
function plainLabel(f: AuxFloat, { floats, labels }: ParsedAux): string | null {
  // The printed page is compared as written, so a Roman number works too.
  // ponytail: a footnote or eqnarray has its own number but the target of the last caption, so an unlabelled figure can take
  // its label when number and page agree. The .aux file does not tell them apart; that needs evidence from the build.
  const here = (x: AuxFloat | AuxLabel) => x.number === f.number && x.printed === f.printed;
  // A section or table can have the same number on the same page; the target of its label names its own counter.
  const near = labels.filter(l => here(l) && (!l.anchor || l.anchor.startsWith(`${f.kind}.`)));
  if (near.length !== 1) return null;
  // Without a target, the label can belong to a float of the other kind too.
  return floats.filter(other => here(other) && (!near[0]!.anchor || other.kind === f.kind)).length === 1 ? near[0]!.name : null;
}

/** Build the paper float index from the captured aux file, PDF evidence and exact snapshot sources. */
export function floatMap(input: FloatMapInput): FloatMap {
  const parsed = parseAux(input.aux);
  const scanned = scanSourceRefs(input.sources);
  const links = parseLinks(input.links);
  const parsedPages = input.bbox === null ? [] : bboxPages(input.bbox);
  // A renamed destination shows that the PDF has links. The text search never stands in for them, whatever is missing: it would count a list entry as a reference.
  const floats = parsed.floats.map(f => {
    const label = f.anchor ? parsed.labels.find(l => l.anchor === f.anchor)?.name ?? null : plainLabel(f, parsed);
    return { f, label, anchor: f.anchor ?? parsed.labels.find(l => l.name === label)?.anchor ?? null };
  });
  const renamed = floats.some(({ anchor }) => anchor !== null && parsed.renamed.has(anchor));
  const usableLinkAnchor = links !== null && (renamed || floats.some(({ anchor }) => anchor !== null && destinationPage(links, anchor) !== null));
  const pages = parsedPages.length > 0 ? parsedPages : null;
  const placement: FloatMap["placement"] = usableLinkAnchor ? "links" : pages && !renamed ? "text" : "unsupported";
  const rows: FloatRow[] = floats.map(({ f, label, anchor }) => {
    const source = label ? scanned.labels.get(label) ?? null : null;
    const refs = label ? scanned.refs.get(label) ?? [] : [];
    const dest = anchor && (parsed.renamed.get(anchor) ?? anchor);
    const refPages: number[] = [];
    if (placement === "text" && pages) {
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
    const linked = placement === "links" && links ? firstLinkedPage(links, dest) : refPages[0] ?? null;
    // TeX writes the target of each float, linked or not. The image leaves out a name it cannot read, and then also the links to it.
    const lost = dest !== null && parsed.renamed.has(anchor!) && !(links && destinationPage(links, dest) !== null);
    const first = linked === null && lost ? "unknown" : linked;
    return { kind: f.kind, number: f.number, label, caption: f.caption, page: f.page,
      // The printed page can be another page of the PDF, so it does not stand in for a target that the link data should have.
      pdfPage: dest && links ? destinationPage(links, dest) ?? (lost ? null : printed) : printed,
      refs, firstRefPage: first === "unknown" ? null : first, ...(first === "unknown" ? { firstRefUnknown: true as const } : {}), source };
  });
  return { rows, placement: placement === "text" && rows.some(row => row.refs.length) && !rows.some(row => row.firstRefPage !== null) ? "unsupported" : placement };
}
function escapeRegExp(s: string): string { return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"); }
