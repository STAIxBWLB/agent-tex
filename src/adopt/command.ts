// atex adopt [DIR] [--apply [--confirm FINGERPRINT]] (issue #8): scan, report and propose; --apply writes atex.toml and
// nothing else. --confirm (issue #9) applies only the proposal that was previewed.
import { createHash } from "node:crypto";
import { existsSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join, posix, resolve } from "node:path";
import { projectId } from "../build.ts";
import { readBounded } from "../config.ts";
import { renderAdopt, renderError, type OutputStream } from "../output.ts";
import { propose, type Proposal } from "./propose.ts";
import { listFiles, scanProject, unusedFiles, type ScanReport } from "./scan.ts";

export interface AdoptIo { out: (text: string) => void; err: (text: string) => void; cwd?: string; env?: Record<string, string | undefined>; stdout?: OutputStream; stderr?: OutputStream }

export interface AdoptReport {
  v: 1;
  status: "preview" | "applied" | "kept";
  dir: string;
  scan: ScanReport;
  proposal: Proposal | null;
  /** Names the proposal; --apply --confirm refuses another one. null without a proposal. */
  fingerprint: string | null;
  /** Project files the last atex build of this folder never read; null before the first build. */
  unused: string[] | null;
  next: string[];
}

const shell = (s: string) => (/^[A-Za-z0-9_./=-]+$/.test(s) ? s : `'${s.replace(/'/g, "'\\''")}'`);

export function adoptReport(dir: string, scan: ScanReport, proposal: Proposal | null, status: AdoptReport["status"], unused: string[] | null): AdoptReport {
  const next: string[] = [];
  const d = shell(dir);
  if (status === "preview" && proposal) next.push(`atex adopt ${d} --apply`);
  if (proposal) {
    next.push(`cd ${d} && atex build --out atex-build`);
    const base = posix.basename(proposal.main, ".tex");
    const reference = scan.pdfs.find(p => posix.basename(p) === `${base}.pdf`) ?? scan.pdfs[0];
    // The new build goes to atex-build/ so it never replaces the earlier PDF it is compared with.
    if (reference) next.push(`cd ${d} && atex compare ${shell(reference)} atex-build/${base}.pdf`);
  }
  if (scan.intermediates.length) next.push(`atex clean ${d}`);
  return { v: 1, status, dir, scan, proposal, fingerprint: proposal && createHash("sha256").update(proposal.toml).digest("hex").slice(0, 16), unused, next };
}

function lastFls(dir: string, env: Record<string, string | undefined>): string | null {
  const state = join(env.XDG_STATE_HOME || join(process.env.HOME ?? "", ".local", "state"), "atex", "projects", projectId(dir), "last");
  if (!existsSync(state)) return null;
  const fls = readdirSync(state).filter(f => f.endsWith(".fls"));
  if (!fls.length) return null;
  return fls.map(f => { try { return readBounded(join(state, f), 16 << 20, f); } catch { return ""; } }).join("\n");
}

export function adoptCommand(args: string[], json: boolean, io: AdoptIo, usage: (message: string) => number): number {
  let target: string | undefined;
  let apply = false;
  let confirm: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--apply") apply = true;
    else if (arg === "--confirm" && args[i + 1] !== undefined && !args[i + 1]!.startsWith("-")) confirm = args[++i];
    else if (!arg.startsWith("-") && target === undefined) target = arg;
    else return usage(`unknown or incomplete argument: ${arg}`);
  }
  if (confirm !== undefined && !apply) return usage("--confirm goes with --apply");
  const fail = (code: number, what: string, next: string) => {
    io.err(json ? `atex adopt: ${what}\n  next: ${next}\n` : renderError(what, next, io.stderr, "atex adopt"));
    return code;
  };
  const cwd = io.cwd ?? process.cwd();
  const dir = resolve(cwd, target ?? ".");
  if (!existsSync(dir) || !statSync(dir).isDirectory()) return fail(2, `${target ?? dir} is not a directory`, "pass the folder that holds the LaTeX project");
  const scan = scanProject(dir);
  const proposal = propose(scan);
  const fls = lastFls(dir, io.env ?? process.env);
  const unused = fls === null ? null : unusedFiles(scan, fls, listFiles(dir));
  let status: AdoptReport["status"] = "preview";
  const preview = adoptReport(target ?? ".", scan, proposal, status, unused);
  if (apply) {
    if (!proposal) return fail(1, "no main file: no .tex file with \\documentclass and \\begin{document}", "add the main file, or write atex.toml by hand");
    // Recomputed now, so a source edited since the preview changes the fingerprint and nothing is written.
    if (confirm !== undefined && confirm !== preview.fingerprint) {
      return fail(2, `fingerprint ${confirm} does not match the proposal for ${target ?? "."} now (${preview.fingerprint})`, `atex adopt ${target ?? "."}, check the proposal, then confirm the fingerprint it prints`);
    }
    const file = join(dir, "atex.toml");
    if (existsSync(file)) status = "kept";
    else {
      try { writeFileSync(file, proposal.toml, { flag: "wx" }); }
      catch (error) { return fail(3, `could not write ${file} (${(error as NodeJS.ErrnoException).code ?? String(error)})`, "check that the folder is writable"); }
      status = "applied";
    }
  }
  const report = status === "preview" ? preview : adoptReport(target ?? ".", scan, proposal, status, unused);
  io.out(json ? `${JSON.stringify(report)}\n` : renderAdopt(report, io.stdout ?? {}));
  return 0;
}
