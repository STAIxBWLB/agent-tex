// Bibliography keys and citations (issue #5: unknown-cite-key, unused-bib-entry). Text-level scanning, no TeX evaluation.

/** Drop TeX comments: an unescaped % to the end of the line. */
export function stripComments(tex: string): string {
  return tex.replace(/(^|[^\\])%.*$/gm, "$1");
}

/** Entry keys of a .bib file; @string, @preamble and @comment are not entries. */
export function bibKeys(bib: string): string[] {
  const keys: string[] = [];
  for (const m of bib.matchAll(/@\s*([A-Za-z]+)\s*[{(]\s*([^,\s{}()]+)\s*,/g)) {
    if (!/^(string|preamble|comment)$/i.test(m[1]!)) keys.push(m[2]!);
  }
  return keys;
}

export interface Citation { key: string; line: number }

/** Keys cited by \cite-like commands (\cite, \citep, \parencite, \textcite, \nocite, ...), with optional arguments. */
export function citeKeys(tex: string): Citation[] {
  const out: Citation[] = [];
  const text = stripComments(tex);
  const re = /\\(?:[A-Za-z]*cite[A-Za-z]*|nocite)\*?\s*(?:\[[^\]]*\]\s*){0,2}\{([^}]*)\}/g;
  for (const m of text.matchAll(re)) {
    const line = text.slice(0, m.index).split("\n").length;
    for (const key of m[1]!.split(",")) if (key.trim()) out.push({ key: key.trim(), line });
  }
  return out;
}

/** \bibitem keys of a thebibliography environment. */
export function bibitemKeys(tex: string): string[] {
  return [...stripComments(tex).matchAll(/\\bibitem\s*(?:\[[^\]]*\])?\s*\{([^}]+)\}/g)].map(m => m[1]!.trim());
}

/** .bib files named by \bibliography{a,b} and \addbibresource{x.bib}, relative to the main file's directory. */
export function bibFiles(tex: string): string[] {
  const text = stripComments(tex);
  const out: string[] = [];
  for (const m of text.matchAll(/\\bibliography\s*\{([^}]*)\}/g)) {
    for (const name of m[1]!.split(",")) if (name.trim()) out.push(name.trim().endsWith(".bib") ? name.trim() : `${name.trim()}.bib`);
  }
  for (const m of text.matchAll(/\\addbibresource\s*(?:\[[^\]]*\])?\s*\{([^}]+)\}/g)) out.push(m[1]!.trim());
  return out;
}
