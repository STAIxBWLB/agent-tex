// atex ares build (issue #10): what the host does with pandoc's output. The conversion itself runs in the container.

type Node = { t?: string; c?: unknown };
const isNode = (v: unknown): v is Node => !!v && typeof v === "object" && !Array.isArray(v) && typeof (v as Node).t === "string";

/** Visit every pandoc AST node (depth first). */
function walk(value: unknown, visit: (node: Node) => void): void {
  if (Array.isArray(value)) { for (const v of value) walk(v, visit); return; }
  if (!value || typeof value !== "object") return;
  if (isNode(value)) visit(value);
  for (const v of Object.values(value)) walk(v, visit);
}

/** Citation keys of the manuscript ([@key], @key). */
export function citedKeys(ast: unknown): string[] {
  const keys = new Set<string>();
  walk(ast, node => {
    if (node.t !== "Cite" || !Array.isArray(node.c) || !Array.isArray(node.c[0])) return;
    for (const c of node.c[0] as { citationId?: unknown }[]) if (typeof c?.citationId === "string") keys.add(c.citationId);
  });
  return [...keys];
}

/** Image targets of the manuscript, in order, without duplicates. */
export function imageTargets(ast: unknown): string[] {
  const out = new Set<string>();
  walk(ast, node => {
    const target = node.t === "Image" && Array.isArray(node.c) ? (node.c[2] as unknown[] | undefined)?.[0] : undefined;
    if (typeof target === "string") out.add(target);
  });
  return [...out];
}

// Inlines that the PDF renders differently (citations, math, notes, raw TeX, images) are left out; the gap check below tolerates them.
const SKIP = new Set(["Cite", "Math", "Note", "RawInline", "Image"]);

function inlineText(inlines: unknown): string {
  if (!Array.isArray(inlines)) return "";
  let text = "";
  for (const node of inlines) {
    if (!isNode(node) || SKIP.has(node.t!)) { text += " "; continue; }
    const c = node.c as unknown[];
    switch (node.t) {
      case "Str": text += node.c as string; break;
      case "Space": case "SoftBreak": case "LineBreak": text += " "; break;
      case "Code": text += c[1] as string; break;
      case "Link": case "Span": text += inlineText(c[1]); break;
      case "Quoted": text += inlineText(c[1]); break;
      default: text += inlineText(node.c); // Emph, Strong, Underline, Strikeout, Superscript, Subscript, SmallCaps
    }
  }
  return text;
}

/** The running-text paragraphs (and headings) of the manuscript, including those inside quotes, lists and divs. Tables, figures, code and raw blocks are left out. */
export function paragraphs(ast: unknown): string[] {
  const out: string[] = [];
  const blocks = (list: unknown) => {
    if (!Array.isArray(list)) return;
    for (const b of list) {
      if (!isNode(b)) continue;
      const c = b.c as unknown[];
      if (b.t === "Para" || b.t === "Plain") out.push(inlineText(b.c));
      else if (b.t === "Header") out.push(inlineText(c[2]));
      else if (b.t === "LineBlock") for (const line of b.c as unknown[]) out.push(inlineText(line));
      else if (b.t === "BlockQuote") blocks(b.c);
      else if (b.t === "Div") blocks(c[1]);
      else if (b.t === "BulletList") for (const item of b.c as unknown[]) blocks(item);
      else if (b.t === "OrderedList") for (const item of c[1] as unknown[]) blocks(item);
    }
  };
  blocks((ast as { blocks?: unknown })?.blocks);
  return out;
}

/** Letters and digits only, lower case, ligatures unfolded: what survives typesetting and text extraction. */
export const normalize = (text: string) => text.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");

export function sentences(paragraph: string): string[] {
  return paragraph.split(/(?<=[.!?])\s+/).map(s => s.trim()).filter(Boolean);
}

const MIN_WORDS = 3;
// ponytail: words must appear in order with at most GAP characters between them, which absorbs a citation label, a footnote
// mark, an omitted formula or a running head at a page break. A sentence the PDF lost entirely cannot match by chance unless
// all its words recur in order within that window; raise GAP only with evidence of false reports.
const GAP = 200;

