import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_CHECK } from "../src/check/codes.ts";
import { analyze } from "../src/check/run.ts";
import { main, type Io } from "../src/cli.ts";
import type { Runner } from "../src/executor/docker.ts";
import { sha256, tar } from "../src/protocol.ts";
import { DOC, env, project } from "./helpers.ts";
import { parseAux } from "../src/floats/aux.ts";
import { floatMap } from "../src/floats/map.ts";

const AUX = String.raw`\relax
\@writefile{lof}{\contentsline {figure}{\numberline {1}{\ignorespaces Overview}}{2}{figure.1}\contentsline {figure}{\numberline {2}{\ignorespaces Old style}}{4}{}}
\@writefile{lot}{\contentsline {table}{\numberline {1}{\ignorespaces Results}}{3}{table.1}}
\newlabel{fig:overview}{{1}{2}{Overview}{figure.1}{}}
\newlabel{fig:old}{{2}{4}{Old style}{}{}}
\newlabel{tab:results}{{1}{3}{Results}{table.1}{}}
`;

test("parseAux reads figure and table list entries and labels", () => {
  const parsed = parseAux(AUX);
  expect(parsed.floats).toEqual([
    { kind: "figure", number: "1", caption: "Overview", page: 2, printed: "2", anchor: "figure.1" },
    { kind: "figure", number: "2", caption: "Old style", page: 4, printed: "4", anchor: null },
    { kind: "table", number: "1", caption: "Results", page: 3, printed: "3", anchor: "table.1" },
  ]);
  expect(parsed.labels.map(x => [x.name, x.number, x.page, x.anchor])).toEqual([
    ["fig:overview", "1", 2, "figure.1"], ["fig:old", "2", 4, null], ["tab:results", "1", 3, "table.1"],
  ]);
});

test("floatMap joins source refs and uses PDF link destinations for placement", () => {
  const source = String.raw`See \ref{fig:overview} and \cref{tab:results}.
% \ref{fig:old}
\label{fig:overview}
\label{fig:old}
\label{tab:results}`;
  const map = floatMap({ aux: AUX, bbox: null, links: JSON.stringify({ links: [{ page: 1, dest: "figure.1" }], dests: { "figure.1": 2, "figure.2": 4, "table.1": 3 } }), sources: [["paper.tex", source]] });
  expect(map.placement).toBe("links");
  expect(map.rows.map(r => [r.kind, r.number, r.label, r.page, r.pdfPage, r.firstRefPage])).toEqual([
    ["figure", "1", "fig:overview", 2, 2, 1], ["figure", "2", "fig:old", 4, 4, null], ["table", "1", "tab:results", 3, 3, null],
  ]);
  expect(map.rows[0]?.refs).toEqual([{ file: "paper.tex", line: 1 }]);
  expect(map.rows[0]?.source).toEqual({ file: "paper.tex", line: 3 });
});

test("floatMap falls back to per-page text search and reports unsupported without PDF evidence", () => {
  const bbox = `<page width="100" height="100"><word xMin="1" yMin="1" xMax="30" yMax="10">Figure</word><word xMin="31" yMin="1" xMax="36" yMax="10">1</word></page><page width="100" height="100"><word xMin="1" yMin="1" xMax="30" yMax="10">Figure</word><word xMin="31" yMin="1" xMax="36" yMax="10">1</word><word xMin="37" yMin="1" xMax="40" yMax="10">.</word><word xMin="41" yMin="1" xMax="70" yMax="10">Overview</word></page>`;
  const sources = [["paper.tex", String.raw`\ref{fig:overview}`] as [string, string]];
  expect(floatMap({ aux: AUX, bbox, links: null, sources }).rows[0]?.firstRefPage).toBe(1);
  expect(floatMap({ aux: AUX, bbox: null, links: null, sources }).placement).toBe("unsupported");
});

