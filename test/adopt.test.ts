import { expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { scanProject, unusedFiles } from "../src/adopt/scan.ts";
import { propose } from "../src/adopt/propose.ts";
import { main, type Io } from "../src/cli.ts";
import { loadConfig } from "../src/config.ts";
import { env, project } from "./helpers.ts";

const FIX = join(import.meta.dir, "fixtures", "adopt");

function copy(name: string): string {
  const root = project({});
  cpSync(join(FIX, name), root, { recursive: true });
  return root;
}

function tree(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else out[relative(dir, p)] = `${statSync(p).mtimeMs}:${readFileSync(p).toString("base64")}`;
    }
  };
  walk(dir);
  return out;
}

function cli(cwd: string) {
  const out: string[] = [];
  const err: string[] = [];
  const io: Io = { out: t => { out.push(t); }, err: t => { err.push(t); }, exec: async () => ({ code: 1, stdout: "", stderr: "" }), cwd, env: env(cwd) };
  return { io, out, err };
}

test("AC1: each fixture gets the right main file and engine, and exactly its missing files", () => {
  const article = scanProject(join(FIX, "article"));
  expect(propose(article)).toMatchObject({ main: "main.tex", engine: "pdflatex" });
  expect(article.missing).toEqual([]);
  expect(article.bibliography).toEqual({ tool: "bibtex", package: "natbib", styles: ["styles/localstyle"] });
  expect(article.localStyles.sort()).toEqual(["styles/localmacros.sty", "styles/localstyle.bst"]);
  expect(article.external.map(e => e.name)).toEqual(["article", "graphicx", "natbib", "kotex"]);
  expect(article.engineEvidence).toEqual(["\\usepackage{kotex}"]);
  expect(article.references.map(r => [r.kind, r.target, r.status, r.path])).toEqual([
    ["input", "sections/intro", "present", "sections/intro.tex"], ["include", "sections/method", "present", "sections/method.tex"],
    ["includegraphics", "plot", "present", "figures/plot.png"], ["bibliography", "refs.bib", "present", "refs.bib"],
  ]);
  expect(article.pdfs).toEqual(["main.pdf"]);

  const venue = scanProject(join(FIX, "venue"));
  expect(propose(venue)).toMatchObject({ main: "paper.tex", engine: "pdflatex" });
  expect(venue.missing).toEqual(["teaser", "venue-refs.bib", "shared/common.bib"]);
  expect(venue.references.find(r => r.target === "venue-refs.bib")).toMatchObject({ from: "paper.tex", line: 10 });
  expect(venue.unresolved.map(r => r.target)).toEqual(["\\sectionfile"]);
  expect(venue.external).toContainEqual({ kind: "class", name: "venueconf2026" });
  expect(venue.external).toContainEqual({ kind: "bst", name: "venueconf" });

  const withpdf = scanProject(join(FIX, "withpdf"));
  expect(propose(withpdf)).toMatchObject({ main: "paper.tex", engine: "xelatex" });
  expect(withpdf.missing).toEqual([]);
  expect(withpdf.pdfs).toEqual(["paper.pdf"]);

  const polluted = scanProject(join(FIX, "polluted"));
  expect(propose(polluted)).toMatchObject({ main: "paper.tex", engine: "pdflatex" });
  expect(polluted.missing).toEqual([]);
  expect(polluted.intermediates).toEqual(["paper.aux", "paper.blg", "paper.fdb_latexmk", "paper.fls", "paper.log", "paper.out", "paper.synctex.gz", "sub/notes.toc"]);
});

test("the proposed atex.toml loads, and a latexmkrc is reported with its settings, kept off", () => {
  const scan = scanProject(join(FIX, "article"));
  expect(scan.latexmkrc).toEqual([{ path: "latexmkrc", settings: [{ name: "pdf_mode", value: "1" }, { name: "bibtex_use", value: "2" }] }]);
  const toml = propose(scan)!.toml;
  expect(toml).toContain("latexmkrc = false");
  const root = copy("article");
  writeFileSync(join(root, "atex.toml"), toml);
  expect(loadConfig({ cwd: root, env: env(root) })).toMatchObject({ main: "main.tex", engine: "pdflatex", latexmkrc: false });
});

test("AC2/AC5: --apply changes only atex.toml, runs nothing from the latexmkrc, and keeps an existing atex.toml", async () => {
  const root = copy("article");
  const before = tree(root);
  const run = cli(root);
  expect(await main(["adopt", ".", "--apply", "--json"], run.io)).toBe(0);
  const report = JSON.parse(run.out.join(""));
  expect(report.status).toBe("applied");
  const after = tree(root);
  expect(Object.keys(after).sort()).toEqual([...Object.keys(before), "atex.toml"].sort());
  for (const [k, v] of Object.entries(before)) expect(after[k]).toBe(v);
  expect(existsSync(join(root, "ATEX_LATEXMKRC_RAN"))).toBe(false);

  writeFileSync(join(root, "atex.toml"), "main = \"main.tex\"\n");
  const again = cli(root);
  expect(await main(["adopt", "--apply", "--json"], again.io)).toBe(0);
  expect(JSON.parse(again.out.join("")).status).toBe("kept");
  expect(readFileSync(join(root, "atex.toml"), "utf8")).toBe("main = \"main.tex\"\n");
});