function present(words: string[], text: string): boolean {
  for (let start = text.indexOf(words[0]!); start >= 0; start = text.indexOf(words[0]!, start + 1)) {
    let end = start + words[0]!.length;
    let ok = true;
    for (const w of words.slice(1)) {
      const at = text.indexOf(w, end);
      if (at < 0 || at - end > GAP) { ok = false; break; }
      end = at + w.length;
    }
    if (ok) return true;
  }
  return false;
}

/** Sentences of the manuscript whose words do not appear, in order, in the PDF text. */
export function droppedSentences(paras: string[], pdfText: string): string[] {
  const text = normalize(pdfText);
  const missing: string[] = [];
  for (const para of paras) {
    for (const sentence of sentences(para)) {
      const words = sentence.split(/\s+/).map(normalize).filter(Boolean);
      if (words.length >= MIN_WORDS && !present(words, text)) missing.push(sentence);
    }
  }
  return missing;
}

// Pandoc's LaTeX writer uses these outside its own standalone template (pandoc 3.1 and later).
// amsmath and amssymb are the article wrapper's: acmart loads its own math fonts, and amssymb clashes with them (\Bbbk).
const PANDOC_PREAMBLE = String.raw`\usepackage{graphicx,longtable,booktabs,array,calc}
\makeatletter
\def\maxwidth{\ifdim\Gin@nat@width>\linewidth\linewidth\else\Gin@nat@width\fi}
\setkeys{Gin}{width=\maxwidth,keepaspectratio}
\newsavebox\atex@bounded
\providecommand\pandocbounded[1]{\sbox\atex@bounded{#1}\ifdim\wd\atex@bounded>\linewidth\resizebox{\linewidth}{!}{\usebox\atex@bounded}\else\usebox\atex@bounded\fi}
\makeatother
\providecommand{\tightlist}{\setlength{\itemsep}{0pt}\setlength{\parskip}{0pt}}
\providecommand{\passthrough}[1]{#1}
`;

/** Escape plain text for LaTeX (metadata from paper/atex.toml). */
export function texEscape(text: string): string {
  const map: Record<string, string> = {
    "\\": "\\textbackslash{}", "{": "\\{", "}": "\\}", "$": "\\$", "&": "\\&", "#": "\\#", "_": "\\_", "%": "\\%",
    "^": "\\textasciicircum{}", "~": "\\textasciitilde{}",
  };
  return text.replace(/[\\{}$&#_%^~]/g, ch => map[ch]!).replace(/[\r\n]+/g, " ");
}

export interface WrapInput { title?: string; authors?: string[]; abstract?: string; bibliography: boolean }

export const ARES_TEMPLATES = ["article", "acmart"] as const;
export type AresTemplate = (typeof ARES_TEMPLATES)[number];

/** main.tex around pandoc's body.tex: `article` with numeric natbib, `acmart` (sigconf, nonacm) with its own natbib. */
export function wrap(template: AresTemplate, meta: WrapInput): string {
  const title = texEscape(meta.title ?? "");
  const authors = (meta.authors ?? []).map(texEscape);
  const abstract = meta.abstract ? `\\begin{abstract}\n${texEscape(meta.abstract)}\n\\end{abstract}\n` : "";
  if (template === "acmart") {
    return [
      "\\documentclass[sigconf,nonacm]{acmart}", PANDOC_PREAMBLE + `\\title{${title}}`,
      ...authors.map(a => `\\author{${a}}`), "\\begin{document}", abstract + "\\maketitle", "\\input{body}",
      ...(meta.bibliography ? ["\\bibliographystyle{ACM-Reference-Format}", "\\bibliography{references}"] : []), "\\end{document}", "",
    ].join("\n");
  }
  return [
    "\\documentclass{article}", "\\usepackage[T1]{fontenc}", "\\usepackage{lmodern}", "\\usepackage{amsmath,amssymb}", "\\usepackage[numbers]{natbib}", PANDOC_PREAMBLE + "\\usepackage{hyperref}",
    `\\title{${title}}`, `\\author{${authors.join(" \\and ")}}`, "\\date{}", "\\begin{document}", "\\maketitle", abstract + "\\input{body}",
    ...(meta.bibliography ? ["\\bibliographystyle{plainnat}", "\\bibliography{references}"] : []), "\\end{document}", "",
  ].join("\n");
}