test("float checks report placement findings with labels and keep unreferenced findings when unsupported", () => {
  const bbox = Array.from({ length: 5 }, () => '<page width="100" height="100"></page>').join("");
  const aux = AUX + "\\newlabel{body:end}{{}{3}{End}{section.1}{}}\n";
  const src = ["\\label{fig:overview}", "\\label{fig:old}", "\\label{tab:results}", "See \\ref{fig:overview}."].join("\n");
  const cfg = { root: "/unused", main: "paper.tex", variants: [], check: { ...DEFAULT_CHECK, bodyEndLabel: "body:end" },
    floats: { expected: ["fig:missing"], maxDistance: 0, minTextChars: 400 } };
  const files = new Map([
    ["aux/paper.aux", aux], ["check/paper.bbox.html", bbox],
    ["links/paper.json", JSON.stringify({ links: [{ page: 1, dest: "figure.1" }], dests: { "figure.1": 2, "table.1": 3 } })],
  ].map(([name, value]) => [name!, new TextEncoder().encode(value!)]));
  const input = { cfg, ok: true, log: "", files, read: () => src, texFiles: () => ["paper.tex"] };
  const report = analyze(input);
  for (const [code, label] of [
    ["float-unreferenced", "fig:old"], ["float-far-from-reference", "fig:overview"], ["float-after-body", "fig:old"],
    ["float-only-page", "fig:overview"], ["expected-float-missing", "fig:missing"],
  ]) expect(report.findings.some(f => f.code === code && f.message.includes(label!))).toBe(true);
  files.delete("links/paper.json");
  files.delete("check/paper.bbox.html");
  const unsupported = analyze(input);
  expect(unsupported.incomplete).toContain("float-placement");
  expect(unsupported.findings.map(f => f.code)).toEqual(expect.arrayContaining(["float-unreferenced", "expected-float-missing"]));
  expect(unsupported.findings.map(f => f.code)).not.toContain("float-far-from-reference");
});

test("#72: one reference without a page makes the placement partly checked, and the placed figure keeps its findings", () => {
  const word = (text: string, x: number) => `<word xMin="${x}" yMin="1" xMax="${x + 4}" yMax="10">${text}</word>`;
  // Page 1 says "Figure 1 and 2": only the first number follows the word Figure. The figures are on pages 4 and 5.
  const bbox = [["Figure", "1", "and", "2"], [], [], ["Figure", "1", "."], ["Figure", "2", "."]]
    .map(words => `<page width="100" height="100">${words.map((w, i) => word(w, 1 + i * 6)).join("")}</page>`).join("");
  const aux = ["one", "two"].map((name, i) => String.raw`\@writefile{lof}{\contentsline {figure}{\numberline {${i + 1}}{\ignorespaces ${name}}}{${i + 4}}{figure.${i + 1}}\protected@file@percent }` + "\n" + String.raw`\newlabel{fig:${name}}{{${i + 1}}{${i + 4}}{${name}}{figure.${i + 1}}{}}`).join("\n");
  const labels = "\\label{fig:one}\n\\label{fig:two}\n";
  const cfg = { root: "/unused", main: "paper.tex", variants: [], check: { ...DEFAULT_CHECK }, floats: { expected: [], maxDistance: 1, minTextChars: 0 } };
  const run = (refs: string, links: object | null, partial = new Set<string>(), auxText = aux) => analyze({ cfg, partial, ok: true, log: "", read: () => labels + refs, texFiles: () => ["paper.tex"], files: new Map(
    Object.entries({ "aux/paper.aux": auxText, "check/paper.bbox.html": bbox, ...(links ? { "links/paper.json": JSON.stringify(links) } : {}) }).map(([name, value]) => [name, new TextEncoder().encode(value)])) });
  const far = (r: ReturnType<typeof run>) => r.findings.filter(f => f.code === "float-far-from-reference" && f.message.includes("fig:")).map(f => f.message.includes("fig:one"));

  // The console reads `partial` to name the PDF that was only partly checked.
  const gap = new Set<string>();
  const both = run("Figure \\ref{fig:one} and \\ref{fig:two}", null, gap);
  expect([...gap]).toEqual(["paper"]);
  expect(both.incomplete).toContain("float-placement");
  expect(far(both)).toEqual([true]);
  // A figure that nothing refers to has no distance to check.
  const none = new Set<string>();
  const unreferenced = run("Figure \\ref{fig:one}", null, none);
  expect(none.size).toBe(0);
  expect(unreferenced.incomplete).not.toContain("float-placement");
  expect(unreferenced.findings.map(f => f.code)).toContain("float-unreferenced");
  // Plain LaTeX gives the list entry no destination. Section 2 on the page of figure 2 is not that figure's label.
  const plain = aux.replace(/\}\{figure\.\d\}\\protected/g, "}{}\\protected") + "\n" + String.raw`\newlabel{sec:two}{{2}{5}{Two}{section.2}{}}`;
  const shared = new Set<string>();
  const collided = run("Figure \\ref{fig:one} and \\ref{fig:two}", null, shared, plain);
  expect([...shared]).toEqual(["paper"]);
  expect(collided.findings.map(f => f.code)).not.toContain("float-unreferenced");
  // A printed page past the end of the PDF, as in a paper that starts at page 101: the figure has no page to measure from.
  const offset = new Set<string>();
  run("Figure \\ref{fig:one}", null, offset, aux.replaceAll("{4}", "{104}"));
  expect([...offset]).toEqual(["paper"]);
  // The same with links: a reference that makes no link has no page.
  const dests = { "figure.1": 4, "figure.2": 5 };
  const link = (n: number) => ({ page: 1, dest: `figure.${n}` });
  expect(run("\\ref{fig:one} \\ref*{fig:two}", { links: [link(1)], dests }).incomplete).toContain("float-placement");
  expect(run("\\ref{fig:one} \\ref{fig:two}", { links: [link(1), link(2)], dests }).incomplete).not.toContain("float-placement");
});

