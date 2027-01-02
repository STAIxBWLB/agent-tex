export type SourceLocation = { file: string; line: number };
export type FloatRef = SourceLocation;
export type SourceScan = { labels: Map<string, SourceLocation>; refs: Map<string, FloatRef[]>; /** Which lists of floats the sources print. */ lists: { figure: boolean; table: boolean } };

/** Remove TeX comments while preserving newlines and source offsets. */
function withoutComments(source: string): string {
  return source.replace(/%[^\n\r]*/g, (comment, offset, whole) => {
    let slashes = 0;
    for (let i = offset - 1; i >= 0 && whole[i] === "\\"; i--) slashes++;
    return slashes % 2 ? comment : " ".repeat(comment.length);
  });
}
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
  const labels = new Map<string, SourceLocation>(), refs = new Map<string, FloatRef[]>(), lists = { figure: false, table: false };
  for (const [file, text] of sources) {
    const source = withoutComments(text);
    lists.figure ||= /\\listoffigures(?![A-Za-z@])/.test(source);
    lists.table ||= /\\listoftables(?![A-Za-z@])/.test(source);
    let line = 1;
    let scanned = 0;
    for (const m of source.matchAll(/(?<!\\)(?:\\\\)*\\(label|ref|cref|Cref|autoref|subref)\*?\s*/g)) {
      for (; scanned < m.index!; scanned++) if (source[scanned] === "\n") line++;
      let at = m.index! + m[0].length;
      if (m[1] !== "label" && source[at] === "[") {
        const close = source.indexOf("]", at + 1);
        if (close >= 0) at = close + 1;
      }
      const arg = readArg(source, at);
      if (!arg) continue;
      if (m[1] === "label") {
        const key = arg.value.trim();
        if (key && !key.endsWith("@cref")) labels.set(key, { file, line });
        continue;
      }
      for (const name of arg.value.split(",").map(x => x.trim()).filter(Boolean)) {
        const list = refs.get(name) ?? [];
        list.push({ file, line });
        refs.set(name, list);
      }
    }
  }
  return { labels, refs, lists };
}
