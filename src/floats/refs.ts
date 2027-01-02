export type SourceLocation = { file: string; line: number };
export type FloatRef = SourceLocation;
export type SourceScan = { labels: Map<string, SourceLocation>; refs: Map<string, FloatRef[]> };

/** Blank the literal text of \verb, verbatim, \string and URLs, and mark comments with NUL, while preserving newlines and source offsets. */
function withoutComments(source: string): string {
  // Any other escaped character, such as a literal \%, is kept and does not start a comment. TeX skips spaces after \verb and \verb*; a star after a space is a delimiter.
  // A percent sign in a URL is no comment.
  return source.replace(/\\begin(?:\s|%[^\n\r]*)*\{(verbatim\*?)\}[\s\S]*?\\end\{\1\}|\\(?:url|nolinkurl|path|href\s*(?:\[[^\]\n\r]*\])?)\s*\{[^{}\n\r]*\}|\\(?:url|nolinkurl|path)\s*([|!"])[^\n\r]*?\2|\\verb(?:\*|(?![A-Za-z*]))[ \t]*(\S)[^\n\r]*?\3|\\string[ \t]*\\(?:[A-Za-z]+|[^\n\r])|\\[\s\S]|%[^\n\r]*/g, match => match.length === 2 && match[0] === "\\" ? match : match.replace(/[^\n\r]/g, match[0] === "%" ? "\0" : " "));
}
/** A label as TeX reads it: a comment takes its line break and the indentation after it along, and other blanks are one space, also at the ends. A Unicode space is a character like any other. */
function labelText(value: string): string {
  return value.replace(/\0+(?:\r\n?|\n)?[ \t]*/g, "").replace(/[ \t\r\n]+/g, " ");
}
function readArg(s: string, start: number): { value: string; end: number } | null {
  while (/[\s\0]/.test(s[start] ?? "")) start++;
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
  for (const [file, text] of sources) {
    const source = withoutComments(text);
    let line = 1;
    let scanned = 0;
    for (const m of source.matchAll(/(?<!\\)(?:\\\\)*\\(label|ref|cref|Cref|autoref|subref)\*?[\s\0]*/g)) {
      for (; scanned < m.index!; scanned++) if (source[scanned] === "\n") line++;
      let at = m.index! + m[0].length;
      if (m[1] !== "label" && source[at] === "[") {
        const close = source.indexOf("]", at + 1);
        if (close >= 0) at = close + 1;
      }
      const arg = readArg(source, at);
      if (!arg) continue;
      if (m[1] === "label") {
        const key = labelText(arg.value);
        if (key.trim() && !key.endsWith("@cref")) labels.set(key, { file, line });
        continue;
      }
      // Only cleveref's commands take a list; for the others a comma belongs to the label.
      for (const name of /^cref$/i.test(m[1]!) ? arg.value.split(",").map(x => labelText(x).trim()) : [labelText(arg.value)]) {
        if (!name.trim()) continue;
        const list = refs.get(name) ?? [];
        list.push({ file, line });
        refs.set(name, list);
      }
    }
  }
  return { labels, refs };
}
