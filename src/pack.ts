// atex pack (issue #11): build, collect the project files the build read plus the generated .bbl, verify that the bundle
// builds alone on a throwaway /work to the same pages and text, then write it as a .tar.gz. Paths are relative to the
// main file's folder, since arXiv builds from the submission root.
import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, posix, resolve } from "node:path";
import { gzipSync } from "node:zlib";
import { build, fail, type AfterBuild, type BuildIo } from "./build.ts";
import { comparePdfs, runThrowaway } from "./compare.ts";
import { ConfigError, loadConfig } from "./config.ts";
import { exec } from "./env.ts";
import { ExecutorError, localExecutor, selectExecutor, type Executor } from "./executor/select.ts";
import { renderPack } from "./output.ts";
import { ARXIV, TARGETS, type Target } from "./pack/targets/arxiv.ts";
import { ProtocolError, readOutput, tar, type Job } from "./protocol.ts";
import { readEntry, scan, SnapshotError } from "./snapshot.ts";

export type PackWarningCode = "texlive-year" | "bbl-format" | "shell-escape" | "hidden-path" | "file-name";
export interface PackWarning { code: PackWarningCode; message: string }
export interface PackReport { v: 1; status: "ok"; target: string; out: string; files: string[]; bytes: number; pages: number; warnings: PackWarning[] }

const WORK_SRC = "/work/src";
const dec = new TextDecoder();

/**
 * The bundle from a recorder file: snapshot files the build read and did not write, relative to the main file's folder.
 * `outside` lists project files read from above that folder; `bbl` says whether the build read `<base>.bbl`.
 */
export function collect(fls: string, mainDir: string, base: string, snapshot: Set<string>): { files: string[]; outside: string[]; bbl: boolean } {
  const inputs = new Set<string>();
  const outputs = new Set<string>();
  let pwd = posix.join(WORK_SRC, mainDir);
  for (const line of fls.split("\n")) {
    if (line.startsWith("PWD ")) { pwd = line.slice(4).trim(); continue; }
    const m = /^(INPUT|OUTPUT) (.+)$/.exec(line.trimEnd());
    if (!m) continue;
    const abs = posix.resolve(pwd, m[2]!);
    if (!abs.startsWith(`${WORK_SRC}/`)) continue; // the TeX tree and [snapshot] extra
    (m[1] === "INPUT" ? inputs : outputs).add(abs.slice(WORK_SRC.length + 1));
  }
  const files: string[] = [];
  const outside: string[] = [];
  for (const rel of inputs) {
    if (outputs.has(rel) || !snapshot.has(rel)) continue;
    const inBundle = mainDir ? posix.relative(mainDir, rel) : rel;
    if (inBundle.startsWith("../")) outside.push(rel);
    else files.push(inBundle);
  }
  return { files: files.sort(), outside: outside.sort(), bbl: inputs.has(posix.join(mainDir, `${base}.bbl`)) };
}

/** What the target may reject, from the build log, the .bbl, the recorder file and the bundle names. */
export function packWarnings(target: Target, input: { log: string; bbl: string | null; fls: string; files: string[]; shellEscape: string }): PackWarning[] {
  const out: PackWarning[] = [];
  const [preferred] = target.texLive;
  const year = Number(/\(TeX Live (\d{4})\)/.exec(input.log)?.[1]);
  if (year && !(target.texLive as readonly number[]).includes(year)) {
    out.push({ code: "texlive-year", message: `the image is TeX Live ${year}; ${target.name} builds with TeX Live ${target.texLive.join(" or ")} (default ${preferred}), whose packages may differ` });
  }
  const format = input.bbl === null ? undefined : /biblatex bbl format version (\S+)/.exec(input.bbl)?.[1];
  const accepted = target.bblFormats[preferred] ?? [];
  if (format && !accepted.includes(format)) {
    out.push({ code: "bbl-format", message: `the .bbl has biblatex format ${format}; ${target.name}'s default TeX Live ${preferred} accepts ${accepted.join(", ")}` });
  }
  const read = input.fls.split("\n").filter(line => line.startsWith("INPUT "));
  const packages = target.shellEscapePackages.filter(p => read.some(line => line.trimEnd().endsWith(`/${p}.sty`)));
  if (packages.length || input.shellEscape === "unrestricted") {
    out.push({ code: "shell-escape", message: `${target.name} runs no shell escape${packages.length ? `, which ${packages.join(", ")} needs` : ", and atex.toml sets shellEscape = \"unrestricted\""}` });
  }
  const hidden = input.files.filter(f => f.split("/").some(part => part.startsWith(".")));
  if (hidden.length) out.push({ code: "hidden-path", message: `${target.name} deletes files and folders whose name starts with a period: ${hidden.join(", ")}` });
  const names = input.files.filter(f => /[^!-~]/.test(f));
  if (names.length) out.push({ code: "file-name", message: `these names have spaces or non-ASCII characters: ${names.join(", ")}` });
  return out;
}