test("preview writes nothing and suggests a parity build and compare that never overwrite the earlier PDF", async () => {
  const root = copy("withpdf");
  const before = tree(root);
  const run = cli(root);
  expect(await main(["adopt", "--color=never"], run.io)).toBe(0);
  expect(tree(root)).toEqual(before);
  const text = run.out.join("");
  expect(text).toContain("preview: nothing was written");
  expect(text).toContain("engine = \"xelatex\"");
  const json = cli(root);
  await main(["adopt", "--json"], json.io);
  expect(JSON.parse(json.out.join("")).next).toEqual(["atex adopt . --apply", "cd . && atex build --out atex-build", "cd . && atex compare paper.pdf atex-build/paper.pdf"]);
});

test("the scanner never follows a symlink, inside the folder or out of it, and reports one that leaves", () => {
  const outside = project({ "secret.tex": "\\documentclass{article}\\begin{document}x\\end{document}" });
  const root = project({ "paper.tex": "\\documentclass{article}\n\\begin{document}\n\\input{linked/secret}\n\\end{document}\n" });
  symlinkSync(outside, join(root, "linked"));
  const scan = scanProject(root);
  expect(scan.mainCandidates).toEqual(["paper.tex"]);
  expect(scan.references[0]).toMatchObject({ target: "linked/secret", status: "missing" });
  expect(scan.links).toEqual([{ path: "linked", target: expect.stringContaining(".."), inside: false }]);
});

test("adopt refuses a missing folder (exit 2) and a folder without a main file on --apply (exit 1)", async () => {
  const root = project({ "notes.tex": "\\section{x}" });
  expect(await main(["adopt", join(tmpdir(), "atex-no-such-dir"), "--json"], cli(root).io)).toBe(2);
  const none = cli(root);
  expect(await main(["adopt", "--apply", "--json"], none.io)).toBe(1);
  expect(existsSync(join(root, "atex.toml"))).toBe(false);
  expect(await main(["adopt", "--bogus"], cli(root).io)).toBe(2);
});

test("unused files: project files absent from the build's .fls", () => {
  const scan = scanProject(join(FIX, "article"));
  const fls = "PWD /work/src\nINPUT /usr/local/texlive/x.sty\nINPUT ./main.tex\nINPUT ./sections/intro.tex\nINPUT ./sections/method.tex\nINPUT ./styles/localmacros.sty\nINPUT ./figures/plot.png\nINPUT ./main.bbl\n";
  expect(unusedFiles(scan, fls, ["main.tex", "sections/intro.tex", "sections/method.tex", "styles/localmacros.sty", "styles/localstyle.bst", "figures/plot.png", "refs.bib", "old/draft.tex", "main.pdf", "latexmkrc"]))
    .toEqual(["old/draft.tex"]);
});

test("adopt reports unused files after a build stored its .fls", async () => {
  const root = project({ "paper.tex": "\\documentclass{article}\\begin{document}x\\end{document}\n", "old.tex": "x" });
  const last = join(`${root}-state`, "atex", "projects", (await import("../src/build.ts")).projectId(root), "last");
  mkdirSync(last, { recursive: true });
  writeFileSync(join(last, "paper.fls"), "PWD /work/src\nINPUT ./paper.tex\n");
  const run = cli(root);
  await main(["adopt", "--json"], run.io);
  expect(JSON.parse(run.out.join("")).unused).toEqual(["old.tex"]);
});

test("the preview carries a fingerprint of the proposal; --apply --confirm writes only that proposal (issue #9)", async () => {
  const root = copy("article");
  const before = tree(root);
  const preview = cli(root);
  expect(await main(["adopt", "--json"], preview.io)).toBe(0);
  const { fingerprint } = JSON.parse(preview.out.join(""));
  expect(fingerprint).toMatch(/^[0-9a-f]{16}$/);
  const human = cli(root);
  await main(["adopt", "--color=never"], human.io);
  expect(human.out.join("")).toContain(`fingerprint:  ${fingerprint}`);

  const lone = cli(root);
  expect(await main(["adopt", "--confirm", fingerprint, "--json"], lone.io)).toBe(2);
  expect(lone.err.join("")).toContain("--confirm goes with --apply");
  const stale = cli(root);
  expect(await main(["adopt", "--apply", "--confirm", "0123456789abcdef", "--json"], stale.io)).toBe(2);
  expect(stale.err.join("")).toContain(`does not match the proposal for . now (${fingerprint})`);
  expect(tree(root)).toEqual(before);

  const apply = cli(root);
  expect(await main(["adopt", "--apply", "--confirm", fingerprint, "--json"], apply.io)).toBe(0);
  expect(JSON.parse(apply.out.join(""))).toMatchObject({ status: "applied", fingerprint });
  expect(Object.keys(tree(root)).sort()).toEqual([...Object.keys(before), "atex.toml"].sort());
});
