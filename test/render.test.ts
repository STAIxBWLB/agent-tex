import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { main, type Io } from "../src/cli.ts";
import { compareArgv, compareText, pagesOf, similarity } from "../src/compare.ts";
import type { Runner } from "../src/executor/docker.ts";
import { parsePages, RestoreError, writeRender } from "../src/render.ts";
import { allowedOutputs, readOutput, readTar, sha256, tar, type Job } from "../src/protocol.ts";
import { DOC, env, project } from "./helpers.ts";

const enc = new TextEncoder();
const PNG = enc.encode("\x89PNG fake");

test("--pages accepts N and N-M up to 20 pages", () => {
  expect(parsePages("3")).toEqual({ first: 3, last: 3 });
  expect(parsePages("1-20")).toEqual({ first: 1, last: 20 });
  for (const bad of ["0", "3-1", "1-21", "a", "-2", "1-", "1--3"]) expect(parsePages(bad)).toBeNull();
});

test("the allow-list carries only the asked-for render pages and the sheet", () => {
  const job: Job = { v: 1, main: "paper.tex", engine: "pdflatex", variants: [], dateEpoch: 0, shellEscape: "restricted", latexmkrc: false, fresh: false, render: { first: 2, last: 3, dpi: 110, sheet: true } };
  const names = [...allowedOutputs(job).keys()].filter(n => n.startsWith("render/"));
  expect(names).toEqual(["render/paper-2.png", "render/paper-3.png", "render/paper-sheet.png"]);
  expect([...allowedOutputs({ v: 1, mode: "compare" }).keys()]).toEqual(["compare/a.txt", "compare/b.txt"]);
});

test("writeRender clears earlier PNGs only in its own directory", () => {
  const dir = project({ "old.png": "x", "keep.txt": "y" });
  const r = writeRender(new Map([["render/paper-2.png", PNG], ["render/paper-10.png", PNG], ["render/paper-sheet.png", PNG]]), dir, true);
  expect(r.pages.map(p => p.page)).toEqual([2, 10]);
  expect(r.sheet).toBe(join(dir, "paper-sheet.png"));
  expect(readdirSync(dir).sort()).toEqual(["keep.txt", "paper-10.png", "paper-2.png", "paper-sheet.png"]);
});

function renderRunner(): Runner & { job?: Job } {
  const run: Runner & { job?: Job } = async (_argv, input) => {
    const parts: Uint8Array[] = [];
    await input(async c => { parts.push(c); });
    const job = JSON.parse(new TextDecoder().decode(readTar(Buffer.concat(parts), () => Infinity).get(".atex/job.json")!)) as Job;
    run.job = job;
    const pdf = enc.encode("%PDF-1.5 r");
    const result = { v: 1, status: "ok", steps: [{ name: "latexmk", exitCode: 0, seconds: 1, upToDate: false }], outputs: [{ variant: "default", path: "out/paper.pdf", sha256: await sha256(pdf), pages: 2 }], omitted: [] };
    return { code: 0, stdout: tar([["result.json", enc.encode(JSON.stringify(result))], ["out/paper.pdf", pdf], ["render/paper-1.png", PNG], ["render/paper-2.png", PNG]]) };
  };
  return run;
}

function cli(root: string, run?: Runner) {
  const out: string[] = [];
  const err: string[] = [];
  const io: Io = { out: t => { out.push(t); }, err: t => { err.push(t); }, exec: async () => ({ code: 1, stdout: "", stderr: "" }), run, cli: "docker", cwd: root, env: env(root) };
  return { io, out, err };
}

test("AC5: atex render writes PNGs outside the project folder by default and returns their paths", async () => {
  const root = project({ "paper.tex": DOC });
  const run = renderRunner();
  const c = cli(root, run);
  expect(await main(["render", "--pages", "1-3", "--dpi", "90", "--json"], c.io)).toBe(0);
  expect(run.job?.render).toEqual({ first: 1, last: 3, dpi: 90, sheet: false });
  const report = JSON.parse(c.out.join(""));
  expect(report.pages.map((p: { page: number }) => p.page)).toEqual([1, 2]);
  for (const p of report.pages as { path: string }[]) {
    expect(p.path.startsWith(root + "/")).toBe(false);
    expect(readFileSync(p.path)).toEqual(Buffer.from(PNG));
  }
  expect(readdirSync(root).filter(n => n.endsWith(".png"))).toEqual([]);

  const out = cli(root, renderRunner());
  expect(await main(["render", "--out", "pages", "--json"], out.io)).toBe(0);
  expect(existsSync(join(root, "pages", "paper-1.png"))).toBe(true);
});

