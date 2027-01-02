import { expect, test } from "bun:test";
import { readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { bibFiles, bibitemKeys, bibKeys, citeKeys } from "../src/bib.ts";
import { analyze, type CheckInput } from "../src/check/run.ts";
import { DEFAULT_CHECK, type CheckConfig } from "../src/check/codes.ts";
import { DEFAULT_FLOATS } from "../src/check/floats.ts";
import { flsInputs, labelPage, outsidePageBox, parseChktex, parsePdffonts, parsePdfinfo } from "../src/check/pdf.ts";
import { main, type Io } from "../src/cli.ts";
import { loadConfig } from "../src/config.ts";
import type { Runner } from "../src/executor/docker.ts";
import { readTar, sha256, tar, type Job } from "../src/protocol.ts";
import { env, project } from "./helpers.ts";

const enc = new TextEncoder();
const FIX = join(import.meta.dir, "fixtures", "check");
const fixture = (name: string) => readFileSync(join(FIX, name), "utf8");
const PAPER = { "paper.tex": fixture("paper/paper.tex"), "refs.bib": fixture("paper/refs.bib") };

const PDFFONTS = `name                                 type              encoding         emb sub uni object ID
------------------------------------ ----------------- ---------------- --- --- --- ---------
LTUHBM+CMR10                         Type 1            Builtin          yes yes yes      4  0
Helvetica                            Type 1            Custom           no  no  no       9  0
[none]                               Type 3            Custom           yes no  no      12  0
`;

const LOG_REFS = `(./paper.tex
LaTeX Warning: Reference \`sec:missing' on page 1 undefined on input line 4.

LaTeX Warning: Citation \`unknownkey' on page 1 undefined on input line 4.

Overfull \\hbox (2.1pt too wide) in paragraph at lines 6--6
[]\\OT1/cmr/m/n/10 small

Overfull \\hbox (30.5pt too wide) in paragraph at lines 7--7
[]\\OT1/cmr/m/n/10 large

No file chapters/missing.tex.
No file paper.bbl.
)`;

const files = (entries: Record<string, string>) => new Map(Object.entries(entries).map(([k, v]) => [k, enc.encode(v)]));
const cfg = (check: Partial<CheckConfig> = {}): CheckInput["cfg"] => ({ root: "/p", main: "paper.tex", variants: [], check: { ...DEFAULT_CHECK, ...check } });
const reader = (src: Record<string, string>) => (rel: string) => src[rel] ?? null;

test("parsers read the real pdfinfo, pdffonts, bbox and .aux outputs of the pinned image", () => {
  expect(parsePdfinfo(fixture("three-pages.pdfinfo.txt")).pages).toBe(3);
  expect(parsePdffonts(fixture("embedded.pdffonts.txt")).map(f => [f.type, f.embedded])).toEqual([["Type 1", true], ["Type 1", true]]);
  expect(parsePdffonts(PDFFONTS)).toEqual([
    { name: "LTUHBM+CMR10", type: "Type 1", embedded: true }, { name: "Helvetica", type: "Type 1", embedded: false }, { name: "[none]", type: "Type 3", embedded: true },
  ]);
  expect(labelPage(fixture("body-end.aux"), "body-end")).toBe(2);
  expect(labelPage(fixture("body-end.aux"), "sec:intro")).toBe(1);
  expect(labelPage(fixture("body-end.aux"), "nope")).toBeUndefined();
  expect(labelPage("\\newlabel{x}{{A.1}{iv}}", "x")).toBeNull();
  expect(flsInputs("PWD /work/src\nINPUT /usr/local/texlive/a.sty\nINPUT ./paper.tex\nINPUT /work/src/chapters/a.tex\nOUTPUT paper.log\n")).toEqual(["paper.tex", "chapters/a.tex"]);
  expect(parseChktex("paper.tex:3:5:2:Non-breaking space (`~') should have been used.\npaper.tex:4:1:8:Wrong length of dash.\n"))
    .toEqual([{ file: "paper.tex", line: 3, column: 5, number: 2, message: "Non-breaking space (`~') should have been used." }]);
});

test("AC7 (T1): text crossing the page box in real pdftotext -bbox output is found; text wholly outside is not visible", () => {
  const found = outsidePageBox(fixture("outside.bbox.html"));
  expect(found).toHaveLength(1);
  expect(found[0]).toMatchObject({ page: 1, text: "PARTIALOVE" });
  expect(found[0]!.box[2]).toBeGreaterThan(found[0]!.pageSize[0]);
  // The fixture also places FULLYOUTSIDE past the right edge: pdftotext drops those glyphs, so no word reports it.
  expect(fixture("outside.bbox.html")).not.toContain("FULLYOUTSIDE");
});

test("bib: entry keys, cite keys with options and comments, \\bibitem keys and bibliography files", () => {
  expect(bibKeys(fixture("paper/refs.bib"))).toEqual(["known", "unused"]);
  expect(bibKeys("@string{x = {y}}\n@comment{z,}\n@article(a1, title={t})")).toEqual(["a1"]);
  expect(citeKeys("A \\citep[p.~3][]{a, b}\n% \\cite{hidden}\n\\nocite{*} 50\\% \\textcite{c}").map(c => [c.key, c.line])).toEqual([["a", 1], ["b", 1], ["*", 3], ["c", 3]]);
  expect(bibitemKeys("\\bibitem[K84]{knuth} \\bibitem{lamport}")).toEqual(["knuth", "lamport"]);
  expect(bibFiles("\\bibliography{refs,more.bib}\n\\addbibresource[label=x]{other.bib}")).toEqual(["refs.bib", "more.bib", "other.bib"]);
});

test("AC3: blocking findings fail, warnings alone pass, and every finding carries its code", () => {
  const src = { "paper.tex": PAPER["paper.tex"], "refs.bib": PAPER["refs.bib"] };
  const base = { ok: true, read: reader(src), log: LOG_REFS };
  const all = analyze({ ...base, cfg: cfg(), files: files({ "check/paper.pdfinfo.txt": "Pages: 3\n", "check/paper.pdffonts.txt": PDFFONTS, "check/paper.bbox.html": fixture("outside.bbox.html") }) });
  expect(all.status).toBe("failed");
  expect(all.findings.map(f => [f.code, f.severity])).toEqual([
    ["undefined-reference", "blocking"], ["undefined-citation", "blocking"], ["overfull-hbox", "warning"], ["missing-input", "blocking"],
    ["font-not-embedded", "warning"], ["type3-font", "warning"], ["outside-page-box", "warning"], ["unknown-cite-key", "blocking"], ["unused-bib-entry", "warning"],
  ]);
  expect(all.findings.find(f => f.code === "overfull-hbox")!.message).toContain("30.5pt");
  expect(all.findings.find(f => f.code === "unused-bib-entry")).toMatchObject({ file: "refs.bib", line: 8 });
  expect(all.findings.find(f => f.code === "outside-page-box")).toMatchObject({ page: 1 });

  const warnings = analyze({ ...base, log: "", read: reader({ "paper.tex": "\\cite{known}\\bibliography{refs}", "refs.bib": PAPER["refs.bib"] }), cfg: cfg(), files: files({ "check/paper.pdffonts.txt": PDFFONTS, "check/paper.pdfinfo.txt": "Pages: 1\n" }) });
  expect(warnings.status).toBe("ok");
  expect(warnings.counts).toEqual({ blocking: 0, warning: 3 });

  // atex.toml chooses the blocking set: with font-not-embedded blocking, the same output fails.
  const strict = analyze({ ...base, log: "", read: undefined, cfg: cfg({ blocking: ["font-not-embedded"] }), files: files({ "check/paper.pdffonts.txt": PDFFONTS }) });
  expect(strict.status).toBe("failed");
});

test("AC4: maxPages fails a long document; bodyEndLabel counts only the body", () => {
  const out = files({ "check/paper.pdfinfo.txt": fixture("three-pages.pdfinfo.txt"), "aux/paper.aux": fixture("body-end.aux") });
  const page = (check: Partial<CheckConfig>) => analyze({ ok: true, log: "", files: out, cfg: cfg(check) });
  expect(page({ maxPages: 2 }).findings).toMatchObject([{ code: "page-limit", severity: "blocking", page: 3 }]);
  expect(page({ maxPages: 2, bodyEndLabel: "body-end" }).status).toBe("ok");
  expect(page({ maxPages: 1, bodyEndLabel: "body-end" }).findings).toMatchObject([{ code: "page-limit", page: 2 }]);
  expect(page({ maxPages: 3, bodyEndLabel: "missing-label" }).findings[0]!.message).toContain("not in the .aux");
  expect(page({}).findings).toEqual([]);
});

test("a failed build reports its log errors and missing inputs, and never passes", () => {
  const r = analyze({ ok: false, cfg: cfg(), files: new Map(), log: "(./paper.tex\n./paper.tex:3: LaTeX Error: File `nosuch.sty' not found.\n\nl.3 \\usepackage{nosuch}\n\n)" });
  expect(r.status).toBe("build-failed");
  expect(r.findings).toMatchObject([{ code: "missing-input", file: "paper.tex", line: 3 }]);
  expect(r.errors).toHaveLength(1);
});

test("atex.toml [check]: unknown codes and keys are refused; bodyEndLabel needs maxPages", () => {
  const load = (toml: string) => { const root = project({ "paper.tex": PAPER["paper.tex"], "atex.toml": toml }); return () => loadConfig({ cwd: root, env: env(root) }); };
  expect(load("[check]\nblocking = [\"spelling\"]\n")).toThrow("unknown check code spelling");
  expect(load("[check]\nmaxpages = 3\n")).toThrow("unknown key maxpages");
  expect(load("[check]\nbodyEndLabel = \"end\"\n")).toThrow("needs maxPages");
  expect(load("[check]\nblocking = [\"chktex\"]\nmaxPages = 8\nbodyEndLabel = \"body-end\"\noverfullPt = 1\n")().check)
    .toEqual({ blocking: ["chktex"], maxPages: 8, bodyEndLabel: "body-end", overfullPt: 1 });
  expect(load("")().check).toEqual(DEFAULT_CHECK);
});

/** A container stand-in for check: the build succeeds and the check outputs come back with it. */
function checkRunner(outputs: Record<string, string>, tools: Record<string, number> = {}): Runner & { job?: Job } {
  const run: Runner & { job?: Job } = async (_argv, input) => {
    const parts: Uint8Array[] = [];
    await input(async c => { parts.push(c); });
    const job = JSON.parse(new TextDecoder().decode(readTar(Buffer.concat(parts), () => Infinity).get(".atex/job.json")!)) as Job;
    run.job = job;
    const pdf = enc.encode("%PDF-1.5 checked");
    const result = { v: 1, status: "ok", steps: [{ name: "latexmk", exitCode: 0, seconds: 1, upToDate: false }], outputs: [{ variant: "default", path: "out/paper.pdf", sha256: await sha256(pdf), pages: 3 }], omitted: [],
      tools: Object.keys(outputs).filter(k => k.startsWith("check/")).map(path => ({ path, exitCode: tools[path] ?? 0 })) };
    return { code: 0, stdout: tar([["result.json", enc.encode(JSON.stringify(result))], ["out/paper.pdf", pdf], ...Object.entries(outputs).map(([k, v]) => [k, enc.encode(v)] as [string, Uint8Array])]) };
  };
  return run;
}

function cli(root: string, run: Runner) {
  const out: string[] = [];
  const err: string[] = [];
  const io: Io = { out: t => { out.push(t); }, err: t => { err.push(t); }, exec: async () => ({ code: 1, stdout: "", stderr: "" }), run, cli: "docker", cwd: root, env: env(root) };
  return { io, out, err };
}

test("#73: a cited bibliography over the read limit is reported as not read, never as missing; one that is not there still is", async () => {
  const check = async (files: Record<string, string>) => {
    const c = cli(project(files), checkRunner({ "log/paper.log": "", "check/paper.pdfinfo.txt": "Pages: 1\n", "check/paper.pdffonts.txt": PDFFONTS }));
    await main(["check", "--json"], c.io);
    const report = JSON.parse(c.out.join("")) as { findings: { code: string; file: string | null; message: string }[]; incomplete: string[] };
    return { incomplete: report.incomplete, err: c.err.join(""), bib: report.findings.filter(f => ["missing-input", "unknown-cite-key", "unused-bib-entry"].includes(f.code)).map(f => [f.code, f.file, f.message]) };
  };
  const tex = (bibs: string) => `\\documentclass{article}\\begin{document}\\cite{known}\\cite{nowhere}\\bibliography{${bibs}}\\end{document}\n`;
  const big = `${PAPER["refs.bib"]}${"%".repeat(8 << 20)}`;
  const over = await check({ "paper.tex": tex("refs,small"), "refs.bib": big, "small.bib": "@book{spare,\n}\n" });
  // What was read keeps its own findings.
  expect(over.bib).toEqual([
    ["unused-bib-entry", "refs.bib", expect.stringContaining("bibliography refs.bib was not read")],
    ["unused-bib-entry", "small.bib", "bibliography entry spare is never cited"],
  ]);
  expect(over.incomplete).toContain("refs.bib");
  expect(over.err).toContain("the source checks skipped refs.bib");
  const gone = await check({ "paper.tex": tex("refs") });
  expect(gone.bib.map(f => f[0])).toEqual(["missing-input", "unknown-cite-key", "unknown-cite-key"]);
  // Two spellings of one file are one file.
  const twice = await check({ "paper.tex": tex("refs,./refs"), "refs.bib": big });
  expect(twice.bib.map(f => f.slice(0, 2))).toEqual([["unused-bib-entry", "refs.bib"]]);
  expect(twice.incomplete.filter(f => f.endsWith("refs.bib"))).toEqual(["refs.bib"]);
  // A link is an entry of its own in the snapshot, so it is reported under its own name.
  const linked = project({ "paper.tex": tex("refs,copy"), "refs.bib": big });
  symlinkSync(join(linked, "refs.bib"), join(linked, "copy.bib"));
  const both = cli(linked, checkRunner({ "log/paper.log": "", "check/paper.pdfinfo.txt": "Pages: 1\n", "check/paper.pdffonts.txt": PDFFONTS }));
  await main(["check", "--json"], both.io);
  expect(JSON.parse(both.out.join("")).incomplete.filter((f: string) => f.endsWith(".bib"))).toEqual(["refs.bib", "copy.bib"]);
  // Neither an absolute path nor a folder is a bibliography that was not read, whatever is in the project under that name.
  const resource = (path: string) => `\\documentclass{article}\\begin{document}\\cite{nowhere}\\addbibresource{${path}}\\end{document}\n`;
  for (const [path, files] of [["/bib/refs.bib", { "bib/refs.bib": big }], ["refs", { "refs/refs.bib": "" }]] as const) {
    const none = await check({ "paper.tex": resource(path), ...files });
    expect(none.bib.map(f => f.slice(0, 2))).toEqual([["missing-input", path], ["unknown-cite-key", "paper.tex"]]);
    expect([none.incomplete.filter(f => f.startsWith(path)), none.err]).toEqual([[], expect.not.stringContaining("skipped")]);
  }
  // Two spellings of one absolute path are one path too, also for a main file in a folder.
  const nested = cli(project({ "ch/paper.tex": "\\documentclass{article}\\begin{document}\\addbibresource{/bib/refs.bib}\\addbibresource{/bib/./refs.bib}\\end{document}\n", "atex.toml": 'main = "ch/paper.tex"\n' }), checkRunner({ "log/paper.log": "", "check/paper.pdfinfo.txt": "Pages: 1\n", "check/paper.pdffonts.txt": PDFFONTS }));
  await main(["check", "--json"], nested.io);
  expect(JSON.parse(nested.out.join("")).findings.filter((f: { code: string }) => f.code === "missing-input").map((f: { file: string }) => f.file)).toEqual(["/bib/refs.bib"]);
  // A file next to the project is not in it, whatever its size and however the path is written, even through the project's own folder.
  for (const path of ["../refs", "./../refs", "../paper/big"]) {
    const root = project({ "paper/paper.tex": tex(path), "paper/atex.toml": "", "paper/sub/x.txt": "", "paper/big.bib": path.endsWith("big") ? big : "", "refs.bib": PAPER["refs.bib"] });
    const outside = cli(join(root, "paper"), checkRunner({ "log/paper.log": "", "check/paper.pdfinfo.txt": "Pages: 1\n", "check/paper.pdffonts.txt": PDFFONTS }));
    await main(["check", "--json"], outside.io);
    expect([path, JSON.parse(outside.out.join("")).findings.map((f: { code: string }) => f.code)]).toEqual([path, expect.arrayContaining(["missing-input", "unknown-cite-key"])]);
    expect(outside.err.join("")).not.toContain("skipped");
  }
});

test("#80: a bibliography is looked up among the sent files as TeX does, and read where it was found", async () => {
  const bib = (key: string) => `@book{${key},\n title = {T}\n}\n`;
  const big = `${bib("known")}${"%".repeat(8 << 20)}`;
  const shared = '[snapshot]\nextra = [{ path = "../shared", as = "shared" }]\n';
  const exclude = (path: string) => `${shared}exclude = ["${path}"]\n`;
  const two = { "atex.toml": '[snapshot]\nextra = [{ path = "../zoo", as = "z" }, { path = "../shared", as = "a" }]\n', "../zoo/x.txt": "" };
  const READ: string[] = [], MISSING = ["missing-input", "unknown-cite-key"], UNREAD = ["unused-bib-entry"];
  // The argument of \bibliography, what is there, the findings with \cite{known}, the files listed as skipped, and a part of the message when the place is not certain.
  const rows: [string, string, Record<string, string>, string[], string[]?, string?][] = [
    ["a file", "refs", { "refs.bib": bib("known") }, READ],
    ["a file without the key", "refs", { "refs.bib": bib("other") }, ["unknown-cite-key", "unused-bib-entry"]],
    ["over the limit", "refs", { "refs.bib": big }, UNREAD, ["refs.bib"]],
    ["nothing there", "refs", {}, MISSING],
    ["a folder", "refs", { "refs.bib/x.txt": "" }, MISSING],
    ["an absolute path", "/bib/refs", { "bib/refs.bib": bib("known") }, MISSING],
    ["excluded, over the limit", "refs", { "refs.bib": big, "atex.toml": exclude("refs.bib") }, MISSING],
    ["excluded, small", "refs", { "refs.bib": bib("known"), "atex.toml": exclude("refs.bib") }, MISSING],
    ["excluded in .atexignore", "bib/refs", { "bib/refs.bib": big, ".atexignore": "bib/\n" }, MISSING],
    ["a link into an extra", "link", { "../shared/refs.bib": bib("known"), LINK: "../shared/refs.bib" }, READ],
    ["a large link into an extra", "link", { "../shared/refs.bib": big, LINK: "../shared/refs.bib" }, UNREAD, ["link.bib"]],
    ["a link inside the project", "link", { "refs.bib": bib("known"), LINK: "refs.bib" }, READ],
    ["in an extra", "refs", { "../shared/refs.bib": bib("known") }, READ],
    ["in an extra, with more entries", "refs", { "../shared/refs.bib": bib("known") + bib("other") }, READ],
    ["in an extra, without the key", "refs", { "../shared/refs.bib": bib("other") }, ["unknown-cite-key"]],
    ["in an extra, over the limit", "refs", { "../shared/refs.bib": big }, UNREAD, ["ext/shared/refs.bib"]],
    ["in a folder of an extra", "refs", { "../shared/a/b/refs.bib": bib("known") }, READ],
    ["a path in a folder of an extra", "b/refs", { "../shared/a/b/refs.bib": bib("known") }, READ],
    ["a path with ./ or // inside", "b/.//refs", { "../shared/a/b/refs.bib": bib("known") }, READ],
    ["another folder of an extra", "c/refs", { "../shared/a/b/refs.bib": bib("known") }, MISSING],
    ["another name in an extra", "refs", { "../shared/myrefs.bib": bib("known") }, MISSING],
    ["the alias of an extra is no folder", "shared/refs", { "shared/refs.bib": bib("known"), "../shared/refs.bib": bib("known"), "atex.toml": exclude("shared/refs.bib").replace('["shared', '["/shared') }, MISSING],
    ["a dotted path is not searched", "./refs", { "../shared/refs.bib": bib("known") }, MISSING],
    ["a name and a dotted path", "refs,./refs", { "../shared/refs.bib": bib("known") }, ["missing-input"]],
    ["the project's copy comes before that of an extra", "refs", { "refs.bib": bib("other"), "../shared/refs.bib": bib("known") }, ["unknown-cite-key", "unused-bib-entry"]],
    ["the key only in the copy of the project", "refs", { "refs.bib": bib("known"), "../shared/refs.bib": bib("other") }, READ],
    ["the first extra that has it", "refs", { ...two, "../shared/b/refs.bib": bib("other"), "../zoo/refs.bib": bib("known") }, ["unknown-cite-key"]],
    ["an unused copy over the limit", "refs", { ...two, "../shared/refs.bib": bib("known"), "../zoo/refs.bib": big }, READ],
    ["an extra's own folder and one in it", "refs", { "../shared/a/refs.bib": bib("known"), "../shared/refs.bib": bib("other") }, UNREAD, ["refs.bib"], "(ext/shared/a/refs.bib, ext/shared/refs.bib)"],
    ["one of them by its path", "../ext/shared/refs", { "../shared/a/refs.bib": bib("known"), "../shared/refs.bib": bib("other") }, ["unknown-cite-key"]],
    ["a name that an earlier one moves", "index,refs", { "../shared/a/index.bib": bib("known"), "../shared/a/refs.bib": bib("known"), "../shared/refs.bib": bib("other") }, UNREAD, ["refs.bib"], "such as ../ext/shared/a/refs.bib"],
    ["a folder name that an extra has twice", "bib/refs", { "../shared/bib/refs.bib": bib("known"), "../shared/old/bib/refs.bib": bib("other") }, UNREAD, ["bib/refs.bib"], "(ext/"],
    ["two folders of an extra, in an unknown order", "refs", { "../shared/a/refs.bib": bib("other"), "../shared/b/refs.bib": bib("known") }, UNREAD, ["refs.bib"], "(ext/"],
    ["one of them by its folder", "a/refs", { "../shared/a/refs.bib": bib("other"), "../shared/b/refs.bib": bib("known") }, ["unknown-cite-key"]],
    ["a folder and the one in it", "refs", { "../shared/a/refs.bib": bib("other"), "../shared/a/b/refs.bib": bib("known") }, UNREAD, ["refs.bib"], "(ext/"],
    ["the exact name in a folder before another case at the top", "refs", { "../shared/a/refs.bib": bib("known"), "../shared/Refs.bib": bib("other") }, READ],
    ["a hidden extra", "refs", { ...two, "atex.toml": two["atex.toml"].replace('"a"', '".a"'), "../shared/b/refs.bib": bib("known") }, READ],
    ["a key in both, the shared file first", "link,refs", { "refs.bib": bib("known") + bib("other"), "../shared/refs.bib": bib("other"), LINK: "../shared/refs.bib" }, ["unused-bib-entry"]],
    ["a key in both, the project's file first", "refs,link", { "refs.bib": bib("known") + bib("other"), "../shared/refs.bib": bib("other"), LINK: "../shared/refs.bib" }, ["unused-bib-entry"]],
    ["a hidden folder of an extra", "refs", { "../shared/.old/refs.bib": bib("known") }, MISSING],
    ["a path up to the extra", "../ext/shared/refs", { "../shared/refs.bib": bib("known") }, READ],
    ["a container path", "/work/ext/shared/refs", { "../shared/refs.bib": bib("known") }, READ],
    ["a container path with a dot", "/./work/ext/shared/refs", { "../shared/refs.bib": bib("known") }, READ],
    ["a container path to nothing", "/work/refs", { "refs.bib": bib("known") }, MISSING],
    ["into a folder and back", "a/../refs", { "refs.bib": bib("known"), "a/x.txt": "" }, UNREAD, ["a/../refs.bib"], "goes into a folder and back"],
    ["the same and out of the project", "a/../../refs", { "a/x.txt": "", "../refs.bib": bib("known") }, UNREAD, ["a/../../refs.bib"], "goes into a folder and back"],
    ["the same to nothing", "../ext/shared/a/./../refs", {}, UNREAD, ["../ext/shared/a/./../refs.bib"], "goes into a folder and back"],
    ["the same from the root", "/work/../work/src/refs", { "refs.bib": bib("known") }, UNREAD, ["/work/../work/src/refs.bib"], "goes into a folder and back"],
    ["up and out of the project", "../../refs", { "refs.bib": bib("known"), "../refs.bib": bib("known") }, MISSING],
    ["spare entries in a folder named ext", "ext/refs", { "ext/refs.bib": bib("known") + bib("other") }, ["unused-bib-entry"]],
    ["spare entries behind a link into an extra", "link", { "../shared/refs.bib": bib("known") + bib("other"), LINK: "../shared/refs.bib" }, READ],
    ["another case of a letter outside ASCII", "Études", { "études.bib": bib("known") }, MISSING],
    ["another case of the file name", "Refs", { "refs.bib": bib("known") }, READ],
    ["another case in an extra", "Refs", { "../shared/a/refs.bib": bib("known") }, READ],
    ["another case of the folder", "Bib/refs", { "bib/refs.bib": bib("known") }, MISSING],
  ];
  for (const [name, path, given, codes, skipped = [], unclear] of rows) {
    const { LINK, ...files } = given;
    const home = project(Object.fromEntries(Object.entries({ "atex.toml": shared, "../shared/x.txt": "", "paper.tex": `\\documentclass{article}\\begin{document}\\cite{known}\\bibliography{${path}}\\end{document}\n`, ...files }).map(([k, v]) => [join("paper", k), v])));
    const root = join(home, "paper");
    if (LINK) symlinkSync(join(root, LINK), join(root, "link.bib"));
    const c = cli(root, checkRunner({ "log/paper.log": "", "check/paper.pdfinfo.txt": "Pages: 1\n", "check/paper.pdffonts.txt": PDFFONTS }));
    await main(["check", "--json"], c.io);
    const report = JSON.parse(c.out.join("")) as { findings: { code: string; message: string }[]; incomplete: string[] };
    const found = report.findings.filter(f => ["missing-input", "unknown-cite-key", "unused-bib-entry"].includes(f.code));
    expect([name, found.map(f => f.code)]).toEqual([name, codes]);
    expect([name, report.incomplete.filter(f => f.endsWith(".bib"))]).toEqual([name, skipped]);
    expect([name, c.err.join("").includes("skipped")]).toEqual([name, skipped.length > 0 && !unclear]);
    if (unclear) expect(found[0]!.message).toContain(unclear);
  }
  // A bibliography replaced while the build ran, here in place and with the same size, is not the one the PDF was made from.
  for (const later of ["knowm", "replaced"]) {
    const root = project({ "paper.tex": "\\documentclass{article}\\begin{document}\\cite{known}\\bibliography{refs}\\end{document}\n", "refs.bib": bib("known") });
    const run = checkRunner({ "log/paper.log": "", "check/paper.pdfinfo.txt": "Pages: 1\n", "check/paper.pdffonts.txt": PDFFONTS });
    const c = cli(root, async (...args) => { const done = await run(...args); writeFileSync(join(root, "refs.bib"), bib(later)); return done; });
    await main(["check", "--json"], c.io);
    const report = JSON.parse(c.out.join("")) as { findings: { code: string }[]; incomplete: string[] };
    expect([later, report.findings.map(f => f.code).filter(f => /bib|cite|input/.test(f)), report.incomplete.includes("refs.bib")]).toEqual([later, UNREAD, true]);
  }
});

test("AC3 end to end with a stand-in container: exit 1 on blocking, 0 on warnings, JSON lists every code", async () => {
  const root = project({ ...PAPER, "atex.toml": "[check]\nmaxPages = 2\n" });
  const blocking = checkRunner({ "log/paper.log": LOG_REFS, "check/paper.pdfinfo.txt": "Pages: 3\n", "check/paper.pdffonts.txt": PDFFONTS });
  const a = cli(root, blocking);
  expect(await main(["check", "--json"], a.io)).toBe(1);
  expect(blocking.job).toMatchObject({ check: true });
  const report = JSON.parse(a.out.join(""));
  expect(report.findings.map((f: { code: string }) => f.code)).toEqual(expect.arrayContaining(["undefined-reference", "page-limit", "unknown-cite-key", "font-not-embedded"]));

  writeFileSync(join(root, "paper.tex"), "\\documentclass{article}\\begin{document}\\cite{known}\\bibliography{refs}\\end{document}\n");
  const b = cli(root, checkRunner({ "log/paper.log": "", "check/paper.pdfinfo.txt": "Pages: 1\n", "check/paper.pdffonts.txt": PDFFONTS, "check/paper.bbox.html": "<page width=\"10\" height=\"10\">", "check/paper.chktex.txt": "" }));
  expect(await main(["check", "--color=never"], b.io)).toBe(0);
  expect(b.out.join("")).toContain("0 blocking, 3 warnings");
  expect(b.out.join("")).toContain("font-not-embedded: font Helvetica (Type 1) is not embedded");
});

test("the output tar may not carry check files the job did not ask for", async () => {
  const root = project(PAPER);
  const run = checkRunner({ "check/paper.pdfinfo.txt": "Pages: 1\n" });
  const c = cli(root, run);
  expect(await main(["build", "--json"], c.io)).toBe(3);
  expect(c.err.join("")).toContain("not an expected output");
});

test("AC3/AC4: a missing or unreadable tool output is reported under the codes it feeds and never passes as clean", () => {
  const r = analyze({
    ok: true, requireEvidence: true, log: "", cfg: cfg({ maxPages: 2, blocking: ["page-limit", "outside-page-box"] }),
    tools: [{ path: "check/paper.pdfinfo.txt", exitCode: 0 }, { path: "check/paper.pdffonts.txt", exitCode: 0 }, { path: "check/paper.chktex.txt", exitCode: 0 }],
    files: files({ "check/paper.pdfinfo.txt": "", "check/paper.pdffonts.txt": PDFFONTS.split("\n")[0]!, "check/paper.chktex.txt": "" }),
  });
  expect(r.status).toBe("failed");
  // The .aux feeds two checks: each is reported, and the file is listed once.
  const aux = analyze({
    ok: true, requireEvidence: true, log: "", files: files({}),
    cfg: { ...cfg({ maxPages: 2, bodyEndLabel: "body-end" }), floats: { ...DEFAULT_FLOATS, expected: ["fig:one"] } },
  });
  expect(aux.incomplete.filter(entry => entry === "aux/paper.aux")).toHaveLength(1);
  expect(aux.findings.filter(f => f.message.includes("could not check: aux/paper.aux")).map(f => f.code)).toEqual(["page-limit", "expected-float-missing"]);
  expect(r.incomplete).toEqual(["check/paper.pdfinfo.txt", "check/paper.pdffonts.txt", "check/paper.bbox.html"]);
  expect(r.findings.map(f => [f.code, f.severity])).toEqual([
    ["page-limit", "blocking"], ["font-not-embedded", "warning"], ["type3-font", "warning"], ["outside-page-box", "blocking"],
  ]);
  expect(r.findings[0]!.message).toContain("could not check: check/paper.pdfinfo.txt is unreadable");
  expect(r.findings[0]!.message).toContain("atex env check");
});

test("check errors carry the atex check label", async () => {
  const root = project({ ...PAPER, "atex.toml": "[check]\nblocking = [\"nope\"]\n" });
  const c = cli(root, checkRunner({}));
  expect(await main(["check", "--json"], c.io)).toBe(2);
  expect(c.err.join("")).toStartWith("atex check: ");
});

test("AC3: a chktex that timed out or is missing is reported, never read as no warnings", () => {
  const out = files({ "check/paper.pdfinfo.txt": "Pages: 1\n", "check/paper.pdffonts.txt": PDFFONTS, "check/paper.bbox.html": "<page width=\"1\" height=\"1\">", "check/paper.chktex.txt": "" });
  const tools = (chktex: number) => ["pdfinfo.txt", "pdffonts.txt", "bbox.html", "chktex.txt"].map(e => ({ path: `check/paper.${e}`, exitCode: e === "chktex.txt" ? chktex : 0 }));
  const run = (chktex: number) => analyze({ ok: true, requireEvidence: true, log: "", files: out, tools: tools(chktex), cfg: cfg({ blocking: ["chktex"] }) });
  expect(run(0).status).toBe("ok");
  // 1 is ChkTeX's own failure, as with a broken .chktexrc: no output, and no clean check.
  expect(run(1)).toMatchObject({ status: "failed", incomplete: ["check/paper.chktex.txt"] });
  expect(run(1).findings[0]!.message).toContain("from a tool that exited 1; correct the project's .chktexrc");
  // 3 is a run that found errors: its lines are findings, and nothing is missing.
  out.set("check/paper.chktex.txt", enc.encode("./paper.tex:4:1:2:Non-breaking space (`~') should have been used.\n"));
  const promoted = run(3);
  expect(promoted.incomplete).toEqual([]);
  expect(promoted.findings.filter(f => f.code === "chktex")).toMatchObject([{ code: "chktex", severity: "blocking", line: 4 }]);
  // With -V1 in .chktexrc ChkTeX prints another format, which atex cannot read: no clean check.
  for (const [exit, text] of [[2, ""], [3, ""], [3, "Error 2 in paper.tex line 4: Non-breaking space (`~') should have been used.\nSee \\ref{a}.\n   ^\n"], [0, "Message 9 in paper.tex line 4\n"],
    // The project's own format in atex's shape: the error's length, not the rule, stands before the text.
    [3, "paper.tex:4:1:1:Non-breaking space (`~') should have been used.\n"],
    [2, "paper.tex:4:1:2:Wrong length of dash may have been used.\n"],
    [3, "paper.tex:4:1:1:Error 2: Non-breaking space (`~') should have been used.\n"],
    [3, "paper.tex:3:1:2:Non-breaking space (`~') should have been used.\npaper.tex:4:1:1:Non-breaking space (`~') should have been used.\n"]] as const) {
    out.set("check/paper.chktex.txt", enc.encode(text));
    expect(run(exit)).toMatchObject({ status: "failed", incomplete: ["check/paper.chktex.txt"] });
    // Nothing in it is taken for a finding.
    expect(run(exit).findings.filter(f => f.code === "chktex")).toHaveLength(1);
    expect(run(exit).findings[0]!.message).toContain("is unreadable; correct the project's .chktexrc");
  }
  // Lines written before a timeout, or without a record of the run, are not findings (issue #78).
  out.set("check/paper.chktex.txt", enc.encode("paper.tex:4:1:2:Non-breaking space (`~') should have been used.\n"));
  for (const exit of [1, 124, 127]) {
    expect(run(exit)).toMatchObject({ status: "failed", incomplete: ["check/paper.chktex.txt"] });
    expect(run(exit).findings.filter(f => f.code === "chktex").map(f => f.line)).toEqual([null]);
  }
  for (const tools of [[], undefined]) {
    const r = analyze({ ok: true, requireEvidence: true, log: "", files: out, tools, cfg: cfg() });
    expect(r.findings.filter(f => f.code === "chktex").map(f => f.line)).toEqual([null]);
  }
  out.set("check/paper.chktex.txt", new Uint8Array());
  expect(run(124)).toMatchObject({ status: "failed", incomplete: ["check/paper.chktex.txt"] });
  expect(run(124).findings[0]!.message).toContain("timed out");
  expect(run(127).findings[0]!.message).toContain("is not in the image");
  // No exit record at all (an empty tools list, or none) is a failed check, not a clean one.
  for (const missing of [[], undefined]) {
    const r = analyze({ ok: true, requireEvidence: true, log: "", files: out, tools: missing, cfg: cfg({ blocking: ["chktex"] }) });
    expect(r).toMatchObject({ status: "failed" });
    expect(r.incomplete).toContain("check/paper.chktex.txt");
    expect(r.findings.filter(f => f.code === "chktex").map(f => f.message)).toEqual([expect.stringContaining("reported no exit code")]);
  }
});

test("#78: marked ChkTeX output is read by its mark, and a project's own format is listed as a gap for every PDF", () => {
  const space = "Non-breaking space (`~') should have been used.";
  const run = (text: string, exit: number, marked: boolean | undefined) => {
    const partial = new Set<string>();
    const names = ["paper-main", "paper-notes"];
    const out: Record<string, string> = { "check/paper-main.chktex.txt": text };
    for (const n of names) Object.assign(out, { [`check/${n}.pdfinfo.txt`]: "Pages: 1\n", [`check/${n}.pdffonts.txt`]: PDFFONTS, [`check/${n}.bbox.html`]: '<page width="1" height="1">', [`aux/${n}.aux`]: "\\relax\n" });
    const tools = Object.keys(out).map(path => ({ path, exitCode: path.endsWith("chktex.txt") ? exit : 0, ...(path.endsWith("chktex.txt") && marked !== undefined ? { marked } : {}) }));
    const variants = ["main", "notes"].map(name => ({ name })) as CheckInput["cfg"]["variants"];
    const r = analyze({ ok: true, requireEvidence: true, log: "", partial, files: files(out), tools, cfg: { ...cfg(), variants } });
    return { gap: r.incomplete.includes("check/paper-main.chktex.txt"), partial: [...partial], lines: r.findings.filter(f => f.code === "chktex" && f.line !== null).map(f => [f.file, f.line, f.message]) };
  };
  const read = { gap: false, partial: [], lines: [["paper.tex", 4, `warning 2: ${space}`]] };
  const clean = { gap: false, partial: [], lines: [] };
  const gap = { gap: true, partial: ["paper-main", "paper-notes"], lines: [] };
  const cases: [string, string, number, boolean | undefined, object][] = [
    ["atex's format", `atex-chktex:4:1:2:paper.tex\t${space}\n`, 2, true, read],
    ["a promoted warning", `atex-chktex:4:1:2:paper.tex\t${space}\n`, 3, true, read],
    // With the mark the text of a rule is free: a later ChkTeX can word it in another way.
    ["another wording", "atex-chktex:4:1:2:paper.tex\tNew words.\n", 2, true, { ...read, lines: [["paper.tex", 4, "warning 2: New words."]] }],
    ["nothing to report", "", 0, true, clean],
    ["two diagnostics run together", `paper.tex:4:1:2:${space}paper.tex:1:14:20:User-specified pattern found: TODO.`, 3, true, gap],
    ["the severity first", `Warning:paper.tex:4:1:2:${space}\n`, 2, true, gap],
    ["line and column swapped", `paper.tex:1:4:2:${space}\n`, 2, true, gap],
    ["atex's own shape without the mark", `paper.tex:4:1:2:${space}\n`, 2, true, gap],
    ["one line without the mark", `atex-chktex:4:1:2:paper.tex\t${space}\npaper.tex:5:1:2:${space}\n`, 2, true, gap],
    ["numbers in the file name", `atex-chktex:4:1:2:s:00:01:30:00.tex\t${space}\n`, 2, true, { ...read, lines: [["s:00:01:30:00.tex", 4, `warning 2: ${space}`]] }],
    ["an empty line of a project's format", "\n", 0, true, gap],
    ["a file named like the mark, without the mark", `atex-chktex:paper.tex:4:1:2:${space}\n`, 2, undefined, { ...read, lines: [["atex-chktex:paper.tex", 4, `warning 2: ${space}`]] }],
    ["the mark alone", "atex-chktex:\n", 2, true, gap],
    ["the output in a file", "", 2, true, gap],
    ["a timeout after some lines", `atex-chktex:4:1:2:paper.tex\t${space}\n`, 124, true, gap],
    ["an image without the mark", `paper.tex:4:1:2:${space}\n`, 2, undefined, read],
    ["an image without the mark, another format", `Warning 2 in paper.tex line 4: ${space}\n`, 2, undefined, gap],
  ];
  for (const [name, text, exit, marked, expected] of cases) expect([name, run(text, exit, marked)]).toEqual([name, expected] as never);
});
