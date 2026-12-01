// TeX log parser (issue #5, Diagnostics). Expects -file-line-error, nonstop mode and unwrapped lines
// (max_print_line raised by the image). Never throws: anything it cannot classify is kept under `unparsed`.

export const CODES = [
  "tex-error", "missing-file", "missing-package", "undefined-reference", "undefined-citation", "duplicate-label",
  "overfull-hbox", "overfull-vbox", "underfull-box", "font-substitution", "package-warning", "rerun-needed",
] as const;
export type Code = (typeof CODES)[number];
export type Kind = "error" | "warning" | "info";

export interface Diagnostic {
  file: string | null;
  line: number | null;
  page?: number;
  frame?: number | null;
  kind: Kind;
  code: Code;
  message: string;
  context: string[];
}

export interface LogReport {
  v: 1;
  diagnostics: Diagnostic[];
  counts: Record<Kind, number>;
  /** Message-like lines (errors, warnings, `!` lines) the parser could not classify, verbatim. */
  unparsed: { count: number; lines: string[] };
}

const MAX_UNPARSED = 200;
const MAX_CONTEXT = 8;

// "./chap.tex:12: message" from -file-line-error.
const FILE_LINE = /^(\.{0,2}\/?[^\s:()][^:()]*?\.[A-Za-z0-9]+):(\d+): (.*)$/;
// A file name right after "(" in the file stack.
const OPEN = /^\(((?:\.{1,2}\/|\/)?[^\s()"{}]*[^\s()"{}.]\.[A-Za-z][A-Za-z0-9]{0,7})/;
const PKG_WARNING = /^(?:Package|Class|Module) ([^\s]+) Warning: (.*)$/;
const PKG_ERROR = /^(?:Package|Class) ([^\s]+) Error: (.*)$/;
const LATEX_WARNING = /^LaTeX Warning: (.*)$/;
const FONT_WARNING = /^LaTeX Font Warning: (.*)$/;
const NOT_FOUND = /File [`'"]([^`'"]+)' not found/;
const INPUT_LINE = /on input line (\d+)\.?/;
const BOX = /^(Overfull|Underfull) \\([hv])box \((.*?)\) (?:in paragraph at lines (\d+)--\d+|detected at line (\d+)|has occurred while \\output is active|in alignment at lines (\d+)--\d+)/;
// Summary and housekeeping messages that repeat an earlier diagnostic or carry nothing actionable.
const SUMMARY = [
  /^LaTeX Warning: There were (undefined references|multiply-defined labels|undefined citations)\.?$/,
  /^LaTeX Warning: Unused global option/,
  /^LaTeX Warning: Empty `thebibliography' environment/,
  /^Package rerunfilecheck Info:/,
];

function clean(name: string): string {
  return name.startsWith("./") ? name.slice(2) : name;
}

function codeForMissing(name: string): Code {
  return /\.(sty|cls)$/.test(name) ? "missing-package" : "missing-file";
}

export function parseLog(log: string): LogReport {
  const lines = log.replace(/\r\n?/g, "\n").split("\n");
  const diagnostics: Diagnostic[] = [];
  const unparsed: string[] = [];
  let unparsedCount = 0;
  // null marks a "(" that did not open a file, so ")" stays balanced.
  const stack: (string | null)[] = [];
  const current = (): string | null => {
    for (let i = stack.length - 1; i >= 0; i--) if (stack[i]) return stack[i]!;
    return null;
  };
  const add = (d: Diagnostic) => { diagnostics.push(d); };
  const skipUnparsed = (line: string) => {
    unparsedCount++;
    if (unparsed.length < MAX_UNPARSED) unparsed.push(line);
  };

  // Track "(file" and ")" on a line that is not a message.
  const track = (line: string) => {
    for (let i = 0; i < line.length; i++) {
      const c = line[i];
      if (c === "(") {
        const m = OPEN.exec(line.slice(i));
        if (m) { stack.push(clean(m[1]!)); i += m[0].length - 1; }
        else stack.push(null);
      } else if (c === ")") {
        stack.pop();
      }
    }
  };

  // Continuation lines of a package message start with "(name)" padding.
  const continuation = (start: number, name: string): [string, number] => {
    let text = "";
    let i = start;
    const prefix = `(${name})`;
    while (i < lines.length && lines[i]!.startsWith(prefix)) {
      text += " " + lines[i]!.slice(prefix.length).trim();
      i++;
    }
    return [text, i];
  };

  // Error context: lines up to and including "l.N ..." and the line after it; then the help paragraph is skipped.
  const errorContext = (start: number): { context: string[]; line: number | null; next: number } => {
    const context: string[] = [];
    let line: number | null = null;
    let i = start;
    let found = false;
    for (; i < lines.length && i < start + 12; i++) {
      const l = lines[i]!;
      if (FILE_LINE.test(l) || l.startsWith("! ")) break;
      const m = /^l\.(\d+)(.*)$/.exec(l);
      if (m) {
        line = Number(m[1]);
        context.push(l);
        if (i + 1 < lines.length && lines[i + 1]!.trim() !== "") context.push(lines[i + 1]!);
        i += 2;
        found = true;
        break;
      }
      if (l.trim() !== "" && context.length < MAX_CONTEXT) context.push(l);
    }
    if (!found) return { context: context.slice(0, MAX_CONTEXT), line, next: start };
    // nonstop mode prints the help text as a paragraph after the context.
    while (i < lines.length && lines[i]!.trim() !== "" && !FILE_LINE.test(lines[i]!) && !lines[i]!.startsWith("! ")) i++;
    return { context: context.slice(0, MAX_CONTEXT), line, next: i };
  };

  const errorDiagnostic = (file: string | null, line: number | null, message: string, i: number): number => {
    const ctx = errorContext(i + 1);
    const nf = NOT_FOUND.exec(message);
    const msg = message.trim();
    let code: Code = "tex-error";
    if (nf) code = codeForMissing(nf[1]!);
    else if (/^LaTeX Error: Unknown graphics extension/.test(msg)) code = "missing-file";
    add({ file, line: line ?? ctx.line, kind: "error", code, message: msg, context: ctx.context });
    return ctx.next;
  };

  let i = 0;
  while (i < lines.length) {
    const raw = lines[i]!;
    const line = raw.trimEnd();
    try {
      const fl = FILE_LINE.exec(line);
      if (fl) {
        // The fatal stop after an error repeats it; its context is skipped with it.
        if (/^(Emergency stop|==> Fatal error occurred)/.test(fl[3]!.trim())) { i = Math.max(errorContext(i + 1).next, i + 1); continue; }
        i = Math.max(errorDiagnostic(clean(fl[1]!), Number(fl[2]), fl[3]!, i), i + 1);
        continue;
      }
      if (line.startsWith("! ")) {
        const message = line.slice(2);
        if (/^Emergency stop\.?$|^==> Fatal error occurred/.test(message)) { i++; continue; }
        i = Math.max(errorDiagnostic(current(), null, message, i), i + 1);
        continue;
      }
      const box = BOX.exec(line);
      if (box) {
        const at = box[4] ?? box[5] ?? box[6];
        const code: Code = box[1] === "Underfull" ? "underfull-box" : box[2] === "h" ? "overfull-hbox" : "overfull-vbox";
        const context: string[] = [];
        let j = i + 1;
        // The box content follows until a blank line; it can hold unbalanced parentheses, so it is not tracked.
        while (j < lines.length && lines[j]!.trim() !== "" && context.length < MAX_CONTEXT && !BOX.test(lines[j]!)) {
          if (/^\[\d/.test(lines[j]!) || /^\s*\(/.test(lines[j]!)) break;
          context.push(lines[j]!);
          j++;
        }
        add({ file: current(), line: at ? Number(at) : null, kind: code === "underfull-box" ? "info" : "warning", code, message: line, context });
        // The box line itself is tracked, so a trailing ")" on it still closes a file.
        track(line);
        i = j;
        continue;
      }
      const font = FONT_WARNING.exec(line);
      if (font) {
        const [more, next] = continuation(i + 1, "Font");
        const message = (font[1]! + more).trim();
        const at = INPUT_LINE.exec(message);
        add({ file: current(), line: at ? Number(at[1]) : null, kind: "warning", code: "font-substitution", message, context: [] });
        i = next;
        continue;
      }
      if (SUMMARY.some(r => r.test(line))) { i++; continue; }
      const lw = LATEX_WARNING.exec(line);
      if (lw) {
        let message = lw[1]!;
        let j = i + 1;
        // LaTeX warnings wrap onto lines that start without a prefix until a blank line or a period-ended line.
        while (!/\.$/.test(message) && j < lines.length && lines[j]!.trim() !== "" && j < i + 4) { message += " " + lines[j]!.trim(); j++; }
        const at = INPUT_LINE.exec(message);
        const where = { file: current(), line: at ? Number(at[1]) : null };
        let d: Diagnostic | null = null;
        if (/^Reference `[^']*' on page .* undefined/.test(message)) d = { ...where, kind: "warning", code: "undefined-reference", message, context: [] };
        else if (/^Citation `[^']*' on page .* undefined/.test(message)) d = { ...where, kind: "warning", code: "undefined-citation", message, context: [] };
        else if (/^Label `[^']*' multiply defined/.test(message)) d = { ...where, kind: "warning", code: "duplicate-label", message, context: [] };
        else if (/Rerun to get/.test(message)) d = { ...where, kind: "info", code: "rerun-needed", message, context: [] };
        else if (/^File `[^']*' not found/.test(message)) d = { ...where, kind: "warning", code: "missing-file", message, context: [] };
        if (d) add(d);
        else skipUnparsed(line);
        i = j;
        continue;
      }
      const pw = PKG_WARNING.exec(line);
      if (pw) {
        const [more, next] = continuation(i + 1, pw[1]!);
        const message = (line + more).trim();
        const at = INPUT_LINE.exec(message);
        const where = { file: current(), line: at ? Number(at[1]) : null };
        const body = pw[2]! + more;
        const cite = /Citation [`']([^']*)' on page .* undefined/.test(body);
        const ref = /Reference [`']([^']*)' on page .* undefined/.test(body);
        const code: Code = cite ? "undefined-citation" : ref ? "undefined-reference"
          : /[Rr]erun/.test(body) ? "rerun-needed" : "package-warning";
        add({ ...where, kind: code === "rerun-needed" ? "info" : "warning", code, message, context: [] });
        i = next;
        continue;
      }
      if (PKG_ERROR.test(line)) {
        // Without -file-line-error a package error starts with "!"; this branch only sees stray copies.
        skipUnparsed(line);
        i++;
        continue;
      }
      if (/\b(Warning|Error)\b/.test(line) && !/^\s*\(/.test(line)) skipUnparsed(line);
      track(line);
    } catch {
      skipUnparsed(line);
    }
    i++;
  }

  const counts: Record<Kind, number> = { error: 0, warning: 0, info: 0 };
  for (const d of diagnostics) counts[d.kind]++;
  return { v: 1, diagnostics, counts, unparsed: { count: unparsedCount, lines: unparsed } };
}