test("expected float absence blocks atex check and leaves the project tree and existing PDF bytes intact", async () => {
  const pdf = "%PDF-1.5 float fixture\n";
  const paper = DOC.replace("Hi", "Hi \\label{fig:overview}");
  const config = '[floats]\nexpected = ["fig:missing"]\n';
  const root = project({ "paper.tex": paper, "paper.pdf": pdf, "atex.toml": config });
  const encode = new TextEncoder();
  const run: Runner = async (_argv, consume) => {
    await consume(async () => {});
    const raw = {
      "aux/paper.aux": AUX,
      "check/paper.pdfinfo.txt": "Pages: 5\n",
      "check/paper.pdffonts.txt": "--- --- --- --- --- --- --- ---\n",
      "check/paper.bbox.html": '<page width="100" height="100"></page>',
      "check/paper.chktex.txt": "",
    };
    const result = { v: 1, status: "ok", steps: [{ name: "latexmk", exitCode: 0, seconds: 1, upToDate: false }],
      outputs: [{ variant: "default", path: "out/paper.pdf", sha256: await sha256(encode.encode(pdf)), pages: 5 }],
      tools: Object.keys(raw).filter(name => name.startsWith("check/")).map(path => ({ path, exitCode: 0 })), omitted: [] };
    return { code: 0, stdout: tar(Object.entries({ ...raw, "out/paper.pdf": pdf, "result.json": JSON.stringify(result) })
      .map(([name, value]) => [name, encode.encode(value)])) };
  };
  let out = "";
  const io: Io = { cwd: root, env: env(root), cli: "docker", run, out: value => { out += value; }, err: () => {},
    exec: async () => ({ code: 0, stdout: "", stderr: "" }) };
  expect(await main(["check", "--json"], io)).toBe(1);
  expect(JSON.parse(out).findings).toContainEqual(expect.objectContaining({ code: "expected-float-missing", severity: "blocking" }));
  expect(readdirSync(root).sort()).toEqual(["atex.toml", "paper.pdf", "paper.tex"]);
  for (const [file, original] of Object.entries({ "atex.toml": config, "paper.pdf": pdf, "paper.tex": paper })) {
    expect(readFileSync(join(root, file), "utf8")).toBe(original);
  }
});

test("legacy aux handles the two-field label, the three-field list entry and nested caption groups", () => {
  const aux = String.raw`\@writefile{lof}{\contentsline {figure}{\numberline {3}{Nested {caption}}}{5}}
\newlabel{fig:wide}{{3}{5}}
\newlabel{fig:wide@cref}{{[figure][3][]3}{[1][5][]5}}`;
  const map = floatMap({ aux, bbox: null, links: null, sources: [] });
  expect(map.rows).toMatchObject([{ kind: "figure", label: "fig:wide", caption: "Nested caption", page: 5, pdfPage: 5 }]);
  expect(parseAux(aux).labels).toHaveLength(1);
});


