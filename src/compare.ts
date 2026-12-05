// atex compare (issue #5): page counts and per-page text similarity of two PDFs. pdftotext runs in the container on a
// throwaway tmpfs /work (no project cache volume); the host compares the text.
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { resolve } from "node:path";
import { fail, type BuildIo } from "./build.ts";
import { ConfigError, userConfig } from "./config.ts";
import { exec } from "./env.ts";
import { dockerArgv, runContainer } from "./executor/docker.ts";
import { ExecutorError, localExecutor, selectExecutor, type Executor } from "./executor/select.ts";
import { IMAGE, imageRef } from "./image.ts";
import { renderCompare } from "./output.ts";
import { padding, ProtocolError, readOutput, TAR_END, tarHeader, type CompareJob } from "./protocol.ts";

const PDF_MAX = 120 << 20;
const LCS_CELLS = 25_000_000;

/** Split pdftotext output into pages (form feed after each page). */
export function pagesOf(text: string): string[] {
  const pages = text.split("\f");
  if (pages.length > 1 && pages[pages.length - 1]!.trim() === "") pages.pop();
  return pages;
}

const words = (page: string) => page.split(/\s+/).filter(Boolean);

/** 2·LCS / (|a| + |b|) over words; 1 for two empty pages. Very long pages fall back to a word-multiset Dice score. */
export function similarity(a: string, b: string): number {
  const x = words(a);
  const y = words(b);
  if (!x.length && !y.length) return 1;
  if (!x.length || !y.length) return 0;
  if (x.length * y.length > LCS_CELLS) {
    const count = new Map<string, number>();
    for (const w of x) count.set(w, (count.get(w) ?? 0) + 1);
    let common = 0;
    for (const w of y) { const c = count.get(w) ?? 0; if (c > 0) { common++; count.set(w, c - 1); } }
    return (2 * common) / (x.length + y.length);
  }
  let prev = new Int32Array(y.length + 1);
  let cur = new Int32Array(y.length + 1);
  for (let i = 1; i <= x.length; i++) {
    for (let j = 1; j <= y.length; j++) cur[j] = x[i - 1] === y[j - 1] ? prev[j - 1]! + 1 : Math.max(prev[j]!, cur[j - 1]!);
    [prev, cur] = [cur, prev];
  }
  return (2 * prev[y.length]!) / (x.length + y.length);
}

export interface CompareReport {
  v: 1;
  status: "same" | "changed";
  a: { path: string; pages: number };
  b: { path: string; pages: number };
  pages: { page: number; similarity: number }[];
  changed: number[];
  threshold: number | null;
  /** True when a threshold is set and the PDFs differ beyond it (exit 1). */
  failed: boolean;
}

export function compareText(a: { path: string; text: string }, b: { path: string; text: string }, threshold: number | null): CompareReport {
  const pa = pagesOf(a.text);
  const pb = pagesOf(b.text);
  const pages: { page: number; similarity: number }[] = [];
  const raw: number[] = [];
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    raw.push(pa[i] === undefined || pb[i] === undefined ? 0 : similarity(pa[i]!, pb[i]!));
    // Rounded down for display, so a changed page never shows as 1; decisions below use the exact value.
    pages.push({ page: i + 1, similarity: Math.floor(raw[i]! * 10000) / 10000 });
  }
  const changed = pages.filter((_, i) => raw[i]! < 1).map(p => p.page);
  const below = threshold !== null && (pa.length !== pb.length || raw.some(v => v < threshold));
  return {
    v: 1, status: changed.length || pa.length !== pb.length ? "changed" : "same",
    a: { path: a.path, pages: pa.length }, b: { path: b.path, pages: pb.length }, pages, changed, threshold, failed: below,
  };
}

function readPdf(path: string): Uint8Array | string {
  let fd: number;
  // Nonblocking, so a FIFO or device fails the regular-file check instead of hanging the open (as config.ts reads).
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK); } catch { return `${path} cannot be opened`; }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) return `${path} is not a regular file`;
    if (st.size > PDF_MAX) return `${path} is over ${PDF_MAX >> 20} MiB`;
    const data = Buffer.alloc(st.size);
    let off = 0;
    for (let n; off < data.length && (n = readSync(fd, data, off, data.length - off, off)) > 0;) off += n;
    if (data.subarray(0, 5).toString("latin1") !== "%PDF-") return `${path} is not a PDF`;
    return data.subarray(0, off);
  } finally { closeSync(fd); }
}

/** The build executor's container flags, with a fresh tmpfs instead of the project's cache volume. */
export function compareArgv(cli: string, limits: Parameters<typeof dockerArgv>[2], image: string): string[] {
  return dockerArgv(cli, "unused", limits, image).map(arg => arg.startsWith("type=volume,") ? "type=tmpfs,dst=/work,tmpfs-mode=1777,tmpfs-size=1073741824" : arg);
}