export async function packCommand(args: string[], json: boolean, io: BuildIo & { cwd: string; env?: Record<string, string | undefined> }, usage: (message: string) => number): Promise<number> {
  let dir: string | undefined;
  let out: string | undefined;
  let main: string | undefined;
  let executorName: string | undefined;
  let targetName = ARXIV.name as string;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    const value = args[i + 1] !== undefined && !args[i + 1]!.startsWith("-") ? args[i + 1] : undefined;
    if (arg === "--out" && value) { out = value; i++; }
    else if (arg === "--main" && value) { main = value; i++; }
    else if (arg === "--executor" && value) { executorName = value; i++; }
    else if (arg === "--target" && value) { targetName = value; i++; }
    else if (!arg.startsWith("-") && dir === undefined) dir = arg;
    else return usage(`unknown or incomplete argument: ${arg}`);
  }
  const target = TARGETS[targetName];
  if (!target) return usage(`unknown target ${targetName}; atex pack knows ${Object.keys(TARGETS).join(", ")}`);
  if (!out) return usage("atex pack needs --out FILE.tar.gz; it writes nothing into the project by default");
  const tio: BuildIo = { ...io, tool: "atex pack", json };
  const cwd = resolve(io.cwd, dir ?? ".");
  const dest = resolve(io.cwd, out);
  if (existsSync(dest) && !lstatSync(dest).isFile()) return fail(tio, 2, `${dest} exists and is not a regular file`, "choose another --out");
  let executor: Executor;
  try {
    const cfg = loadConfig({ cwd, main, env: io.env });
    if (cfg.variants.length) return fail(tio, 2, "atex pack builds the plain main file, and this project lists [[variants]]", "pack a copy of the project without [[variants]] in atex.toml");
    executor = io.cli ? localExecutor(io.cli) : await selectExecutor(executorName, cfg, io.env ?? process.env, io.exec ?? exec);
  } catch (error) {
    if (error instanceof ConfigError) return fail(tio, 2, error.message, error.next);
    if (error instanceof ExecutorError) return fail(tio, 3, error.message, "atex executor check");
    throw error;
  }
  // As for atex compare: Apple container has no tmpfs /work in the argv atex uses, and the verification needs a throwaway one.
  if (executor.kind === "container") return fail(tio, 3, "atex pack verifies the bundle on a throwaway /work, which the Apple container executor does not support yet", "pass --executor docker (or podman, nerdctl, or an SSH executor)");
  return build({ cwd, main, executor: executorName, json, env: io.env, job: { bbl: true }, after: ctx => finish(ctx, target, dest, executor, tio) }, tio);
}

