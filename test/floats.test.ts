import { expect, test } from "bun:test";
import { lstatSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_CHECK } from "../src/check/codes.ts";
import { DEFAULT_FLOATS, floatFindings } from "../src/check/floats.ts";
import { analyze, sentReader } from "../src/check/run.ts";
import { main, type Io } from "../src/cli.ts";
import type { Runner } from "../src/executor/docker.ts";
import { sha256, tar } from "../src/protocol.ts";
import { DOC, env, project } from "./helpers.ts";
import { parseAux } from "../src/floats/aux.ts";
import { floatMap } from "../src/floats/map.ts";
import { scanSourceRefs } from "../src/floats/refs.ts";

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
  const input = { cfg, ok: true, log: "", files, read: () => src, texFiles: ["paper.tex"] };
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
  const run = (refs: string, links: object | null, partial = new Set<string>(), auxText = aux) => analyze({ cfg, partial, ok: true, log: "", read: () => labels + refs, texFiles: ["paper.tex"], files: new Map(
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

test("#77: a link in a list of figures is no reference, and one of unknown origin hides no gap", () => {
  const src = String.raw`\label{fig:overview}\ref{fig:overview}`;
  const cfg = { root: "/unused", main: "paper.tex", variants: [], check: { ...DEFAULT_CHECK }, floats: { expected: [], maxDistance: 1, minTextChars: 0 } };
  const at = (page: number, list?: true | null) => ({ page, dest: "figure.1", ...(list === undefined ? {} : { list }) });
  // The figure is on page 9. Its first reference page, whether the gap is listed, and whether the distance is a finding.
  const rows: [string, ReturnType<typeof at>[], number | null, boolean, boolean][] = [
    ["only the list, as with \\ref*", [at(1, true), at(1, true)], null, true, false],
    ["the list and a near reference", [at(1, true), at(8)], 8, false, false],
    ["the list and a far reference on the same page", [at(1, true), at(1)], 1, false, true],
    ["an unknown link before the reference", [at(1, null), at(8)], null, true, false],
    ["an unknown link on the page of the reference", [at(8, null), at(8)], 8, false, false],
    ["an unknown link after the reference", [at(2), at(8, null)], 2, false, true],
    ["only an unknown link", [at(8, null)], null, true, false],
    ["an image without the mark", [at(1), at(8)], 1, false, true],
  ];
  for (const [name, links, first, gap, far] of rows) {
    const evidence = { "aux/paper.aux": String.raw`\@writefile{lof}{\contentsline {figure}{\numberline {1}{A}}{9}{figure.1}}` + "\n" + String.raw`\newlabel{fig:overview}{{1}{9}{A}{figure.1}{}}`,
      "check/paper.bbox.html": '<page width="100" height="100"></page>'.repeat(9), "links/paper.json": JSON.stringify({ links, dests: { "figure.1": 9 } }) };
    const map = floatMap({ aux: evidence["aux/paper.aux"], bbox: evidence["check/paper.bbox.html"], links: evidence["links/paper.json"], sources: [["paper.tex", src]] });
    expect([name, map.placement, map.rows[0]!.firstRefPage]).toEqual([name, "links", first]);
    const report = analyze({ cfg, ok: true, log: "", read: () => src, texFiles: ["paper.tex"], files: new Map(Object.entries(evidence).map(([k, v]) => [k, new TextEncoder().encode(v)])) });
    expect([name, report.incomplete.includes("float-placement"), report.findings.some(f => f.code === "float-far-from-reference")]).toEqual([name, gap, far]);
    // Without a reference that the source scan finds, such as with \\hyperref[...]{...}, a known link behind an unknown one is a gap too.
    const unseen = analyze({ cfg, ok: true, log: "", read: () => "", texFiles: ["paper.tex"], files: new Map(Object.entries(evidence).map(([k, v]) => [k, new TextEncoder().encode(v)])) });
    expect([name, unseen.incomplete.includes("float-placement")]).toEqual([name, name.startsWith("an unknown link before")]);
  }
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

test("#84: the float checks use the sources that the build sent, whatever changes during it", async () => {
  const pdf = "%PDF-1.5 float fixture\n", encode = new TextEncoder();
  // A figure on page 2 with its label in the main file and a reference in body.tex, which only the named change touches.
  const doc = "\\documentclass{article}\n\\begin{document}\n\\label{fig:overview}\\input{body}\n\\end{document}\n";
  const body = "See \\ref{fig:overview}.\n";
  const raw = {
    "aux/paper.aux": AUX, "log/paper.log": "", "deps/paper.fls": "INPUT paper.tex\nINPUT body.tex\n", "check/paper.pdfinfo.txt": "Pages: 5\n", "check/paper.chktex.txt": "",
    "check/paper.pdffonts.txt": "--- --- --- --- --- --- --- ---\n", "check/paper.bbox.html": '<page width="100" height="100"></page>'.repeat(5),
    "links/paper.json": JSON.stringify({ links: [{ page: 1, dest: "figure.1" }], dests: { "figure.1": 2, "figure.2": 4, "table.1": 3 } }),
  };
  const run = async (args: string[], change: (root: string) => void, before: (root: string) => void = () => {}, files: Record<string, string> = {}, locked = "lockedFiles = []\n", maxBytes = 2000) => {
    const root = project({ "paper.tex": doc, "body.tex": body, ...files, "atex.toml": `[snapshot]\nmaxBytes = ${maxBytes}\n[check]\nblocking = []\n[venue]\n${locked}` });
    before(root);
    const runner: Runner = async (_argv, consume) => {
      await consume(async () => {});
      change(root);
      const result = { v: 1, status: "ok", steps: [{ name: "latexmk", exitCode: 0, seconds: 1, upToDate: false }],
        outputs: [{ variant: "default", path: "out/paper.pdf", sha256: await sha256(encode.encode(pdf)), pages: 5 }],
        tools: Object.keys(raw).filter(name => /^(check|links)\//.test(name)).map(path => ({ path, exitCode: 0 })), omitted: [] };
      return { code: 0, stdout: tar(Object.entries({ ...raw, "out/paper.pdf": pdf, "result.json": JSON.stringify(result) }).map(([name, value]) => [name, encode.encode(value)])) };
    };
    let out = "", err = "";
    const io: Io = { cwd: root, env: env(root), cli: "docker", run: runner, out: t => { out += t; }, err: t => { err += t; }, exec: async () => ({ code: 0, stdout: "", stderr: "" }) };
    return { code: await main([...args, "--json"], io), out: out ? JSON.parse(out) : null, err };
  };
  const refs = (r: Awaited<ReturnType<typeof run>>) => r.out.rows[0].refs;
  const unreferenced = (r: Awaited<ReturnType<typeof run>>) => (r.out?.findings ?? []).filter((f: { code: string }) => f.code === "float-unreferenced").map((f: { message: string }) => f.message.split(" ")[0]);
  const put = (name: string, text: string) => (root: string) => writeFileSync(join(root, name), text);

  // Over maxBytes after the build: the data file is not a source of the float checks.
  const grown = put("data.csv", "x".repeat(3000));
  const report = await run(["check"], grown);
  expect([report.err, report.code, unreferenced(report)]).toEqual(["", 0, ["fig:old", "tab:results"]]);
  const table = await run(["floats"], grown);
  expect([table.code, refs(table), table.err]).toEqual([0, [{ file: "body.tex", line: 1 }], ""]);
  // render goes on to its own build, which refuses the larger project: the selection itself does not stop, and can say that it found no page.
  const render = await run(["render", "--labels", "fig:overview"], grown);
  expect([render.code, render.out, render.err.includes("snapshot is over 2000 bytes")]).toEqual([2, null, true]);
  const unknown = await run(["render", "--labels", "fig:none"], grown);
  expect([unknown.code, unknown.err.includes("no known PDF page")]).toEqual([1, true]);

  // A new file that refers to the other floats.
  const added = put("new.tex", "\\ref{fig:old} \\ref{tab:results} \\vspace{-2em}\n");
  const clean = await run(["check"], added);
  expect(unreferenced(clean)).toEqual(["fig:old", "tab:results"]);
  expect(clean.out.findings.map((f: { code: string }) => f.code)).not.toContain("layout-override");
  expect((await run(["floats"], added)).out.rows.map((r: { refs: unknown[] }) => r.refs.length)).toEqual([1, 0, 0]);

  // #90: a locked file that the build sent is compared as it was sent, and a later change does not list it as skipped.
  const lock = async (text: string) => `lockedFiles = ["body.tex"]\nlockedSha256 = { "body.tex" = "${await sha256(encode.encode(text))}" }\n`;
  const lockedCodes = async (text: string) => (await run(["check"], put("body.tex", "later\n"), undefined, {}, await lock(text))).out.findings.map((f: { code: string }) => f.code).filter((c: string) => c === "locked-file-modified");
  expect([await lockedCodes(body), await lockedCodes("later\n")]).toEqual([[], ["locked-file-modified"]]);
  // #94: the same over the read limit, where only a source is listed as skipped.
  const large = "%".repeat((8 << 20) + 1), copy = "template\n";
  for (const [name, gaps] of [["style.sty", []], ["part.tex", ["part.tex"]]] as const) for (const [sent, recorded, codes] of [[large, copy, ["locked-file-modified"]], [copy, copy, []], [large, large, []]] as const) {
    const toml = `lockedFiles = ["${name}"]\nlockedSha256 = { "${name}" = "${await sha256(encode.encode(recorded))}" }\n`;
    const r = await run(["check"], put(name, copy), undefined, { [name]: sent }, toml, 20 << 20);
    expect([name, sent.length, r.out.findings.map((f: { code: string }) => f.code).filter((c: string) => c === "locked-file-modified"), r.out.incomplete.filter((x: string) => x === name)]).toEqual([name, sent.length, codes, sent === large ? [...gaps] : []]);
  }

  // A source that changes: neither its old nor its new text is there to read.
  const changed = await run(["floats"], put("body.tex", "\\ref{fig:old}\n"));
  expect([changed.code, changed.out.rows.map((r: { refs: unknown[] }) => r.refs.length)]).toEqual([0, [0, 0, 0]]);
  expect(changed.err).toContain("atex floats: the source checks skipped body.tex");
  // The sent content decides, not the file: one saved again unchanged, and a link replaced while its old target stays.
  const saved = await run(["floats"], root => { writeFileSync(join(root, "body.new"), body); renameSync(join(root, "body.new"), join(root, "body.tex")); });
  expect([refs(saved), saved.err]).toEqual([[{ file: "body.tex", line: 1 }], ""]);
  const relinked = await run(["floats"], root => { rmSync(join(root, "body.tex")); put("body.tex", "no reference\n")(root); },
    root => { renameSync(join(root, "body.tex"), join(root, "body.inc")); symlinkSync("body.inc", join(root, "body.tex")); });
  expect([refs(relinked), relinked.err]).toEqual([[{ file: "body.tex", line: 1 }], ""]);
  // The same for a link to a folder that now points to another one.
  const old = { "archive/old/part.tex": "See \\ref{fig:old}.\n", "archive/new/part.tex": "no reference\n" };
  const turned = await run(["floats"], root => { rmSync(join(root, "parts")); symlinkSync("archive/new", join(root, "parts")); },
    root => symlinkSync("archive/old", join(root, "parts")), old);
  expect([turned.out.rows[1].refs.map((r: { file: string }) => r.file), turned.err]).toEqual([["archive/old/part.tex", "parts/part.tex"], ""]);
  // The same bytes, but by way of a folder that now leads out of the project.
  const shared = project({ "part.tex": "See \\ref{fig:old}.\n" });
  const moved = (root: string) => { rmSync(join(root, "parts"), { recursive: true }); symlinkSync(shared, join(root, "parts")); };
  const part = { "parts/part.tex": "See \\ref{fig:old}.\n" };
  expect((await run(["floats"], () => {}, undefined, part)).out.rows[1].refs).toEqual([{ file: "parts/part.tex", line: 1 }]);
  const outside = await run(["floats"], moved, undefined, part);
  expect([outside.out.rows[1].refs, outside.err.includes("skipped parts/part.tex")]).toEqual([[], true]);
  // The reference may be in the skipped file, so its absence is no finding.
  const unsure = await run(["check"], put("body.tex", "Now \\ref{fig:overview}.\n"));
  expect([unsure.code, unreferenced(unsure), unsure.out.incomplete]).toEqual([0, [], ["body.tex"]]);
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

/** Pages of text lines as pdftotext -bbox gives them. */
const pagesHtml = (pages: string[][]) => pages.map(lines => `<page width="600" height="800">${lines.map((line, y) => line.split(" ").map((word, x) =>
  `<word xMin="${50 * x}" yMin="${20 * y + 1}" xMax="${50 * x + 45}" yMax="${20 * y + 11}">${word}</word>`).join("")).join("")}</page>`).join("");
type Entry = { kind: "figure" | "table"; number: string; page: string; label?: string; target?: string };
/** A list entry without a target, as without hyperref, and a label per float with its target. */
const auxOf = (entries: Entry[], more = "") => entries.map(e => String.raw`\@writefile{${e.kind === "figure" ? "lof" : "lot"}}{\contentsline {${e.kind}}{\numberline {${e.number}}{\ignorespaces Caption}}{${e.page}}{}\protected@file@percent }`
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
    ["a footnote on a later page, with the target of the figure", auxOf([{ kind: "figure", number: "2", page: "1" }], String.raw`\newlabel{note:two}{{2}{2}{}{figure.2}{}}`), [null]],
    ["numbers by chapter", auxOf([{ kind: "figure", number: "1.1", page: "1", label: "fig:a", target: "figure.1.1" }, { kind: "table", number: "1.1", page: "1", label: "tab:a", target: "table.1.1" }]), ["fig:a", "tab:a"]],
    ["no targets, two floats with the number and page", auxOf(both(false)), [null, null]],
    ["no target, and only one of two floats has a label", auxOf([both(false)[0]!, { kind: "table", number: "2", page: "1" }]), [null, null]],
    ["no target and a Roman page", auxOf([both(false, "iv")[0]!]), ["fig:two"]],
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
    const report = analyze({ cfg, ok: true, log: "", files, read: () => source, texFiles: ["paper.tex"] });
    return [report.incomplete.includes("float-placement"), report.findings.map(f => f.code).filter(c => /float/.test(c))];
  };
  const source = "\\label{fig:two}\\label{tab:two} Figure \\ref{fig:two}, Table \\ref{tab:two}";
  const body = ["Figure 2 and Table 2 show it", "Figure 2: Caption", "Table 2: Caption"];
  expect(check(auxOf(both(true)), [body], source)).toEqual([false, []]);
  expect(check(auxOf(both(true)), [["Table 2 and Figures 1 and 2 show it", "Figure 2: Caption", "Table 2: Caption"]], source)).toEqual([true, []]);
  expect(check(auxOf(both(true, "iv")), [body], source)).toEqual([true, []]);
  for (const page of ["0", "-1", "9"]) expect([page, check(auxOf(both(true, page)), [body], source)]).toEqual([page, [true, []]]);
});

test("#77: a comment after an escaped percent is still a comment", () => {
  const refs = (source: string) => (scanSourceRefs([["paper.tex", source]]).refs.get("x") ?? []).map(r => r.line);
  const cases: [string, number[]][] = [
    [String.raw`5\% of it. % See \ref{x}.`, []], [String.raw`5\% of it, see \ref{x}.`, [1]], [String.raw`a\\% \ref{x}`, []], [String.raw`a\\\% \ref{x}`, [1]],
    [String.raw`5\% is \verb|95% CI| in \ref{x}`, [1]], [String.raw`\verb*+%+ \ref{x} % \ref{x}`, [1]], [String.raw`\verbatiminput{a} % \ref{x}`, []],
    [String.raw`5\% is \verb |95% CI| in \ref{x}`, [1]], [String.raw`\verb* |%| \ref{x}`, [1]], [String.raw`\verb@%@ \ref{x}`, [1]],
    [String.raw`5\% is \verb**95% CI* in \ref{x}`, [1]], [String.raw`\verb**\ref{x}*`, []], [String.raw`\verb *%* \ref{x}`, [1]], [String.raw`\verb *|* \ref{x} | % \ref{x}`, [1]],
    [String.raw`\texttt{\string\verb}, see \ref{x}`, [1]], [String.raw`\texttt{\string\verb}. % See \emph{a} in \ref{x}`, []], [String.raw`\string\ref{x}`, []], [String.raw`\string\\% \ref{x}`, []],
    [String.raw`\verb|% See \ref{x}.|`, []], [String.raw`\verb|\ref{x}| and \ref{x}`, [1]], [String.raw`a\\verb|% \ref{x}|`, []],
    [String.raw`5\% and 6\% % \ref{x}` + "\n\\ref{x}", [2]],
  ];
  for (const [source, lines] of cases) expect([source, refs(source)]).toEqual([source, lines]);
});

test("#77: without any reference page, the checks of the float's own page still run", () => {
  const aux = String.raw`\@writefile{lof}{\contentsline {figure}{\numberline {1}{\ignorespaces Result}}{2}{}}
\@writefile{lot}{\contentsline {table}{\numberline {1}{\ignorespaces Data}}{2}{}}
\newlabel{result}{{1}{2}{}{figure.1}{}}
\newlabel{data}{{1}{2}{}{table.1}{}}
\newlabel{body:end}{{}{1}{}{}{}}
`;
  const bbox = '<page width="100" height="100"></page>'.repeat(2);
  const sources = [["paper.tex", String.raw`Siehe Abb.~\ref{result} und Tab.~\ref{data}.`]] as [string, string][];
  const codes = (end?: string) => {
    const map = floatMap({ aux, bbox, links: null, sources });
    expect([map.placement, map.rows.map(r => r.label)]).toEqual(["unsupported", ["result", "data"]]);
    return floatFindings(map, DEFAULT_FLOATS, aux, bbox, end).map(f => f.code);
  };
  expect(codes("body:end")).toEqual(["float-after-body", "float-after-body"]);
  expect(codes()).toEqual(["float-only-page"]);
});

test("#90: with destlabel the destinations have the names of the labels", () => {
  const aux = AUX.replace(/figure\.1\}\{\}\}/, "$&\n\\hyper@newdestlabel{figure.1}{fig:overview}") + "\\providecommand\\hyper@newdestlabel[2]{}\n";
  const words = (text: string) => `<page width="100" height="100">${text.split(" ").map((w, i) => `<word xMin="${i * 9}" yMin="1" xMax="${i * 9 + 8}" yMax="10">${w}</word>`).join("")}</page>`;
  const bbox = words("Figure 1 Overview") + words("x") + words("x") + words("x");
  const rows = (links: unknown, dests: Record<string, number>) => {
    const map = floatMap({ aux, bbox, links: JSON.stringify({ links, dests }), sources: [["paper.tex", "\\ref*{fig:overview}"]] });
    return [map.placement, map.rows[0]!.label, map.rows[0]!.pdfPage, map.rows[0]!.firstRefPage];
  };
  expect(rows([{ page: 1, dest: "fig:overview", list: true }], { "fig:overview": 4 })).toEqual(["links", "fig:overview", 4, null]);
  expect(rows([{ page: 1, dest: "fig:overview", list: true }, { page: 3, dest: "fig:overview" }], { "fig:overview": 4 })).toEqual(["links", "fig:overview", 4, 3]);
  // A list entry without a target gets its anchor from the label.
  const bare = { aux: aux.replace("}{2}{figure.1}\\contentsline", "}{2}{}\\contentsline"), bbox, sources: [["paper.tex", "\\ref{fig:overview}"]] as [string, string][] };
  expect(bare.aux).not.toBe(aux);
  for (const [found, page] of [[[{ page: 3, dest: "fig:overview" }], 3], [[], null]] as const) {
    expect(floatMap({ ...bare, links: JSON.stringify({ links: found, dests: { "fig:overview": 4 } }) })).toMatchObject({ placement: "links", rows: [{ pdfPage: 4, firstRefPage: page }, {}, {}] });
  }
  // A space or a parenthesis at the end is a part of the name.
  const spaced = floatMap({ aux: aux.replace("{figure.1}{fig:overview}", "{figure.1}{plot }"), bbox, links: JSON.stringify({ links: [{ page: 1, dest: "plot" }, { page: 3, dest: "plot " }], dests: { plot: 2, "plot ": 4 } }), sources: [] });
  expect([spaced.rows[0]!.label, spaced.rows[0]!.pdfPage, spaced.rows[0]!.firstRefPage]).toEqual(["fig:overview", 4, 3]);
  const odd = floatMap({ aux: aux.replaceAll("fig:overview", "fig:plot(a)"), bbox, links: JSON.stringify({ links: [{ page: 3, dest: "fig:plot(a)" }, { page: 1, dest: "fig:plot(a" }], dests: { "fig:plot(a)": 4 } }), sources: [] });
  expect([odd.rows[0]!.pdfPage, odd.rows[0]!.firstRefPage]).toEqual([4, 3]);
  // Without the link data, the text search does not stand in for it.
  expect(floatMap({ aux, bbox, links: null, sources: [["paper.tex", "\\ref*{fig:overview}"]] })).toMatchObject({ placement: "unsupported", rows: [{ pdfPage: null, firstRefPage: null }, { pdfPage: 4 }, { pdfPage: 3 }] });
  // The image leaves out a destination that it cannot read; the entry on page 1 is still no reference.
  expect(rows([], { "Doc-Start": 1 })).toEqual(["links", "fig:overview", null, null]);
});

test("#94: a renamed destination that the link data lacks is a gap, and its figure is not called unreferenced", () => {
  const aux = AUX.replace(/figure\.1\}\{\}\}/, "$&\n\\hyper@newdestlabel{figure.1}{fig:overview}");
  expect(aux).not.toBe(AUX);
  const check = (source: string, links: unknown[] | null, dests: Record<string, number> = {}) => {
    const files = new Map(Object.entries({ "aux/paper.aux": aux, ...(links ? { "links/paper.json": JSON.stringify({ links, dests }) } : {}) }).map(([name, value]) => [name, new TextEncoder().encode(value)]));
    const cfg = { root: "/unused", main: "paper.tex", variants: [], check: { ...DEFAULT_CHECK }, floats: DEFAULT_FLOATS };
    const report = analyze({ cfg, ok: true, log: "", files, read: () => source, texFiles: ["paper.tex"] });
    return [report.incomplete.includes("float-placement"), report.findings.some(f => f.code === "float-unreferenced" && f.message.startsWith("fig:overview"))];
  };
  const others = { "figure.2": 4, "table.1": 3 };
  for (const source of ["\\hyperref[fig:overview]{it}", "\\ref{fig:overview}", "none"]) expect([source, check(source, [], others)]).toEqual([source, [true, false]]);
  // With the destination there, the absence of a link is an answer.
  expect(check("none", [], { ...others, "fig:overview": 2 })).toEqual([false, true]);
  // A known link is a reference, but without the destination the distance is not known.
  expect(check("none", [{ page: 2, dest: "fig:overview" }], others)).toEqual([true, false]);
  // Without any link data, a link to it may exist as well.
  expect(check("\\hyperref[fig:overview]{it}", null)).toEqual([true, false]);
  expect(check("none", [{ page: 2, dest: "fig:overview" }], { ...others, "fig:overview": 2 })).toEqual([false, false]);
});

test("#94: labels are read as TeX reads them", () => {
  // The names are those that pdfLaTeX writes to the .aux file for this source.
  const source = String.raw`\begin{verbatim}
\label{v} \ref{v}
\end{verbatim}
\begin{verbatim*} % \label{v} \end{verbatim}
\end{verbatim*}\label{star}
\url{https://a.b/c%20d} \label{url} \href{https://a.b/%7Ex}{t} \label{href} \href [pdfnewwindow]{a%b}{t} \nolinkurl{a%b} \path{a%b} \label{path} % \url{x} \label{v}
\label{line
   break} \label{com%ment
   ment} \label{two  spaces} \label{a,b} \label%
  {after}
\ref{a,b} \autoref{a,b} \cref{com%
  ment, after}
\Cref{after,
  line
  break} \ref%
  {star}`;
  const { labels, refs } = scanSourceRefs([["paper.tex", source]]);
  // Other ways to write the same.
  const more = scanSourceRefs([["paper.tex", String.raw`\begin
  {verbatim} \label{v} \end {verbatim} \label{v} \end{verbatim} \begin% note
 {verbatim*}
\label{v} \end{verbatim*}
\url|a%b| \label{bar} \url !a%b! \label{bang} \path"a%b" \label{quote} \url
  {a%b} \label{split} \label{plot
} \ref{plot
} \label{ lead} \ref{lead}`]]);
  expect([[...more.labels.keys()], [...more.refs.keys()]]).toEqual([["bar", "bang", "quote", "split", "plot ", " lead"], ["plot ", "lead"]]);
  expect([...labels].map(([name, at]) => [name, at.line])).toEqual([["star", 5], ["url", 6], ["href", 6], ["path", 6], ["line break", 7], ["comment", 8], ["two spaces", 9], ["a,b", 9], ["after", 9]]);
  expect([...refs].map(([name, at]) => [name, at.map(r => r.line)])).toEqual([["a,b", [11, 11]], ["comment", [11]], ["after", [11, 13]], ["line break", [13]], ["star", [15]]]);
  // A Unicode space stays as it is, as in the .aux file.
  const wide = scanSourceRefs([["paper.tex", "\\label{fig:5　GHz  x} \\ref{fig:5　GHz\n x}"]]);
  expect([[...wide.labels.keys()], [...wide.refs.keys()]]).toEqual([["fig:5　GHz x"], ["fig:5　GHz x"]]);
  // A comment does not start a verbatim block, and one that does not end hides nothing.
  expect([...scanSourceRefs([["paper.tex", "% \\begin{verbatim}\n\\ref{x}\n\\end{verbatim}\n\\begin{verbatim}\n\\ref{y}"]]).refs.keys()]).toEqual(["x", "y"]);
});

test("#90: a link in the text is a reference, whatever command made it, and one in a list is not", () => {
  const aux = AUX.split("\n").filter(l => !l.includes("fig:old")).join("\n").replace(/\\contentsline \{figure\}\{\\numberline \{2\}.*$/m, "}");
  const report = (links: unknown[] | null, bbox: string | null = null) => {
    const map = floatMap({ aux, bbox, links: links && JSON.stringify({ links, dests: { "figure.1": 2, "table.1": 3 } }), sources: [["paper.tex", "\\hyperref[fig:overview]{the diagram} \\ref{tab:results}"]] });
    return floatFindings(map, DEFAULT_FLOATS, aux, null).filter(f => f.code === "float-unreferenced").map(f => f.message.split(" ")[0]);
  };
  const at = (page: number, list?: true | null) => ({ page, dest: "figure.1", ...(list === undefined ? {} : { list }) });
  expect(report([at(1)])).toEqual([]);
  expect(report([at(1, null), at(2)])).toEqual([]);
  expect(report([at(1, true)])).toEqual(["fig:overview"]);
  expect(report([at(1, null)])).toEqual(["fig:overview"]);
  // The text search may have found the entry of a list, so it is no proof.
  expect(report(null, '<page width="9" height="9"><word xMin="1" yMin="1" xMax="2" yMax="2">Figure</word><word xMin="3" yMin="1" xMax="4" yMax="2">1</word></page>')).toEqual(["fig:overview"]);
});

test("#90: each sent source is read once, so a later change neither adds a gap nor a second answer", async () => {
  const root = realpathSync(project({ "a.tex": "first", "b.tex": "first" })), unread = new Set<string>();
  const entries = await Promise.all(["a.tex", "b.tex"].map(async name => {
    const path = join(root, name), { size, dev, ino, mtimeMs } = lstatSync(path);
    return { name: `src/${name}`, path, size, dev, ino, mtimeMs, sha256: await sha256(new TextEncoder().encode("first")) };
  }));
  const read = sentReader(entries, unread);
  writeFileSync(join(root, "b.tex"), "other");
  expect([read("src/a.tex"), read("src/b.tex"), [...unread]]).toEqual(["first", null, ["b.tex"]]);
  writeFileSync(join(root, "a.tex"), "other");
  writeFileSync(join(root, "b.tex"), "first");
  expect([read("src/a.tex"), read("src/b.tex"), [...unread]]).toEqual(["first", null, ["b.tex"]]);
});

test("#90: while a source is skipped, a figure without a label is not called unreferenced either", () => {
  const aux = "\\@writefile{lof}{\\contentsline {figure}{\\numberline {1}{\\ignorespaces No label}}{1}{figure.1}}\n";
  const map = floatMap({ aux, bbox: null, links: null, sources: [] });
  const codes = (partial: boolean) => floatFindings(map, DEFAULT_FLOATS, aux, null, undefined, partial).map(f => f.code);
  expect([map.rows[0]!.label, codes(false), codes(true)]).toEqual([null, ["float-unreferenced"], []]);
});
