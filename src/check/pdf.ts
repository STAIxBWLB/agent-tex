// Parsers for the raw tool outputs atex-run returns for atex check (issue #5). Input is untrusted text: parse, never evaluate.

export interface Pdfinfo { pages: number | null }

export function parsePdfinfo(text: string): Pdfinfo {
  const m = /^Pages:\s+(\d+)\s*$/m.exec(text);
  return { pages: m ? Number(m[1]) : null };
}

export interface PdfFont { name: string; type: string; embedded: boolean }

/** pdffonts prints a fixed-width table; the dash line under the header gives the column ranges. */
export function parsePdffonts(text: string): PdfFont[] {
  const lines = text.split("\n");
  const dash = lines.findIndex(l => /^-+( -+)+\s*$/.test(l));
  if (dash < 0) return [];
  const cols: [number, number][] = [];
  for (const m of lines[dash]!.matchAll(/-+/g)) cols.push([m.index, m.index + m[0].length]);
  if (cols.length < 4) return [];
  const fonts: PdfFont[] = [];
  for (const line of lines.slice(dash + 1)) {
    if (!line.trim()) continue;
    const cell = (i: number) => line.slice(cols[i]![0], i + 1 < cols.length ? cols[i + 1]![0] : undefined).trim();
    fonts.push({ name: cell(0), type: cell(1), embedded: cell(3) === "yes" });
  }
  return fonts;
}

export interface OutsideWord { page: number; text: string; box: [number, number, number, number]; pageSize: [number, number] }

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'" };
export const unescape = (s: string) => s.replace(/&(amp|lt|gt|quot|apos|#\d+);/g, (_, e: string) =>
  e.startsWith("#") ? String.fromCodePoint(Math.min(Number(e.slice(1)), 0x10ffff)) : ENTITIES[e]!);

/**
 * Words whose box crosses the page box in `pdftotext -bbox` output. pdftotext drops glyphs that lie wholly outside the
 * page, so text cut by an edge shows up as a word that straddles it; text placed entirely off the page is not visible
 * here (validated in #5 T1).
 */
export function outsidePageBox(html: string, tolerance = 0.5, limit = 200): OutsideWord[] {
  const found: OutsideWord[] = [];
  let page = 0;
  let size: [number, number] = [0, 0];
  const tag = /<page width="([\d.]+)" height="([\d.]+)">|<word xMin="(-?[\d.]+)" yMin="(-?[\d.]+)" xMax="(-?[\d.]+)" yMax="(-?[\d.]+)">([^<]*)<\/word>/g;
  for (const m of html.matchAll(tag)) {
    if (m[1] !== undefined) { page++; size = [Number(m[1]), Number(m[2])]; continue; }
    const box: [number, number, number, number] = [Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6])];
    if (box[0] < -tolerance || box[1] < -tolerance || box[2] > size[0] + tolerance || box[3] > size[1] + tolerance) {
      found.push({ page, text: unescape(m[7]!), box, pageSize: size });
      if (found.length >= limit) break;
    }
  }
  return found;
}

/** The printed page of a label from the .aux: `\newlabel{name}{{number}{page}...}`. Null when absent or not an integer. */
export function labelPage(aux: string, label: string): number | null | undefined {
  const head = `\\newlabel{${label}}{{`;
  const at = aux.indexOf(head);
  if (at < 0) return undefined;
  // Skip the label number group, which may nest braces, then read the page group.
  let i = at + head.length;
  let depth = 1;
  for (; i < aux.length && depth > 0; i++) {
    if (aux[i] === "{") depth++;
    else if (aux[i] === "}") depth--;
  }
  const m = /^\{([^{}]*)\}/.exec(aux.slice(i, i + 64));
  if (!m) return null;
  return /^\d+$/.test(m[1]!.trim()) ? Number(m[1]!.trim()) : null;
}

/** The files a build read, from the recorder .fls, relative to the main file's directory. Absolute TeX tree paths are dropped. */
export function flsInputs(fls: string): string[] {
  const out = new Set<string>();
  let pwd = "";
  for (const line of fls.split("\n")) {
    if (line.startsWith("PWD ")) pwd = line.slice(4).trim();
    if (!line.startsWith("INPUT ")) continue;
    let path = line.slice(6).trim();
    if (pwd && path.startsWith(`${pwd}/`)) path = path.slice(pwd.length + 1);
    if (path.startsWith("/")) continue;
    out.add(path.replace(/^\.\//, ""));
  }
  return [...out];
}

export interface ChktexWarning { file: string; line: number; column: number; number: number; message: string }

// Rules kept from chktex's defaults: the rest flag house style (dash lengths, spacing after commands) more than errors.
export const CHKTEX_RULES = new Set([2, 3, 9, 10, 11, 15, 16, 17, 18, 19, 25, 26, 27, 32, 33, 34, 35, 37, 38, 39, 40, 42, 45, 46]);

const CHKTEX_LINE = /^(.+?):(\d+):(\d+):(\d+):(.*)$/;

/**
 * Whether the project's .chktexrc takes the output away from atex. -V selects another format over atex's -f, and with an
 * OutFormat of the project its lines can look exactly like atex's with another number in the rule's place. -o sends the
 * lines to a file. Both work only in CmdLine, so the text before it does not count; neither can be undone by a flag.
 */
export function chktexRedirected(rc: string): boolean {
  const options = rc.replace(/^\s*#.*$/gm, "").split(/CmdLine/).slice(1).join(" ");
  return /(?<![\w-])-[^\s-]*[Vo]|--(?:pi|o)/.test(options);
}

/** Whether the output is in the format atex asks for. */
export function chktexReadable(text: string, exit: number | undefined): boolean {
  const first = text.split("\n").find(l => l.trim());
  // Exit 2 and 3 mean that ChkTeX printed at least one warning or error.
  if (first === undefined) return exit !== 2 && exit !== 3;
  return CHKTEX_LINE.test(first);
}

export function parseChktex(text: string, limit = 500): ChktexWarning[] {
  const out: ChktexWarning[] = [];
  for (const line of text.split("\n")) {
    const m = CHKTEX_LINE.exec(line);
    if (!m || !CHKTEX_RULES.has(Number(m[4]))) continue;
    out.push({ file: m[1]!.replace(/^\.\//, ""), line: Number(m[2]), column: Number(m[3]), number: Number(m[4]), message: m[5]!.trim() });
    if (out.length >= limit) break;
  }
  return out;
}
