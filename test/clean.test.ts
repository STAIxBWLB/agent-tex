import { expect, test } from "bun:test";
import { cpSync, existsSync, readdirSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { main, type Io } from "../src/cli.ts";
import { listIntermediates } from "../src/clean.ts";
import { env, project } from "./helpers.ts";

const POLLUTED = join(import.meta.dir, "fixtures", "adopt", "polluted");
const INTERMEDIATES = ["paper.aux", "paper.blg", "paper.fdb_latexmk", "paper.fls", "paper.log", "paper.out", "paper.synctex.gz", "sub/notes.toc"];

function copy(): string {
  const root = project({});
  cpSync(POLLUTED, root, { recursive: true });
  return root;
}

function cli(cwd: string) {
  const out: string[] = [];
  const err: string[] = [];
  const io: Io = { out: t => { out.push(t); }, err: t => { err.push(t); }, exec: async () => ({ code: 1, stdout: "", stderr: "" }), cwd, env: env(cwd) };
  return { io, out, err };
}

const files = (dir: string) => readdirSync(dir, { recursive: true, withFileTypes: true }).filter(e => !e.isDirectory()).map(e => join(e.parentPath, e.name).slice(dir.length + 1)).sort();

test("AC4: without --confirm nothing is deleted; the preview lists intermediates by the snapshot patterns and a fingerprint", async () => {
  const root = copy();
  const before = files(root);
  const run = cli(root);
  expect(await main(["clean", "--json"], run.io)).toBe(0);
  const report = JSON.parse(run.out.join(""));
  expect(report.entries.map((e: { path: string }) => e.path)).toEqual(INTERMEDIATES);
  expect(report.fingerprint).toMatch(/^[0-9a-f]{16}$/);
  expect(files(root)).toEqual(before);
  const human = cli(root);
  await main(["clean", "--color=never"], human.io);
  expect(human.out.join("")).toContain(`atex clean . --confirm ${report.fingerprint}`);
});

test("AC4: a stale fingerprint is refused (exit 2) and deletes nothing", async () => {
  const root = copy();
  const fp = listIntermediates(root).fingerprint;
  writeFileSync(join(root, "late.aux"), "added after the preview");
  const before = files(root);
  const run = cli(root);
  expect(await main(["clean", ".", "--confirm", fp, "--json"], run.io)).toBe(2);
  expect(run.err.join("")).toContain("does not match");
  expect(files(root)).toEqual(before);

  // A changed mtime also changes the fingerprint.
  const fp2 = listIntermediates(root).fingerprint;
  utimesSync(join(root, "paper.aux"), new Date(2000, 1, 1), new Date(2000, 1, 1));
  expect(await main(["clean", ".", "--confirm", fp2], cli(root).io)).toBe(2);
});

test("AC4: the current fingerprint deletes exactly the listed files; PDFs, .bbl and sources stay", async () => {
  const root = copy();
  const fp = listIntermediates(root).fingerprint;
  const run = cli(root);
  expect(await main(["clean", ".", "--confirm", fp, "--json"], run.io)).toBe(0);
  expect(JSON.parse(run.out.join("")).deleted).toEqual(INTERMEDIATES);
  expect(files(root)).toEqual(["paper.bbl", "paper.pdf", "paper.tex"]);
});

test("clean never follows or deletes a symlink, and skips .git", async () => {
  const outside = project({ "keep.aux": "outside" });
  const root = project({ "paper.tex": "x", ".git/index.aux": "git", "a.aux": "a" });
  symlinkSync(join(outside, "keep.aux"), join(root, "link.aux"));
  symlinkSync(outside, join(root, "linkdir"));
  const list = listIntermediates(root);
  expect(list.entries.map(e => e.path)).toEqual(["a.aux"]);
  expect(await main(["clean", "--confirm", list.fingerprint], cli(root).io)).toBe(0);
  expect(existsSync(join(outside, "keep.aux"))).toBe(true);
  expect(existsSync(join(root, "link.aux"))).toBe(true);
  expect(existsSync(join(root, ".git/index.aux"))).toBe(true);
});

test("clean refuses a missing folder and bad flags", async () => {
  const root = project({});
  expect(await main(["clean", "nope"], cli(root).io)).toBe(2);
  expect(await main(["clean", "--confirm"], cli(root).io)).toBe(2);
});