export async function compareCommand(args: string[], json: boolean, io: BuildIo & { cwd?: string; env?: Record<string, string | undefined> }, usage: (message: string) => number): Promise<number> {
  const paths: string[] = [];
  let threshold: number | null = null;
  let executorName: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--threshold" && args[i + 1] !== undefined) {
      const v = Number(args[++i]);
      if (!/^(0(\.\d+)?|1(\.0+)?)$/.test(args[i]!) || !(v >= 0 && v <= 1)) return usage(`--threshold takes a number from 0 to 1: ${args[i]}`);
      threshold = v;
    } else if (arg === "--executor" && args[i + 1] !== undefined && !args[i + 1]!.startsWith("-")) executorName = args[++i];
    else if (!arg.startsWith("-") && paths.length < 2) paths.push(arg);
    else return usage(`unknown or incomplete argument: ${arg}`);
  }
  if (paths.length !== 2) return usage("atex compare needs two PDF paths");
  const tio = { ...io, tool: "atex compare", json };
  const cwd = io.cwd ?? process.cwd();
  const [a, b] = paths.map(p => resolve(cwd, p)) as [string, string];
  const pdfs: Uint8Array[] = [];
  for (const path of [a, b]) {
    const data = readPdf(path);
    if (typeof data === "string") return fail(tio, 2, data, "pass two PDF files");
    pdfs.push(data);
  }
  let executor: Executor;
  let user;
  try {
    user = userConfig(io.env ?? process.env);
    executor = io.cli ? localExecutor(io.cli) : await selectExecutor(executorName, user, io.env ?? process.env, io.exec ?? exec);
  } catch (error) {
    if (error instanceof ConfigError) return fail(tio, 2, error.message, error.next);
    if (error instanceof ExecutorError) return fail(tio, 3, error.message, "atex executor check");
    throw error;
  }
  // Apple container has no tmpfs mount for /work in the argv atex uses; compare needs a throwaway /work.
  if (executor.kind === "container") return fail(tio, 3, "atex compare does not support the Apple container executor yet", "pass --executor docker (or podman, nerdctl, or an SSH executor)");
  const report = await comparePdfs([a, b], pdfs as [Uint8Array, Uint8Array], threshold, executor, user.limits, tio);
  if (typeof report === "number") return report;
  io.out(json ? `${JSON.stringify(report)}\n` : renderCompare(report, io.stdout ?? {}));
  return report.failed ? 1 : 0;
}

/** Run one job on a throwaway tmpfs /work: the input tar is the job and `entries`, in that order. */
export async function runThrowaway(job: object, entries: [string, Uint8Array][], executor: Executor, limits: Parameters<typeof dockerArgv>[2], io: BuildIo) {
  const all: [string, Uint8Array][] = [[".atex/job.json", new TextEncoder().encode(JSON.stringify(job))], ...entries];
  return (io.run ?? runContainer)(executor.command(compareArgv(executor.cli, limits, imageRef(io.image ?? IMAGE)).slice(1)), async write => {
    for (const [name, data] of all) { for (const h of tarHeader(name, data.length)) await write(h); await write(data); await write(padding(data.length)); }
    await write(TAR_END);
  });
}

/** The compare report of two PDFs, or the exit code after the failure was reported. */
export async function comparePdfs([a, b]: [string, string], pdfs: [Uint8Array, Uint8Array], threshold: number | null, executor: Executor, limits: Parameters<typeof dockerArgv>[2], tio: BuildIo): Promise<CompareReport | number> {
  const job: CompareJob = { v: 1, mode: "compare" };
  let res;
  try {
    res = await runThrowaway(job, [["cmp/a.pdf", pdfs[0]], ["cmp/b.pdf", pdfs[1]]], executor, limits, tio);
  } catch (error) {
    if (error instanceof ProtocolError) return fail(tio, 3, `rejected the container output: ${error.message}`, "atex env check");
    throw error;
  }
  if (res.code === 2) return fail(tio, 3, "the image refused the compare job", "atex env check; the pinned image and this atex release must match");
  if (res.code !== 0 && (res.code !== 1 || res.stdout.length === 0)) return fail(tio, 3, `${executor.name} could not run the container (exit ${res.code})`, "atex env check");
  let output;
  try { output = await readOutput(res.stdout, job); }
  catch (error) {
    if (error instanceof ProtocolError) return fail(tio, 3, `rejected the container output: ${error.message}`, "atex env check");
    throw error;
  }
  if ((res.code === 0) !== (output.result.status === "ok")) {
    return fail(tio, 3, `rejected the container output: exit status ${res.code} disagrees with result.json status ${output.result.status}`, "atex env check; report it with the image version");
  }
  const side = (name: string) => (name.endsWith(":b") || name.endsWith("/b.txt") ? b : a);
  if (output.result.status !== "ok") {
    const step = output.result.steps.find(s => s.exitCode !== 0);
    if (step?.exitCode === 124) return fail(tio, 3, `pdftotext timed out on ${side(step.name)}`, "compare smaller PDFs, or raise [limits] cpus in the user config");
    if (step?.exitCode === 127) return fail(tio, 3, "pdftotext is missing from the image", "atex env check, then atex env pull");
    if (step) return fail(tio, 1, `pdftotext could not read ${side(step.name)} (exit ${step.exitCode})`, "check that the file opens in a PDF viewer; a damaged or encrypted PDF cannot be compared");
    const omitted = output.result.omitted[0];
    if (omitted) return fail(tio, 1, `the text of ${side(omitted.path)} is ${omitted.bytes} bytes, over its ${omitted.cap}-byte cap`, "compare smaller PDFs, or split them");
    return fail(tio, 3, "the container reported a failed compare without a cause", "atex env check; report it with the image version");
  }
  const ta = output.files.get("compare/a.txt");
  const tb = output.files.get("compare/b.txt");
  // An ok result must carry both texts: a missing one would otherwise compare as an empty, unchanged document.
  if (!ta || !tb) return fail(tio, 3, `rejected the container output: compare/${ta ? "b" : "a"}.txt is missing from an ok result`, "atex env check; report it with the image version");
  const dec = new TextDecoder();
  return compareText({ path: a, text: dec.decode(ta) }, { path: b, text: dec.decode(tb) }, threshold);
}