test("atex render and compare refuse bad flags with exit 2", async () => {
  const root = project({ "paper.tex": DOC });
  for (const args of [["render", "--pages", "1-40"], ["render", "--dpi", "1000"], ["render", "--bogus"], ["compare", "a.pdf"], ["compare", "a.pdf", "b.pdf", "--threshold", "2"]]) {
    expect(await main(args, cli(root).io)).toBe(2);
  }
  writeFileSync(join(root, "a.pdf"), "not a pdf");
  const c = cli(root);
  expect(await main(["compare", "a.pdf", "a.pdf"], c.io)).toBe(2);
  expect(c.err.join("")).toContain("is not a PDF");
});

test("AC6 (unit): identical text is no change; one edited sentence flags its page", () => {
  const a = "Intro text on page one.\fA second page with a sentence.\fThird page.\f";
  expect(pagesOf(a)).toHaveLength(3);
  expect(compareText({ path: "a", text: a }, { path: "b", text: a }, 0.99)).toMatchObject({ status: "same", changed: [], failed: false });
  const b = a.replace("with a sentence", "with an edited sentence");
  const r = compareText({ path: "a", text: a }, { path: "b", text: b }, 0.99);
  expect(r).toMatchObject({ status: "changed", changed: [2], failed: true });
  expect(r.pages[0]!.similarity).toBe(1);
  expect(compareText({ path: "a", text: a }, { path: "b", text: b }, null).failed).toBe(false);
  expect(compareText({ path: "a", text: a }, { path: "b", text: "Intro text on page one.\f" }, 0).failed).toBe(true);
  expect(similarity("", "")).toBe(1);
  expect(similarity("a b c d", "a b x d")).toBe(0.75);
});

test("compare runs on a throwaway tmpfs, never a project cache volume", async () => {
  const argv = compareArgv("docker", { cpus: 2, memory: "4g", pids: 512 }, "img");
  expect(argv).toContain("type=tmpfs,dst=/work,tmpfs-mode=1777,tmpfs-size=1073741824");
  expect(argv.some(a => a.includes("type=volume"))).toBe(false);
  expect(argv).toContain("--network");

  const root = project({});
  writeFileSync(join(root, "a.pdf"), "%PDF-1.5 a");
  writeFileSync(join(root, "b.pdf"), "%PDF-1.5 b");
  const run: Runner = async (_argv, input) => {
    const parts: Uint8Array[] = [];
    await input(async c => { parts.push(c); });
    const sent = readTar(Buffer.concat(parts), () => Infinity);
    expect([...sent.keys()]).toEqual([".atex/job.json", "cmp/a.pdf", "cmp/b.pdf"]);
    const result = { v: 1, status: "ok", steps: [{ name: "pdftotext:a", exitCode: 0, seconds: 0, upToDate: false }, { name: "pdftotext:b", exitCode: 0, seconds: 0, upToDate: false }], outputs: [], omitted: [] };
    return { code: 0, stdout: tar([["result.json", enc.encode(JSON.stringify(result))], ["compare/a.txt", enc.encode("one\ftwo\f")], ["compare/b.txt", enc.encode("one\ftwo changed\f")]]) };
  };
  const c = cli(root, run);
  expect(await main(["compare", "a.pdf", "b.pdf", "--threshold", "0.9", "--json"], c.io)).toBe(1);
  expect(JSON.parse(c.out.join(""))).toMatchObject({ changed: [2], a: { pages: 2 }, b: { pages: 2 } });
});

test("a compare reply with a PDF or a build file is refused", async () => {
  const result = { v: 1, status: "ok", steps: [{ name: "pdftotext:a", exitCode: 0, seconds: 0, upToDate: false }], outputs: [], omitted: [] };
  const reply = tar([["result.json", enc.encode(JSON.stringify(result))], ["out/a.pdf", enc.encode("%PDF")]]);
  await expect(readOutput(reply, { v: 1, mode: "compare" })).rejects.toThrow("not an expected output");
});