test("a printed-page match works when the list entry has no anchor but the label has one", () => {
  const aux = String.raw`\@writefile{lof}{\contentsline {figure}{\numberline {1}{Caption}}{5}{}}
\newlabel{fig:paper}{{1}{5}{Caption}{figure.1}{}}`;
  expect(floatMap({ aux, bbox: null, links: null, sources: [] }).rows[0]?.label).toBe("fig:paper");
});

test("float commands reject Beamer before running a container or writing a PDF", async () => {
  const root = project({ "slides.tex": DOC.replace("{article}", "{beamer}") });
  let attempted = false;
  const io: Io = { cwd: root, env: env(root), cli: "docker", out: () => {}, err: () => {},
    exec: async () => ({ code: 0, stdout: "", stderr: "" }), run: async () => { attempted = true; throw new Error("unexpected container"); } };
  for (const args of [["floats"], ["render", "--labels", "fig:paper"], ["render", "--sheet", "--floats"]]) {
    expect(await main(args, io)).toBe(2);
  }
  expect(attempted).toBe(false);
  expect(readdirSync(root)).toEqual(["slides.tex"]);
});

/** Pages of text lines as pdftotext -bbox gives them; "|" leaves a wide gap, as between the number and the caption of a list entry. */
const pagesHtml = (pages: string[][]) => pages.map(lines => `<page width="600" height="800">${lines.map((line, y) => {
  let x = 10;
  return line.split(" ").map(word => {
    if (word === "|") { x += 20; return ""; }
    const html = `<word xMin="${x}" yMin="${20 * y + 1}" xMax="${x + 5 * word.length}" yMax="${20 * y + 11}">${word}</word>`;
    x += 5 * word.length + 3;
    return html;
  }).join("");
}).join("")}</page>`).join("");
type Entry = { kind: "figure" | "table"; number: string; page: string; label?: string; anchor?: string; target?: string; caption?: string };
/** A list entry and a label per float: `anchor` is the target of the entry (hyperref), `target` that of the label. */
const auxOf = (entries: Entry[], more = "") => entries.map(e => String.raw`\@writefile{${e.kind === "figure" ? "lof" : "lot"}}{\contentsline {${e.kind}}{\numberline {${e.number}}{\ignorespaces ${e.caption ?? "Caption"}}}{${e.page}}{${e.anchor ?? ""}}\protected@file@percent }`
  + (e.label ? "\n" + String.raw`\newlabel{${e.label}}{{${e.number}}{${e.page}}{}{${e.target ?? ""}}{}}` : "")).join("\n") + `\n${more}`;

