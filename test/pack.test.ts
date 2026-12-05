// atex pack and atex watch (issue #11) with a stand-in container: no runtime, no network.
import { expect, test } from "bun:test";
import { appendFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { gunzipSync } from "node:zlib";
import { lock } from "../src/build.ts";
import { main, type Io } from "../src/cli.ts";
import type { Runner } from "../src/executor/docker.ts";
import { collect, packWarnings } from "../src/pack.ts";
import { ARXIV } from "../src/pack/targets/arxiv.ts";
import { readTar, sha256, tar, type Job } from "../src/protocol.ts";
import { watchCommand } from "../src/watch.ts";
import { env, project } from "./helpers.ts";

const enc = new TextEncoder();
const dec = new TextDecoder();

const FLS = [
  "PWD /work/src",
  "INPUT /usr/local/texlive/2026/texmf-dist/tex/latex/base/article.cls",
  "INPUT paper.tex", "OUTPUT paper.log",
  "INPUT ./paper.aux", "OUTPUT paper.aux",
  "INPUT ./sections/intro.tex",
  "INPUT /work/src/figs/a.png",
  "INPUT ./paper.bbl",
  "INPUT /work/ext/shared/macros.sty",
  "OUTPUT paper.pdf", "",
].join("\n");
const BBL = "\\begin{thebibliography}{1}\\bibitem{k} K.\\end{thebibliography}\n";
const LOG = "This is pdfTeX, Version 3.141592653-2.6-1.40.28 (TeX Live 2026) (preloaded format=pdflatex)\n";
const PAPER = {
  "paper.tex": "\\documentclass{article}\\begin{document}\\input{sections/intro}\\cite{k}\\bibliography{refs}\\end{document}\n",
  "sections/intro.tex": "Intro.\n", "figs/a.png": "PNG", "unused.tex": "never read\n", "refs.bib": "@misc{k, title={K}}\n",
};

interface Stand { calls: Job[]; sent: Map<string, Uint8Array>[] }

/** The three containers pack runs: the project build (bbl), the bundle build (bibtex: false) and the compare job. */
function standIn(opts: { bundlePages?: number; projectText?: string; bundleText?: string; bundleFails?: boolean; fls?: string; during?: () => void } = {}): Runner & Stand {
  const calls: Job[] = [];
  const sent: Map<string, Uint8Array>[] = [];
  const run = (async (_argv, input) => {
    const parts: Uint8Array[] = [];
    await input(async c => { parts.push(c); });
    const entries = readTar(Buffer.concat(parts), () => Infinity);
    const job = JSON.parse(dec.decode(entries.get(".atex/job.json")!));
    calls.push(job);
    sent.push(entries);
    if (job.mode === "compare") {
      const result = { v: 1, status: "ok", steps: ["a", "b"].map(s => ({ name: `pdftotext:${s}`, exitCode: 0, seconds: 0, upToDate: false })), outputs: [], omitted: [] };
      return { code: 0, stdout: tar([["result.json", enc.encode(JSON.stringify(result))], ["compare/a.txt", enc.encode(opts.projectText ?? "Intro. K\f")], ["compare/b.txt", enc.encode(opts.bundleText ?? "Intro. K\f")]]) };
    }
    const verify = job.bibtex === false;
    if (!verify) opts.during?.();
    if (verify && opts.bundleFails) {
      const result = { v: 1, status: "failed", steps: [{ name: "latexmk", exitCode: 12, seconds: 1, upToDate: false }], outputs: [], omitted: [] };
      return { code: 1, stdout: tar([["result.json", enc.encode(JSON.stringify(result))], ["log/paper.log", enc.encode("! File `macros.sty' not found.\n")]]) };
    }
    const pdf = enc.encode(`%PDF-1.5 ${verify ? "bundle" : "project"}`);
    const result = { v: 1, status: "ok", steps: [{ name: "latexmk", exitCode: 0, seconds: 1, upToDate: false }], outputs: [{ variant: "default", path: "out/paper.pdf", sha256: await sha256(pdf), pages: verify ? opts.bundlePages ?? 1 : 1 }], omitted: [] };
    const files: [string, Uint8Array][] = [["result.json", enc.encode(JSON.stringify(result))], ["out/paper.pdf", pdf], ["log/paper.log", enc.encode(LOG)], ["deps/paper.fls", enc.encode(opts.fls ?? FLS)]];
    if (job.bbl) files.push(["bbl/paper.bbl", enc.encode(BBL)]);
    return { code: 0, stdout: tar(files) };
  }) as Runner & Stand;
  return Object.assign(run, { calls, sent });
}

function cli(root: string, run: Runner) {
  const out: string[] = [];
  const err: string[] = [];
  const io: Io = { out: t => { out.push(t); }, err: t => { err.push(t); }, exec: async () => ({ code: 1, stdout: "", stderr: "" }), run, cli: "docker", cwd: root, env: env(root) };
  return { io, out, err };
}

function listing(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => { for (const e of readdirSync(d, { withFileTypes: true })) e.isDirectory() ? walk(join(d, e.name)) : out.push(relative(dir, join(d, e.name))); };
  walk(dir);
  return out.sort();
}

// Long enough that compare's similarity falls back to a word multiset, where reordered pages score 1.
const LONG_PAGE = Array.from({ length: 6000 }, (_, i) => `w${i}`).join(" ");
const away = () => realpathSync(mkdtempSync(join(tmpdir(), "atex-pack-")));
const archive = (path: string) => readTar(gunzipSync(readFileSync(path)), () => Infinity);

test("AC1/AC3: the bundle is exactly the project files the build read plus the generated .bbl; unused files and intermediates stay out", async () => {
  const root = project({ ...PAPER, "paper.bbl": "stale copy\n" });
  const before = listing(root);
  const dest = join(away(), "paper.tar.gz");
  const run = standIn();
  const c = cli(root, run);
  expect(await main(["pack", "--out", dest, "--json"], c.io)).toBe(0);
  const files = ["figs/a.png", "paper.bbl", "paper.tex", "sections/intro.tex"];
  expect(JSON.parse(c.out.join(""))).toMatchObject({ status: "ok", target: "arxiv", out: dest, files, pages: 1 });
  const got = archive(dest);
  expect([...got.keys()]).toEqual(files);
  expect(dec.decode(got.get("paper.bbl"))).toBe(BBL);
  expect(dec.decode(got.get("paper.tex"))).toBe(PAPER["paper.tex"]);
  // The project build asks for the .bbl; the verification gets the bundle alone, as arXiv builds it.
  expect(run.calls.map(j => (j as Job & { mode?: string }).mode ?? (j.bibtex === false ? "verify" : "build"))).toEqual(["build", "verify", "compare"]);
  expect(run.calls[0]).toMatchObject({ bbl: true });
  expect(run.calls[1]).toMatchObject({ main: "paper.tex", bibtex: false, shellEscape: "restricted", latexmkrc: false, variants: [] });
  expect([...run.sent[1]!.keys()].filter(k => k !== ".atex/job.json")).toEqual(files.map(f => `src/${f}`));
  expect(listing(root)).toEqual([...before, "paper.pdf"].sort());
});

test("AC4: without --out pack exits 2 and runs and writes nothing; an unknown target or [[variants]] is refused too", async () => {
  const root = project(PAPER);
  const before = listing(root);
  const run = standIn();
  const c = cli(root, run);
  expect(await main(["pack"], c.io)).toBe(2);
  expect(c.err.join("")).toContain("needs --out");
  for (const target of ["journal", "constructor", "toString", "__proto__"]) expect(await main(["pack", "--out", join(away(), "x.tar.gz"), "--target", target], c.io)).toBe(2);
  expect(await main(["pack", "--out", join(away(), "x.pdf")], c.io)).toBe(2);
  const taken = join(away(), "taken.tar.gz");
  writeFileSync(taken, "keep");
  expect(await main(["pack", "--out", taken], c.io)).toBe(2);
  expect(c.err.join("")).toContain("never replaces a file");
  expect(readFileSync(taken, "utf8")).toBe("keep");
  const variants = project({ ...PAPER, "atex.toml": '[[variants]]\nname = "camera"\n' });
  const v = cli(variants, run);
  expect(await main(["pack", "--out", join(away(), "x.tar.gz")], v.io)).toBe(2);
  expect(v.err.join("")).toContain("[[variants]]");
  expect(run.calls).toEqual([]);
  expect(listing(root)).toEqual(before);
});

test("AC2: a bundle that does not build alone, or builds to other pages or text, exits 1 and writes no archive", async () => {
  for (const [opts, said] of [[{ bundleFails: true }, "does not build on its own"], [{ bundlePages: 2, bundleText: "Intro.\fK\f" }, "different document"], [{ bundleText: "Intro. Q\f" }, "text differs on pages 1"], [{ projectText: `${LONG_PAGE}\f`, bundleText: `${LONG_PAGE.split(" ").reverse().join(" ")}\f` }, "text differs on pages 1"]] as const) {
    const root = project(PAPER);
    const dest = join(away(), "paper.tar.gz");
    const c = cli(root, standIn(opts));
    expect(await main(["pack", "--out", dest], c.io)).toBe(1);
    expect(c.err.join("")).toContain(said);
    expect(existsSync(dest)).toBe(false);
  }
});

test("a project file saved during the build is not packed: the snapshot must hash to the tree the build was sent", async () => {
  const root = project(PAPER);
  const dest = join(away(), "paper.tar.gz");
  const c = cli(root, standIn({ during: () => appendFileSync(join(root, "sections/intro.tex"), "Saved meanwhile.\n") }));
  expect(await main(["pack", "--out", dest], c.io)).toBe(1);
  expect(c.err.join("")).toContain("changed while atex pack was building");
  expect(existsSync(dest)).toBe(false);
});

test("archive paths are relative to the main file's folder; a read file above it fails pack", async () => {
  const sub = "PWD /work/src/doc\nINPUT paper.tex\nINPUT ./sec.tex\nINPUT ../shared/x.tex\n";
  expect(collect(sub, "doc", "paper", new Set(["doc/paper.tex", "doc/sec.tex", "shared/x.tex"]))).toEqual({ files: ["paper.tex", "sec.tex"], outside: ["shared/x.tex"], bbl: false });
  const root = project({ "doc/paper.tex": PAPER["paper.tex"], "doc/sec.tex": "y", "shared/x.tex": "z" });
  const c = cli(root, standIn({ fls: sub }));
  expect(await main(["pack", "--main", "doc/paper.tex", "--out", join(away(), "p.tar.gz")], c.io)).toBe(1);
  expect(c.err.join("")).toContain("outside doc/: shared/x.tex");
});

test("AC6 (unit): warnings for the TeX Live year, the biblatex .bbl format, shell escape, hidden paths and file names", () => {
  const codes = (input: Partial<Parameters<typeof packWarnings>[1]>) =>
    packWarnings(ARXIV, { log: "", bbl: null, fls: "", files: [], shellEscape: "restricted", ...input }).map(w => w.code);
  expect(codes({ log: LOG })).toEqual(["texlive-year"]);
  expect(codes({ log: LOG.replace("2026", "2025") })).toEqual([]);
  expect(codes({ bbl: "% $ biblatex bbl format version 3.4 $\n" })).toEqual(["bbl-format"]);
  expect(codes({ bbl: "% $ biblatex bbl format version 3.3 $\n" })).toEqual([]);
  expect(codes({ bbl: BBL })).toEqual([]);
  expect(codes({ fls: "INPUT /usr/local/texlive/2026/texmf-dist/tex/latex/minted/minted.sty\n" })).toEqual(["shell-escape"]);
  expect(codes({ shellEscape: "unrestricted" })).toEqual(["shell-escape"]);
  expect(codes({ files: [".cache/x.tex", "my fig.png", "a/ä.tex", "ok.tex"] })).toEqual(["hidden-path", "file-name"]);
});

test("AC5: watch rebuilds once per burst of changes, not for its own PDF, and leaves no intermediates", async () => {
  const root = project(PAPER);
  const before = listing(root);
  const run = standIn();
  const builds = () => run.calls.length;
  const c = cli(root, run);
  const stop = new AbortController();
  const done = watchCommand([], true, { ...c.io, cwd: root }, () => 2, stop.signal, 100);
  const settle = async (ms: number) => { await Bun.sleep(ms); };
  for (let i = 0; i < 50 && builds() < 1; i++) await settle(20);
  expect(builds()).toBe(1);
  await settle(400); // the first build's own PDF write
  expect(builds()).toBe(1);
  for (let i = 0; i < 5; i++) appendFileSync(join(root, "sections/intro.tex"), `More ${i}.\n`);
  writeFileSync(join(root, "sections/new.tex"), "New.\n");
  await settle(600);
  expect(builds()).toBe(2);
  stop.abort();
  expect(await done).toBe(0);
  expect(listing(root)).toEqual([...before, "paper.pdf", "sections/new.tex"].sort());
  expect(c.out.join("").trim().split("\n").map(line => JSON.parse(line).status)).toEqual(["ok", "ok"]);
});

test("watch reloads the configuration on each rescan: a file let back into the snapshot is followed from then on", async () => {
  const root = project({ ...PAPER, "notes.tex": "n\n", "atex.toml": '[snapshot]\nexclude = ["notes.tex"]\n' });
  const run = standIn();
  const builds = () => run.calls.length;
  const c = cli(root, run);
  const stop = new AbortController();
  const done = watchCommand([], true, { ...c.io, cwd: root }, () => 2, stop.signal, 100);
  for (let i = 0; i < 50 && builds() < 1; i++) await Bun.sleep(20);
  await Bun.sleep(300);
  appendFileSync(join(root, "notes.tex"), "excluded edit\n");
  await Bun.sleep(400);
  expect(builds()).toBe(1);
  writeFileSync(join(root, "atex.toml"), "");
  await Bun.sleep(400);
  expect(builds()).toBe(2);
  appendFileSync(join(root, "notes.tex"), "followed edit\n");
  await Bun.sleep(400);
  expect(builds()).toBe(3);
  stop.abort();
  expect(await done).toBe(0);
});

test("watch ignores its own PDF even when an ignore rule re-includes it, and retries a build deferred by a held project lock", async () => {
  const root = project({ ...PAPER, ".atexignore": "!paper.pdf\n" });
  const run = standIn();
  const c = cli(root, run);
  const release = lock(root)!;
  const stop = new AbortController();
  const done = watchCommand([], true, { ...c.io, cwd: root }, () => 2, stop.signal, 100);
  await Bun.sleep(300);
  expect(run.calls.length).toBe(0);
  expect(c.err.join("")).toContain("another atex build of this project is running");
  release();
  for (let i = 0; i < 100 && run.calls.length < 1; i++) await Bun.sleep(20);
  expect(run.calls.length).toBe(1);
  await Bun.sleep(600); // the PDF it wrote is in the snapshot now, but not in the watch signature
  expect(run.calls.length).toBe(1);
  stop.abort();
  expect(await done).toBe(0);
});
