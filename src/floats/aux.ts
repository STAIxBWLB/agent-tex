/** Parsed list-of-figures/tables entries and labels from a LaTeX .aux file. */
/** `page` is null when the printed page is not a plain number; `printed` is the page as written. */
export type AuxFloat = { kind: "figure" | "table"; number: string; caption: string; page: number | null; printed: string; anchor: string | null };
export type AuxLabel = { name: string; number: string; page: number | null; printed: string; caption: string; anchor: string | null };
/** `renamed`: the name of a PDF destination by its anchor, where hyperref's destlabel option gave it the name of a label. */
export type ParsedAux = { floats: AuxFloat[]; labels: AuxLabel[]; renamed: Map<string, string> };

function group(s: string, from: number): { value: string; end: number } | null {
  while (/\s/.test(s[from] ?? "")) from++;
  if (s[from] !== "{") return null;
  let depth = 1, value = "";
  for (let i = from + 1; i < s.length; i++) {
    const c = s[i]!;
    if (c === "\\") { value += c + (s[++i] ?? ""); continue; }
    if (c === "{") depth++;
    if (c === "}" && --depth === 0) return { value, end: i + 1 };
    value += c;
  }
  return null;
}
function args(s: string, from: number, count: number): string[] {
  const out: string[] = [];
  for (let n = 0; n < count; n++) {
    const g = group(s, from);
    if (!g) break;
    out.push(g.value);
    from = g.end;
  }
  return out;
}
function page(s: string): number | null {
  const printed = Number(s.trim());
  return /^-?\d+$/.test(s.trim()) && Number.isSafeInteger(printed) ? printed : null;
}
function unprotect(s: string): string { return s.replace(/\\protect\s*/g, "").replace(/\\ignorespaces/g, "").replace(/\\relax/g, "").trim(); }
function plain(s: string): string { return unprotect(s).replace(/\\numberline\s*\{[^{}]*\}/g, "").replace(/\\[A-Za-z@]+\*?(?:\[[^\]]*\])?/g, "").replace(/[{}]/g, "").replace(/\s+/g, " ").trim(); }

export function parseAux(input: string): ParsedAux {
  const floats: AuxFloat[] = [], labels: AuxLabel[] = [];
  for (const m of input.matchAll(/\\@writefile\s*\{(lof|lot)\}\s*/g)) {
    const content = group(input, m.index! + m[0].length);
    if (!content) continue;
    for (const c of content.value.matchAll(/\\contentsline\s*/g)) {
      const a = args(content.value, c.index! + c[0].length, 4);
      if (a.length < 3 || (a[0] !== "figure" && a[0] !== "table")) continue;
      const numberline = /\\numberline\s*/.exec(a[1]!);
      const num = numberline && group(a[1]!, numberline.index + numberline[0].length)?.value.trim();
      if (!num) continue;
      const kind = a[0] as "figure" | "table";
      floats.push({ kind, number: num, caption: plain(a[1]!).slice(0, 120), page: page(a[2]!), printed: a[2]!.trim(), anchor: a[3]?.trim() || null });
    }
  }
  for (const m of input.matchAll(/\\newlabel\s*\{/g)) {
    const name = group(input, m.index! + m[0].length - 1);
    if (!name || name.value.endsWith("@cref")) continue;
    const [body] = args(input, name.end, 1);
    if (body === undefined) continue;
    const fields = args(body, 0, 5);
    if (fields.length < 2) continue;
    labels.push({ name: name.value, number: fields[0]!.trim(), page: page(fields[1]!), printed: fields[1]!.trim(), caption: plain(fields[2] ?? ""), anchor: fields[3]?.trim() || null });
  }
  const renamed = new Map<string, string>();
  for (const m of input.matchAll(/\\hyper@newdestlabel\s*(?=\{)/g)) {
    const [anchor, name] = args(input, m.index! + m[0].length, 2);
    if (anchor && name) renamed.set(anchor.trim(), name.trim());
  }
  return { floats, labels, renamed };
}