test("#77 AC1-AC4: plain LaTeX labels are found by their own counter, and an ambiguous one is never guessed", () => {
  const both = (target: boolean, page = "1"): Entry[] => [
    { kind: "figure", number: "2", page, label: "fig:two", ...(target ? { target: "figure.2" } : {}) },
    { kind: "table", number: "2", page, label: "tab:two", ...(target ? { target: "table.2" } : {}) },
  ];
  const labels = (aux: string) => floatMap({ aux, bbox: null, links: null, sources: [] }).rows.map(r => r.label);
  const cases: [string, string, (string | null)[]][] = [
    ["Figure 2 and Table 2 on one page", auxOf(both(true)), ["fig:two", "tab:two"]],
    ["the same on a page with a Roman number", auxOf(both(true, "iv")), ["fig:two", "tab:two"]],
    ["section 2 on the page too", auxOf(both(true), String.raw`\newlabel{sec:two}{{2}{1}{}{section.2}{}}`), ["fig:two", "tab:two"]],
    ["a label on a later page than its figure", auxOf([{ kind: "figure", number: "2", page: "1" }], String.raw`\newlabel{fig:two}{{2}{2}{}{figure.2}{}}`), ["fig:two"]],
    ["numbers by chapter", auxOf([{ kind: "figure", number: "1.1", page: "1", label: "fig:a", target: "figure.1.1" }, { kind: "table", number: "1.1", page: "1", label: "tab:a", target: "table.1.1" }]), ["fig:a", "tab:a"]],
    ["no targets, two floats with the number and page", auxOf(both(false)), [null, null]],
    ["no target and a Roman page", auxOf([both(false, "iv")[0]!]), [null]],
    ["no target, alone with its number and page", auxOf([both(false)[0]!]), ["fig:two"]],
    ["only a section has the number", auxOf([{ kind: "figure", number: "2", page: "1" }], String.raw`\newlabel{sec:two}{{2}{1}{}{section.2}{}}`), [null]],
    ["two labels for one figure", auxOf([both(true)[0]!], String.raw`\newlabel{fig:other}{{2}{1}{}{figure.2}{}}`), [null]],
    // The counter starts again: the page tells the two apart, and without different pages nothing does.
    ["two figures 1", auxOf([{ kind: "figure", number: "1", page: "1", label: "fig:a", target: "figure.1" }, { kind: "figure", number: "1", page: "3", label: "fig:b", target: "figure.1" }]), ["fig:a", "fig:b"]],
    ["two figures 1 on one page", auxOf([{ kind: "figure", number: "1", page: "1", label: "fig:a", target: "figure.1" }, { kind: "figure", number: "1", page: "1", label: "fig:b", target: "figure.1" }]), [null, null]],
    // The target has the counters' values, not the printed number.
    ["an appendix figure with the label, and not the one with its target", auxOf([{ kind: "figure", number: "1.1", page: "1" }, { kind: "figure", number: "A.1", page: "3", label: "fig:cal", target: "figure.1.1" }]), [null, "fig:cal"]],
    ["a figure before the first chapter, on a page with a Roman number", auxOf([{ kind: "figure", number: "1", page: "iv", label: "fig:a", target: "figure.0.1" }, { kind: "figure", number: "1.1", page: "1", label: "fig:b", target: "figure.1.1" }]), ["fig:a", "fig:b"]],
    ["two figures 1, one label", auxOf([{ kind: "figure", number: "1", page: "1" }, { kind: "figure", number: "1", page: "3", label: "fig:b", target: "figure.1" }]), [null, "fig:b"]],
  ];
  for (const [name, aux, expected] of cases) expect([name, labels(aux)]).toEqual([name, expected]);

  // Through the check: the references are found, and a float whose PDF page is not known is listed as a gap.
  const check = (aux: string, pages: string[][], source: string) => {
    const files = new Map(Object.entries({ "aux/paper.aux": aux, "check/paper.bbox.html": pagesHtml(pages) }).map(([name, value]) => [name, new TextEncoder().encode(value)]));
    const cfg = { root: "/unused", main: "paper.tex", variants: [], check: { ...DEFAULT_CHECK }, floats: { expected: ["fig:two"], maxDistance: 0, minTextChars: 0 } };
    const report = analyze({ cfg, ok: true, log: "", files, read: () => source, texFiles: () => ["paper.tex"] });
    return [report.incomplete.includes("float-placement"), report.findings.map(f => f.code).filter(c => /float/.test(c))];
  };
  const source = "\\label{fig:two}\\label{tab:two} Figure \\ref{fig:two}, Table \\ref{tab:two}";
  const body = ["Figure 2 and Table 2 show it", "Figure 2: Caption", "Table 2: Caption"];
  expect(check(auxOf(both(true)), [body], source)).toEqual([false, []]);
  expect(check(auxOf(both(true)), [["Table 2 and Figures 1 and 2 show it", "Figure 2: Caption", "Table 2: Caption"]], source)).toEqual([true, []]);
  expect(check(auxOf(both(true, "iv")), [body], source)).toEqual([true, []]);
  for (const page of ["0", "-1", "9"]) expect([page, check(auxOf(both(true, page)), [body], source)]).toEqual([page, [true, []]]);
});

