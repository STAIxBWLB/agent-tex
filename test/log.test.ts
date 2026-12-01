import { expect, test } from "bun:test";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { projectId } from "../src/build.ts";
import { main, type Io } from "../src/cli.ts";
import { CODES, parseLog } from "../src/log/parse.ts";
import { DOC, env, project } from "./helpers.ts";

const DIR = join(import.meta.dir, "fixtures", "log");
const fixture = (name: string) => readFileSync(join(DIR, `${name}.log`), "utf8");

// AC1: one error fixture per case, with the code, file and line it must yield.
const CASES: [string, string, string, number | null][] = [
  ["undefined-control-sequence", "tex-error", "main.tex", 5],
  ["missing-brace", "tex-error", "main.tex", 9],
  ["missing-package", "missing-package", "main.tex", 3],
  ["missing-figure", "missing-file", "main.tex", 7],
  ["undefined-citation", "undefined-citation", "main.tex", 6],
  ["undefined-reference", "undefined-reference", "main.tex", 8],
  ["duplicate-label", "duplicate-label", "main.tex", null],
  ["overfull-box", "overfull-hbox", "main.tex", 10],
];

for (const [name, code, file, line] of CASES) {
  test(`AC1 ${name}`, () => {
    const report = parseLog(fixture(name));
    expect(report.diagnostics).toHaveLength(1);
    expect(report.diagnostics[0]).toMatchObject({ code, file, line });
    expect(report.unparsed.count).toBe(0);
    expect(report).toMatchSnapshot();
  });
}

test("AC2 errors and warnings in \\input and \\include files go to the included file", () => {
  const got = parseLog(fixture("input-error")).diagnostics.map(d => [d.file, d.line, d.code]);
  expect(got).toEqual([
    ["sections/one.tex", 4, "undefined-reference"],
    ["sections/one.tex", 6, "tex-error"],
    ["chapters/intro.tex", 3, "undefined-citation"],
    ["main.tex", 20, "undefined-reference"],
  ]);
});

test("mixed log: package, font, box and rerun messages; unknown warnings are counted, not dropped", () => {
  const report = parseLog(fixture("mixed"));
  expect(report.diagnostics.map(d => d.code)).toEqual([
    "font-substitution", "package-warning", "underfull-box", "overfull-vbox", "undefined-citation", "rerun-needed", "rerun-needed",
  ]);
  expect(report.diagnostics[1]!.message).toContain("removing `math shift' on input line 14.");
  expect(report.unparsed).toEqual({ count: 2, lines: ["LaTeX Warning: Some brand new warning nobody classified.", "Some Random Error text from a package."] });
  expect(report.counts).toEqual({ error: 0, warning: 4, info: 3 });
});

test("an error without -file-line-error takes its file from the stack and its line from l.N", () => {
  const report = parseLog("(./main.tex (./a.tex\n! Undefined control sequence.\nl.3 \\bad\n     \n\n))");
  expect(report.diagnostics).toMatchObject([{ file: "a.tex", line: 3, code: "tex-error" }]);
});

test("every emitted code is in the closed list", () => {
  for (const f of readdirSync(DIR)) for (const d of parseLog(readFileSync(join(DIR, f), "utf8")).diagnostics) expect(CODES).toContain(d.code);
});

// Real logs from the pinned image (2026.3) building the public image/fixtures/pdflatex-bibtex, clean and with appended
// errors in chapters/intro.tex (halt-on-error stops at the first error, hence the warnings build).
test("real logs from the pinned image", () => {
  const pick = (name: string) => parseLog(fixture(name)).diagnostics.map(d => [d.file, d.line, d.code]);
  expect(pick("real-pdflatex-bibtex")).toEqual([]);
  expect(pick("real-pdflatex-errors")).toEqual([["chapters/intro.tex", 3, "tex-error"]]);
  expect(pick("real-pdflatex-warnings")).toEqual([
    ["paper.aux", null, "duplicate-label"], ["chapters/intro.tex", 3, "undefined-reference"], ["chapters/intro.tex", 3, "undefined-citation"],
  ]);
  expect(parseLog(fixture("real-pdflatex-bibtex")).unparsed.lines).toEqual(["LaTeX Warning: No \\author given."]);
});

// AC8: mutated real and synthetic logs never crash the parser.
test("AC8 fuzz: the parser never throws on mutated or random input", () => {
  let seed = 42;
  const rand = (n: number) => { seed = (seed * 1103515245 + 12345) % 2 ** 31; return seed % n; };
  const corpus = readdirSync(DIR).map(f => readFileSync(join(DIR, f), "utf8"));
  const alphabet = "()[]{}\\:.!l0123456789 \n\t`'./abcxyzéß\u0000";
  for (let round = 0; round < 400; round++) {
    let text = corpus[rand(corpus.length)]!;
    for (let k = 0; k < 1 + rand(30); k++) {
      const at = rand(text.length + 1);
      const op = rand(4);
      if (op === 0) text = text.slice(0, at) + alphabet[rand(alphabet.length)] + text.slice(at);
      else if (op === 1) text = text.slice(0, at) + text.slice(at + 1 + rand(40));
      else if (op === 2) text = text.slice(0, at) + text.slice(rand(text.length), rand(text.length)) + text.slice(at);
      else text = text.slice(0, at) + "\n" + text.slice(at);
    }
    const report = parseLog(text);
    expect(report.v).toBe(1);
    expect(report.unparsed.count).toBeGreaterThanOrEqual(report.unparsed.lines.length);
  }
  for (const text of ["", "\n", ")))))", "((((", "! ", "x.tex:1: ", "l.9", "Overfull \\hbox (", "Package x Warning:"]) expect(() => parseLog(text)).not.toThrow();
});

function io(root: string) {
  const out: string[] = [];
  const err: string[] = [];
  const value: Io = { out: t => { out.push(t); }, err: t => { err.push(t); }, exec: async () => ({ code: 1, stdout: "", stderr: "" }), cwd: root, env: env(root) };
  return { value, out, err };
}

test("atex log prints the diagnostics and raw log of the last build, human and --json", async () => {
  const root = project({ "main.tex": DOC });
  const last = join(`${root}-state`, "atex", "projects", projectId(root), "last");
  mkdirSync(last, { recursive: true });
  writeFileSync(join(last, "log"), fixture("input-error"));

  const human = io(root);
  expect(await main(["log", "--color=never"], human.value)).toBe(0);
  const text = human.out.join("");
  expect(text).toContain("Output written on main.pdf");
  expect(text).toContain("sections/one.tex:6: tex-error: Undefined control sequence.");
  expect(text).toContain("1 errors, 3 warnings, 0 info");

  const json = io(root);
  expect(await main(["log", "--json"], json.value)).toBe(0);
  const parsed = JSON.parse(json.out.join(""));
  expect(parsed.diagnostics).toHaveLength(4);
  expect(parsed.log).toBe(join(last, "log"));
  expect(parsed.raw).toBe(fixture("input-error"));
});

test("atex log without a previous build exits 2 and points to atex build", async () => {
  const root = project({ "main.tex": DOC });
  const run = io(root);
  expect(await main(["log", "--json"], run.value)).toBe(2);
  expect(run.err.join("")).toContain("next: atex build");
  expect(await main(["log", "extra"], run.value)).toBe(2);
});
