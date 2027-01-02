import type { FloatMap } from "../floats/map.ts";
import { labelPage } from "./pdf.ts";
import type { Finding } from "./run.ts";
import { bboxPages } from "./venue.ts";

export interface FloatChecks { expected: string[]; maxDistance: number; minTextChars: number }

export const DEFAULT_FLOATS: FloatChecks = { expected: [], maxDistance: 1, minTextChars: 400 };

type FloatFinding = Omit<Finding, "severity" | "variant">;

/** `partial`: a source was not read, so a float without a reference may have one there. */
export function floatFindings(map: FloatMap, config: FloatChecks, aux: string, bbox: string | null, bodyEndLabel?: string, partial = false): FloatFinding[] {
  const findings: FloatFinding[] = [];
  const end = bodyEndLabel ? labelPage(aux, bodyEndLabel) : null;
  const bodyPdfEnd = end ?? Infinity;
  const pages = bbox === null ? [] : bboxPages(bbox);
  const only = new Set<number>();
  const seen = new Set(map.rows.map(row => row.label));
  for (const label of new Set(config.expected)) {
    if (!seen.has(label)) findings.push({ code: "expected-float-missing", file: null, line: null, page: null, message: `expected float ${label} is missing; add it with that label or update [floats] expected` });
  }
  for (const row of map.rows) {
    const name = row.label ?? `${row.kind} ${row.number}`;
    const where = { file: row.source?.file ?? null, line: row.source?.line ?? null, page: row.pdfPage };
    // A link in the text is a reference too, whatever command made it, such as \hyperref[label]{text}.
    const linked = map.placement === "links" && (row.firstRefPage !== null || row.firstRefUnknown);
    if (!partial && !linked && (!row.label || !row.refs.length)) findings.push({ code: "float-unreferenced", ...where, message: `${name} has no source reference; add a label or refer to it from the text` });
    if (row.pdfPage !== null && row.firstRefPage !== null && Math.abs(row.pdfPage - row.firstRefPage) > config.maxDistance) {
      findings.push({ code: "float-far-from-reference", ...where, message: `${name} is on PDF page ${row.pdfPage}, first referenced on PDF page ${row.firstRefPage}; move it nearer its reference or adjust [floats] maxDistance` });
    }
    if (end != null && row.page !== null && row.page > end) {
      findings.push({ code: "float-after-body", ...where, message: `${name} is on printed page ${row.page}, after ${bodyEndLabel} on page ${end}; place the float within the body` });
    }
    const page = row.pdfPage === null ? undefined : pages[row.pdfPage - 1];
    if (page && row.pdfPage !== null && (row.page ?? row.pdfPage) <= bodyPdfEnd && !only.has(row.pdfPage)
      && page.lines.join("").replace(/\s/g, "").length < config.minTextChars) {
      only.add(row.pdfPage);
      findings.push({ code: "float-only-page", ...where, message: `PDF page ${row.pdfPage} contains ${name} and fewer than ${config.minTextChars} text characters; check its layout or adjust [floats] minTextChars` });
    }
  }
  return findings;
}