test("#77 AC5: the links of a list of figures or tables are not references", () => {
  const entries: Entry[] = [
    { kind: "figure", number: "1", page: "3", label: "fig:a", anchor: "figure.1", target: "figure.1", caption: "A caption that is long enough to wrap over two lines" },
    { kind: "figure", number: "2", page: "3", label: "fig:b", anchor: "figure.2", target: "figure.2", caption: String.raw`Second with \textbf  {bold} text` },
    { kind: "table", number: "1", page: "3", label: "tab:a", anchor: "table.1", target: "table.1", caption: String.raw`$\alpha $ decay` },
  ];
  const list = ["List of Figures", "1 | A caption that is long enough to wrap", "over two lines . . . | 3", "2 | Second with bold text . . . | 3", "List of Tables", "1 | α decay . . . | 3"];
  const floats = ["Figure 1: A caption that is long enough to wrap over two lines", "Figure 2: Second with bold text", "Table 1: α decay"];
  const at = (page: number, ...dests: string[]) => dests.map(dest => ({ page, dest }));
  // The long entry has one link per line.
  const listLinks = at(1, "figure.1", "figure.1", "figure.2", "table.1");
  const first = (pages: string[][], links: { page: number; dest: string }[], home = 3, rows = entries, source = "\\listoffigures\\listoftables") => {
    const dests = { "figure.1": home, "figure.2": home, "table.1": home };
    return floatMap({ aux: auxOf(rows), bbox: pagesHtml(pages), links: JSON.stringify({ links, dests }), sources: [["paper.tex", source]] }).rows.map(r => r.firstRefPage);
  };
  const cases: [string, (number | null)[], string[][], { page: number; dest: string }[], number?, Entry[]?, string?][] = [
    ["only the list", [null, null, null], [list, ["Text"], floats], listLinks],
    ["a reference after the list on its page may be a link or not", [null, null, null], [[...list, "Intro text, Figure 2. See also 1."], ["Text"], floats], [...listLinks, ...at(1, "figure.2")]],
    ["references on a later page", [2, null, 2], [list, ["As 1 and Table 1 show"], floats], [...listLinks, ...at(2, "figure.1", "table.1")]],
    ["the list at the end", [1, null, null], [["Look at 1"], ["Text"], floats, list], [...at(1, "figure.1"), ...at(4, "figure.1", "figure.1", "figure.2", "table.1")]],
    ["no list", [1, null, 1], [["Look at 1 and 1"], ["Text"], floats], at(1, "figure.1", "table.1")],
    ["a list that prints the name", [null, null, null], [["Figure 1 | A caption that is long enough to wrap | 3", "Figure 2 | Second with bold text | 3", "Table 1 | α decay | 3"], ["Text"], floats], listLinks],
    ["the list, the text and the floats on one page", [null, null, null], [[...list, "See Figure 2. It is clear.", ...floats]], [...listLinks, ...at(1, "figure.2")], 1],
    ["a name without a link after the list, and a link later", [null, null, null], [[...list, "See Figure 1."], ["As 1 shows"], floats], [...listLinks, ...at(2, "figure.1")]],
    ["a link before the list", [1, null, null], [["Look at 1"], [...list, "See Figure 1."], ["Text"], floats], [...at(1, "figure.1"), ...at(2, "figure.1", "figure.1", "figure.2", "table.1")], 4],
    ["a short title in the list, the long caption on its page", [null], [["1 | Overview . . . | 1", "Figure 1: Full system architecture"]], at(1, "figure.1"), 1, [{ ...entries[0]!, page: "1", caption: "Overview" }]],
    ["a list title of symbols", [null], [["List of Figures", "1 | α . . . | 3"], ["As 1"], floats], at(1, "figure.1"), 3, [{ ...entries[0]!, caption: "$\\alpha $" }]],
    ["an entry that the page does not show as expected", [null, null, null], [["1 | Another text | 3", ...list.slice(3)], ["As 1"], floats], listLinks],
    ["no list, a line that starts like an entry", [1, null, null], [["Figure 1. The pipeline ran twice, in", "3"], ["Text"], ["Figure 1: The pipeline"]], at(1, "figure.1"), 3, [{ ...entries[0]!, caption: "The pipeline" }, entries[1]!, entries[2]!], "% \\listoffigures"],
    ["a list, and a line with one word of the caption", [2, null, null], [["1 | The pipeline | 3"], ["Figure 1. The experiment ran", "3"], ["Figure 1: The pipeline"]], at(2, "figure.1"), 3, [{ ...entries[0]!, caption: "The pipeline" }, entries[1]!, entries[2]!]],
    ["a caption word right after the number", [null, null, null], [["List of Figures", "1 | Overview . . . | 3", "Figure 1 shows the overview"], ["Text"], ["Figure 1: Overview"]], at(1, "figure.1", "figure.1"), 3,
      [{ ...entries[0]!, caption: "Overview" }, entries[1]!, entries[2]!]],
  ];
  for (const [name, expected, pages, links, home, rows, source] of cases) expect([name, first(pages, links, home, rows, source)]).toEqual([name, expected]);
});