async function finish(ctx: AfterBuild, target: Target, dest: string, executor: Executor, tio: BuildIo): Promise<number> {
  const { cfg, last, files } = ctx;
  if (!ctx.ok) return fail(tio, 1, "the build failed; no archive was written", `atex log shows the errors; the full log is ${join(last, "log")}`);
  const base = basename(cfg.main, ".tex");
  const mainDir = posix.dirname(cfg.main) === "." ? "" : posix.dirname(cfg.main);
  const flsBytes = files.get(`deps/${base}.fls`);
  if (!flsBytes) return fail(tio, 3, "the build returned no recorder file, so the files it read are unknown", "atex env check; report it with the image version");
  const fls = dec.decode(flsBytes);
  const bundle = new Map<string, Uint8Array>();
  let picked;
  try {
    const entries = new Map(scan(cfg).entries.filter(e => e.name.startsWith("src/")).map(e => [e.name.slice(4), e]));
    picked = collect(fls, mainDir, base, new Set(entries.keys()));
    if (picked.outside.length) return fail(tio, 1, `the build read files outside ${mainDir}/: ${picked.outside.join(", ")}`, "move them under the main file's folder; arXiv builds from the submission root");
    for (const name of picked.files) bundle.set(name, readEntry(entries.get(mainDir ? `${mainDir}/${name}` : name)!));
  } catch (error) {
    if (error instanceof SnapshotError) return fail(tio, 2, error.message, error.next);
    throw error;
  }
  const bbl = files.get(`bbl/${base}.bbl`);
  if (picked.bbl) {
    if (!bbl) return fail(tio, 3, `the build read ${base}.bbl but the image returned none`, "atex env check; the pinned image must support atex pack");
    bundle.set(`${base}.bbl`, bbl); // the generated one, over any copy in the project
  }
  const names = [...bundle.keys()].sort();
  const warnings = packWarnings(target, { log: ctx.log, bbl: picked.bbl && bbl ? dec.decode(bbl) : null, fls, files: names, shellEscape: cfg.shellEscape });
  const also = warnings.length ? `; also: ${warnings.map(w => w.message).join("; ")}` : "";

  // As the target builds it: the bundle alone, no BibTeX or Biber (the .bbl is used as is), no shell escape, no latexmkrc.
  const job: Job = { v: 1, main: `${base}.tex`, engine: cfg.engine, variants: [], dateEpoch: cfg.dateEpoch, shellEscape: "restricted", latexmkrc: false, fresh: true, bibtex: false };
  const verifyLog = join(last, "pack-verify.log");
  const refused = (error: ProtocolError) => fail(tio, 3, `rejected the verification output: ${error.message}`, "atex env check; report it if the pinned image is in place");
  let output;
  try {
    const res = await runThrowaway(job, names.map(n => [`src/${n}`, bundle.get(n)!]), executor, cfg.limits, tio);
    if (res.code === 2) return fail(tio, 3, "the image refused the verification build", "atex env check; the pinned image and this atex release must match");
    if (res.code !== 0 && (res.code !== 1 || res.stdout.length === 0)) return fail(tio, 3, `${executor.name} could not run the verification container (exit ${res.code})`, "atex env check");
    output = await readOutput(res.stdout, job);
    if ((res.code === 0) !== (output.result.status === "ok")) return refused(new ProtocolError(`exit status ${res.code} disagrees with result.json status ${output.result.status}`));
  } catch (error) {
    if (error instanceof ProtocolError) return refused(error);
    throw error;
  }
  try { writeFileSync(verifyLog, output.log); }
  catch (error) { return fail(tio, 3, `could not write ${verifyLog} (${(error as NodeJS.ErrnoException).code})`, `check that ${cfg.stateDir} is writable, or set XDG_STATE_HOME`); }
  if (output.result.status !== "ok") {
    return fail(tio, 1, `the bundle does not build on its own (no BibTeX or Biber, no shell escape, no latexmkrc); no archive was written`, `read ${verifyLog} for the first error${also}`);
  }
  const report = await comparePdfs([cfg.outputs[0]!, "the bundle"], [files.get(`out/${base}.pdf`)!, output.pdfs.get(base)!], null, executor, cfg.limits, tio);
  if (typeof report === "number") return report;
  if (report.status !== "same") {
    const pages = report.changed.slice(0, 20).join(", ");
    return fail(tio, 1, `the bundle builds to a different document (${report.a.pages} pages, the bundle ${report.b.pages}${pages ? `; text differs on pages ${pages}` : ""}); no archive was written`, `read ${verifyLog}${also}`);
  }

  const archive = gzipSync(tar(names.map(n => [n, bundle.get(n)!])));
  const temp = join(dirname(dest), `.${basename(dest)}.atex-${randomUUID()}`);
  try {
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(temp, archive, { flag: "wx" });
    renameSync(temp, dest);
  } catch (error) {
    rmSync(temp, { force: true });
    return fail(tio, 3, `could not write ${dest} (${(error as NodeJS.ErrnoException).code})`, `check that ${dirname(dest)} is writable and has space`);
  }
  const value: PackReport = { v: 1, status: "ok", target: target.name, out: dest, files: names, bytes: archive.length, pages: report.a.pages, warnings };
  tio.out(tio.json ? `${JSON.stringify(value)}\n` : renderPack(value, tio.stdout ?? {}));
  return 0;
}