function partialRunner(entries: [string, Uint8Array][], omitted: object[] = []): Runner {
  return async (_argv, input) => {
    await input(async () => {});
    const pdf = enc.encode("%PDF-1.5 r");
    const result = { v: 1, status: "ok", steps: [{ name: "latexmk", exitCode: 0, seconds: 1, upToDate: false }], outputs: [{ variant: "default", path: "out/paper.pdf", sha256: await sha256(pdf), pages: 2 }], omitted };
    return { code: 0, stdout: tar([["result.json", enc.encode(JSON.stringify(result))], ["out/paper.pdf", pdf], ...entries]) };
  };
}

test("AC5: an incomplete render writes nothing and keeps the previous PNGs", async () => {
  const root = project({ "paper.tex": DOC });
  const first = cli(root, renderRunner());
  expect(await main(["render", "--json"], first.io)).toBe(0);
  const dir = JSON.parse(first.out.join("")).dir as string;
  const before = readdirSync(dir).sort();

  const missingPage = cli(root, partialRunner([["render/paper-1.png", PNG]]));
  expect(await main(["render", "--pages", "1-2", "--json"], missingPage.io)).toBe(3);
  expect(missingPage.err.join("")).toContain("missing render/paper-2.png");
  const missingSheet = cli(root, partialRunner([["render/paper-1.png", PNG], ["render/paper-2.png", PNG]]));
  expect(await main(["render", "--pages", "1-2", "--sheet", "--json"], missingSheet.io)).toBe(3);
  const over = cli(root, partialRunner([["render/paper-1.png", PNG]], [{ path: "render/paper-2.png", bytes: 40 << 20, cap: 32 << 20, next: "render fewer pages or use a lower --dpi" }]));
  expect(await main(["render", "--pages", "1-2", "--json"], over.io)).toBe(1);
  expect(over.err.join("")).toContain("lower --dpi");
  const beyond = cli(root, partialRunner([]));
  expect(await main(["render", "--pages", "5-6", "--json"], beyond.io)).toBe(1);
  expect(readdirSync(dir).sort()).toEqual(before);
});

test("AC6: compare never reads a missing text as an unchanged page, and names the side that failed", async () => {
  const root = project({});
  writeFileSync(join(root, "a.pdf"), "%PDF-1.5 a");
  writeFileSync(join(root, "b.pdf"), "%PDF-1.5 b");
  const reply = (status: string, steps: [string, number][], entries: [string, string][], omitted: object[] = []): Runner => async (_argv, input) => {
    await input(async () => {});
    const result = { v: 1, status, steps: steps.map(([name, exitCode]) => ({ name, exitCode, seconds: 0, upToDate: false })), outputs: [], omitted };
    return { code: status === "ok" ? 0 : 1, stdout: tar([["result.json", enc.encode(JSON.stringify(result))], ...entries.map(([n, t]) => [n, enc.encode(t)] as [string, Uint8Array])]) };
  };
  const missing = cli(root, reply("ok", [["pdftotext:a", 0], ["pdftotext:b", 0]], [["compare/a.txt", "x"]]));
  expect(await main(["compare", "a.pdf", "b.pdf", "--json"], missing.io)).toBe(3);
  expect(missing.err.join("")).toContain("compare/b.txt is missing");
  const bad = cli(root, reply("failed", [["pdftotext:a", 0], ["pdftotext:b", 1]], []));
  expect(await main(["compare", "a.pdf", "b.pdf", "--json"], bad.io)).toBe(1);
  expect(bad.err.join("")).toContain(`could not read ${join(root, "b.pdf")}`);
  const over = cli(root, reply("failed", [["pdftotext:a", 0], ["pdftotext:b", 0]], [], [{ path: "compare/b.txt", bytes: 9, cap: 1, next: "x" }]));
  expect(await main(["compare", "a.pdf", "b.pdf", "--json"], over.io)).toBe(1);
  expect(over.err.join("")).toContain(`text of ${join(root, "b.pdf")}`);
  // A complete ok tar from a process that exited 1 is refused, as build refuses it.
  const okTexts = reply("ok", [["pdftotext:a", 0], ["pdftotext:b", 0]], [["compare/a.txt", "x"], ["compare/b.txt", "x"]]);
  const split = cli(root, async (argv, input) => ({ ...(await okTexts(argv, input)), code: 1 }));
  expect(await main(["compare", "a.pdf", "b.pdf", "--json"], split.io)).toBe(3);
  expect(split.err.join("")).toContain("disagrees with result.json status ok");
});

