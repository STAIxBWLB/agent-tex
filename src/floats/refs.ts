export type SourceLocation = { file: string; line: number };
export type FloatRef = SourceLocation;
export type SourceScan = { labels: Map<string, SourceLocation>; refs: Map<string, FloatRef[]> };

/** Remove TeX comments and the literal text of \verb and \string while preserving newlines and source offsets. A comment becomes vertical tabs. */
function withoutComments(source: string): string {
  // Any other escaped character, such as a literal \%, is kept and does not start a comment. TeX skips spaces after \verb and \verb*; a star after a space is a delimiter.
  return source.replace(/\\verb(?:\*|(?![A-Za-z*]))[ \t]*(\S)[^\n\r]*?\1|\\string[ \t]*\\(?:[A-Za-z]+|[^\n\r])|\\[\s\S]|%[^\n\r]*/g, match => match.length === 2 && match[0] === "\\" ? match : (match[0] === "%" ? "\v" : " ").repeat(match.length));
}
/** A label as TeX reads it: a comment joins its line with the next one, without the indentation of that. */
function labelName(raw: string): string { return raw.replace(/\v+\r?\n[ \t]*/g, "").trim(); }
function readArg(s: string, start: number): { value: string; end: number } | null {
  while (/\s/.test(s[start] ?? "")) start++;
  if (s[start] !== "{") return null;
  let depth = 1, value = "";
  for (let i = start + 1; i < s.length; i++) {
    const c = s[i]!;
    if (c === "\\") { value += c + (s[++i] ?? ""); continue; }
    if (c === "{") depth++;
    if (c === "}" && --depth === 0) return { value, end: i + 1 };
    value += c;
  }
  return null;
}

/** Find label declarations and references in snapshot TeX sources. */
export function scanSourceRefs(sources: Iterable<[string, string]>): SourceScan {
  const labels = new Map<string, SourceLocation>(), refs = new Map<string, FloatRef[]>();
  const add = (name: string, at: FloatRef) => { const list = refs.get(name); if (list) list.push(at); else refs.set(name, [at]); };
  for (const [file, text] of sources) {
    const source = withoutComments(text);
    let line = 1;
    let scanned = 0;
    for (const m of source.matchAll(/(?<!\\)(?:\\\\)*\\(label|ref|cref|Cref|autoref|subref|hyperref)\*?\s*/g)) {
      for (; scanned < m.index!; scanned++) if (source[scanned] === "\n") line++;
      let at = m.index! + m[0].length;
      if (m[1] === "hyperref") {
        // \hyperref[label]{text}, also with the label in braces; the form with four groups in braces is a link to a URL.
        const option = /\[(?:\s*\{([^{}]*)\}\s*|([^\]{}]*))\]/y;
        option.lastIndex = at;
        const found = option.exec(source), key = labelName(found?.[1] ?? found?.[2] ?? "");
        if (key) add(key, { file, line });
        continue;
      }
      if (m[1] !== "label" && source[at] === "[") {
        const close = source.indexOf("]", at + 1);
        if (close >= 0) at = close + 1;
      }
      const arg = readArg(source, at);
      if (!arg) continue;
      if (m[1] === "label") {
        const key = labelName(arg.value);
        if (key && !key.endsWith("@cref")) labels.set(key, { file, line });
        continue;
      }
      for (const name of labelName(arg.value).split(",").map(x => x.trim()).filter(Boolean)) add(name, { file, line });
    }
  }
  return { labels, refs };
}