test("compare refuses a FIFO without blocking on its open", async () => {
  const root = project({});
  writeFileSync(join(root, "b.pdf"), "%PDF-1.5 b");
  expect(Bun.spawnSync(["mkfifo", join(root, "a.pdf")]).exitCode).toBe(0);
  const c = cli(root, async () => { throw new Error("the container must not start"); });
  expect(await main(["compare", "a.pdf", "b.pdf", "--json"], c.io)).toBe(2);
  expect(c.err.join("")).toContain("is not a regular file");
});

test("AC5: a placement failure puts every earlier file back; an unknown page count writes nothing", async () => {
  const dir = project({ "paper-1.png": "old1" });
  // A directory at the second destination makes its rename fail after the first file was placed.
  mkdirSync(join(dir, "paper-2.png", "x"), { recursive: true });
  expect(() => writeRender(new Map([["render/paper-1.png", PNG], ["render/paper-2.png", PNG]]), dir, false)).toThrow();
  expect(readFileSync(join(dir, "paper-1.png"), "utf8")).toBe("old1");
  expect(readdirSync(dir).sort()).toEqual(["paper-1.png", "paper-2.png"]);

  const root = project({ "paper.tex": DOC });
  const unknown: Runner = async (_argv, input) => {
    await input(async () => {});
    const pdf = enc.encode("%PDF-1.5 r");
    const result = { v: 1, status: "ok", steps: [{ name: "latexmk", exitCode: 0, seconds: 1, upToDate: false }], outputs: [{ variant: "default", path: "out/paper.pdf", sha256: await sha256(pdf), pages: null }], omitted: [] };
    return { code: 0, stdout: tar([["result.json", enc.encode(JSON.stringify(result))], ["out/paper.pdf", pdf], ["render/paper-1.png", PNG]]) };
  };
  const c = cli(root, unknown);
  expect(await main(["render", "--out", "pages", "--json"], c.io)).toBe(3);
  expect(existsSync(join(root, "pages"))).toBe(false);
});

test("AC6: thresholds use the exact similarity; a changed page never displays as 1", () => {
  const long = Array.from({ length: 30000 }, (_, i) => `w${i}`).join(" ");
  const edited = long.replace("w15000", "x");
  const r = compareText({ path: "a", text: long }, { path: "b", text: edited }, 0.99999);
  expect(r.pages[0]!.similarity).toBeLessThan(1);
  expect(r).toMatchObject({ status: "changed", changed: [1], failed: true });
  expect(compareText({ path: "a", text: long }, { path: "b", text: edited }, 0.9999).failed).toBe(false);
});

test("AC5: an image that cannot be put back is kept and named, never deleted", () => {
  const dir = project({ "paper-1.png": "old1" });
  mkdirSync(join(dir, "paper-2.png", "x"), { recursive: true });
  // Fail only the restore of the saved original.
  const rename = (from: string, to: string) => { if (from.includes("/old/")) throw new Error("EIO"); renameSync(from, to); };
  let error: unknown;
  try { writeRender(new Map([["render/paper-1.png", PNG], ["render/paper-2.png", PNG]]), dir, false, rename); } catch (e) { error = e; }
  expect(error).toBeInstanceOf(RestoreError);
  const kept = (error as RestoreError).kept;
  expect((error as RestoreError).files).toEqual(["paper-1.png"]);
  expect(readFileSync(join(kept, "paper-1.png"), "utf8")).toBe("old1");
});

test("a stale .png directory in the default render directory does not fail a published render", () => {
  const dir = project({ "paper-9.png": "stale" });
  mkdirSync(join(dir, "old-2.png", "x"), { recursive: true });
  const report = writeRender(new Map([["render/paper-1.png", PNG]]), dir, true);
  expect(report.pages.map(p => p.page)).toEqual([1]);
  expect(existsSync(join(dir, "paper-9.png"))).toBe(false);
  expect(existsSync(join(dir, "paper-1.png"))).toBe(true);
});
