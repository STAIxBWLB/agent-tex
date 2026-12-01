// atex ares build (issue #10): an ares study's built manuscript to a venue PDF and a renderReceipt v1 for `ares paper render record`.
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { bibKeys } from "../bib.ts";
import { build, fail, lock, projectId, type AfterBuild, type BuildIo } from "../build.ts";
import { analyze, projectReader } from "../check/run.ts";
import { unescape } from "../check/pdf.ts";
import { compareArgv } from "../compare.ts";
import { ConfigError, userConfig } from "../config.ts";
import { exec } from "../env.ts";
import { runContainer } from "../executor/docker.ts";
import { ExecutorError, localExecutor, selectExecutor, type Executor } from "../executor/select.ts";
import { IMAGE, imageRef } from "../image.ts";
import { renderCheck, renderFields } from "../output.ts";
import { padding, ProtocolError, readOutput, TAR_END, tarHeader, type PandocJob } from "../protocol.ts";
import { version } from "../../package.json";
import { ARES_TEMPLATES, citedKeys, droppedSentences, imageTargets, paragraphs, wrap, type AresTemplate } from "./convert.ts";
import { AresError, readAsset, readStudy } from "./inputs.ts";

type AresIo = BuildIo & { cwd?: string; env?: Record<string, string | undefined> };

export interface RenderReceipt {
  v: 1; tool: "atex"; version: string; environment: string; evidenceSha256: string; manuscriptSha256: string; template: string;
  outputs: { name: string; sha256: string; pages: number }[];
  atexReceipt: string;
}

const enc = new TextEncoder();
const dec = new TextDecoder();
const STATE_NEXT = "check that the atex state directory is writable, or set XDG_STATE_HOME";
// What ares paper render record accepts (agent-research src/paper/render.ts).
const RECORD_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const RECORD_MAX = 64 << 20;
// The snapshot's default caps, so figures that pass here also fit the build.
const ASSET_BYTES = 200 << 20;
const ASSET_FILES = 1000;

/** The real path of `path`, resolving the deepest existing ancestor (the rest does not exist yet). */
function canonical(path: string): string {
  const rest: string[] = [];
  let dir = resolve(path);
  while (!existsSync(dir)) { rest.unshift(basename(dir)); dir = dirname(dir); }
  return join(realpathSync(dir), ...rest);
}
const inside = (path: string, root: string) => path === root || path.startsWith(root + sep);
/** The first link under an atex-owned state directory (atex creates none, so one could redirect a write), or null. */
function linkIn(dir: string): string | null {
  if (!existsSync(dir)) return null;
  const hit = readdirSync(dir, { recursive: true, withFileTypes: true }).find(e => e.isSymbolicLink());
  return hit ? join(hit.parentPath, hit.name) : null;
}
const shellQuote = (arg: string) => /^[A-Za-z0-9_./:@%+=,-]+$/.test(arg) ? arg : `'${arg.replace(/'/g, "'\\''")}'`;

/** pandoc in a throwaway container (no project cache), like atex compare. */
async function pandoc(manuscript: Uint8Array, executor: Executor, limits: ReturnType<typeof userConfig>["limits"], io: AresIo): Promise<{ body: string; ast: unknown }> {
  const job: PandocJob = { v: 1, mode: "pandoc" };
  const entries: [string, Uint8Array][] = [[".atex/job.json", enc.encode(JSON.stringify(job))], ["md/manuscript.md", manuscript]];
  let res;
  try {
    res = await (io.run ?? runContainer)(executor.command(compareArgv(executor.cli, limits, imageRef(io.image ?? IMAGE)).slice(1)), async write => {
      for (const [name, data] of entries) { for (const h of tarHeader(name, data.length)) await write(h); await write(data); await write(padding(data.length)); }
      await write(TAR_END);
    });
  } catch (error) {
    if (error instanceof ProtocolError) throw new AresError(`rejected the container output: ${error.message}`, "atex env check", 3);
    throw error;
  }
  if (res.code === 2) throw new AresError("the image refused the pandoc job", "atex env check; atex ares build needs an environment image with the pandoc job", 3);
  if (res.code !== 0 && (res.code !== 1 || res.stdout.length === 0)) throw new AresError(`${executor.name} could not run the container (exit ${res.code})`, "atex env check", 3);
  let output;
  try { output = await readOutput(res.stdout, job); }
  catch (error) {
    if (error instanceof ProtocolError) throw new AresError(`rejected the container output: ${error.message}`, "atex env check", 3);
    throw error;
  }
  if ((res.code === 0) !== (output.result.status === "ok")) throw new AresError(`rejected the container output: exit status ${res.code} disagrees with result.json`, "atex env check; report it with the image version", 3);
  const body = output.files.get("pandoc/body.tex");
  const ast = output.files.get("pandoc/ast.json");
  if (output.result.status !== "ok" || !body || !ast) {
    const step = output.result.steps.find(s => s.exitCode !== 0);
    if (step?.exitCode === 124) throw new AresError("pandoc timed out on paper/build/manuscript.md", "raise [limits] cpus in the user config, or shorten the manuscript", 3);
    if (step?.exitCode === 127) throw new AresError("pandoc is missing from the image", "atex env check, then atex env pull", 3);
    const omitted = output.result.omitted[0];
    if (omitted) throw new AresError(`pandoc's ${omitted.path} is ${omitted.bytes} bytes, over its ${omitted.cap}-byte cap`, "shorten the manuscript or split it");
    if (!step) throw new AresError("the container reported a failed pandoc job without a cause", "atex env check; report it with the image version", 3);
    throw new AresError(`pandoc could not convert paper/build/manuscript.md (${step.name} exit ${step.exitCode})`, "check the manuscript Markdown, then rerun ares paper check and ares paper build");
  }
  try { return { body: dec.decode(body), ast: JSON.parse(dec.decode(ast)) }; }
  catch { throw new AresError("rejected the container output: pandoc/ast.json is not JSON", "atex env check; report it with the image version", 3); }
}

/** Words of `pdftotext -bbox`, in content order. */
function pdfText(html: string): string {
  return [...html.matchAll(/<word [^>]*>([^<]*)<\/word>/g)].map(m => unescape(m[1]!)).join(" ");
}

export async function aresCommand(args: string[], json: boolean, io: AresIo, usage: (message: string) => number): Promise<number> {
  if (args[0] !== "build") return usage(`unknown ares command: ${args[0] ?? "(none)"}; use atex ares build`);
  let study: string | undefined;
  let out: string | undefined;
  let template: string | undefined;
  let executorName: string | undefined;
  for (let i = 1; i < args.length; i++) {
    const arg = args[i]!;
    const value = args[i + 1] !== undefined && !args[i + 1]!.startsWith("-") ? args[i + 1] : undefined;
    if (arg === "--out" && value) { out = value; i++; }
    else if (arg === "--template" && value) { template = value; i++; }
    else if (arg === "--executor" && value) { executorName = value; i++; }
    else if (!arg.startsWith("-") && study === undefined) study = arg;
    else return usage(`unknown or incomplete argument: ${arg}`);
  }
  if (!study || !out?.endsWith(".pdf")) return usage("atex ares build needs the study directory and --out FILE.pdf");
  // ares paper render record accepts plain ASCII output names only (renderReceipt v1).
  if (!RECORD_NAME.test(basename(out))) return usage(`--out ${basename(out)}: ares records only names of letters, digits, . _ and - (at most 128, starting with a letter or digit)`);
  const tio: BuildIo = { ...io, tool: "atex ares build", json };
  const cwd = io.cwd ?? process.cwd();
  const outPath = resolve(cwd, out);
  const env = io.env ?? process.env;
  try {
    const inputs = readStudy(resolve(cwd, study));
    // The generated project and receipts live in the state directory (same rule as loadConfig), never in the study.
    const home = join(env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "atex");
    const state = join(home, "ares", projectId(inputs.root));
    // build() keeps its own state under projects/<id of the generated project>; neither may resolve into the study.
    const buildState = join(home, "projects", projectId(join(state, "project")));
    if ([home, state, buildState].some(p => inside(canonical(p), inputs.root))) {
      return fail(tio, 2, "the atex state directory is inside the study", "set XDG_STATE_HOME to a directory outside the study");
    }
    const link = linkIn(state) ?? linkIn(buildState);
    if (link) return fail(tio, 2, `the atex state has a link at ${link}, which could redirect writes`, `remove ${link}; atex creates no links in its state`);
    if (inside(canonical(outPath), canonical(state))) return fail(tio, 2, "--out points into the atex state directory, which atex ares build replaces", "choose an --out outside the atex state directory");
    const chosen = template ?? inputs.meta.template ?? "article";
    if (!(ARES_TEMPLATES as readonly string[]).includes(chosen)) {
      return fail(tio, 2, `atex ares build has no template ${chosen}`, `use ${ARES_TEMPLATES.join(" or ")} (--template or template in paper/atex.toml)`);
    }
    const user = userConfig(env);
    const executor = io.cli ? localExecutor(io.cli) : await selectExecutor(executorName, user, env, io.exec ?? exec);
    if (executor.kind === "container") return fail(tio, 3, "atex ares build does not support the Apple container executor yet", "pass --executor docker (or podman, nerdctl, or an SSH executor)");
    const { body, ast } = await pandoc(inputs.manuscript, executor, user.limits, io);

    // The bibliography ares generated is read-only and complete: an unknown key fails before anything is written.
    const cited = citedKeys(ast);
    const known = new Set(inputs.bib ? bibKeys(dec.decode(inputs.bib)) : []);
    const unknown = cited.filter(k => !known.has(k));
    if (unknown.length) {
      return fail(tio, 1, `unknown-cite-key: ${unknown.join(", ")} ${unknown.length === 1 ? "is" : "are"} not in refs/references.bib; nothing was written`,
        "cite only verified references (ares lit verify), then rerun ares paper check and ares paper build");
    }

    // One preparation and build per study at a time: the generated project, its build state and the receipt are shared.
    let release;
    try { mkdirSync(state, { recursive: true }); release = lock(state); }
    catch (error) { return fail(tio, 3, `could not prepare the atex state for this study (${(error as Error).message})`, STATE_NEXT); }
    if (!release) return fail(tio, 75, "another atex ares build of this study is running", "wait for it to finish, then rerun atex ares build");
    try {
      const project = join(state, "project");
      const files = new Map<string, Uint8Array | string>([
        ["atex.toml", `main = "main.tex"\nengine = "pdflatex"\n`],
        ["main.tex", wrap(chosen as AresTemplate, { ...inputs.meta, bibliography: cited.length > 0 })],
        ["body.tex", body],
      ]);
      if (cited.length && inputs.bib) files.set("references.bib", inputs.bib);
      let assetBytes = 0;
      const targets = imageTargets(ast);
      if (targets.length > ASSET_FILES) return fail(tio, 1, `the manuscript references ${targets.length} figures, over the ${ASSET_FILES} atex ares build copies`, "combine or drop figures, then rerun ares paper build");
      for (const target of targets) {
        const name = target.split(/[?#]/)[0]!;
        if (files.has(name)) return fail(tio, 1, `the figure ${name} collides with a file atex ares build generates`, "move the figure into a subfolder of paper/, then rerun ares paper build");
        const data = readAsset(inputs.root, target);
        assetBytes += data.length;
        if (assetBytes > ASSET_BYTES) return fail(tio, 1, `the figures the manuscript references exceed ${ASSET_BYTES >> 20} MiB`, "reduce figure sizes, then rerun ares paper build");
        files.set(name, data);
      }
      try {
        rmSync(project, { recursive: true, force: true });
        for (const [name, data] of files) {
          mkdirSync(dirname(join(project, name)), { recursive: true });
          writeFileSync(join(project, name), data);
        }
      } catch (error) { return fail(tio, 3, `could not write the generated project (${(error as Error).message})`, STATE_NEXT); }

      const paras = paragraphs(ast);
      return await build({
        cwd: project, out: outPath, executor: executorName, json, env, job: { check: true },
        after: (ctx: AfterBuild) => {
          const report = analyze({ cfg: ctx.cfg, ok: ctx.ok, files: ctx.files, log: ctx.log, tools: ctx.result.tools, read: projectReader(ctx.cfg.root), requireEvidence: true });
          // The LaTeX is generated: chktex style hints and unused verified references are not the author's to fix.
          report.findings = report.findings.filter(f => f.code !== "chktex" && f.code !== "unused-bib-entry");
          const dropped = (message: string, blocking: boolean) => report.findings.push({ code: "dropped-sentence", severity: blocking ? "blocking" : "warning", file: "paper/build/manuscript.md", line: null, page: null, variant: null, message });
          if (ctx.ok) {
            const html = ctx.files.get("check/main.bbox.html");
            const text = html ? dec.decode(html) : "";
            // Without valid PDF text the preservation check cannot run, and no receipt may claim it did (same validity rule as atex check).
            if (report.incomplete.includes("check/main.bbox.html") || !/<page width=/.test(text)) {
              dropped("could not check: the PDF text (pdftotext -bbox) is missing, unreadable or from a failed tool; rerun atex ares build, and run atex env check if it repeats", true);
            }
            else for (const sentence of droppedSentences(paras, pdfText(text))) dropped(`not found in the PDF text: "${sentence.slice(0, 160)}"`, ctx.cfg.check.blocking.includes("dropped-sentence"));
          }
          const blocking = report.findings.filter(f => f.severity === "blocking").length;
          report.counts = { blocking, warning: report.findings.length - blocking };
          if (report.status !== "build-failed") report.status = blocking ? "failed" : "ok";
          let receipt: RenderReceipt | null = null;
          let receiptPath: string | null = null;
          const pdf = ctx.result.outputs[0];
          const size = ctx.files.get(pdf?.path ?? "")?.length ?? 0;
          if (report.status === "ok" && pdf && size > RECORD_MAX) {
            return fail(tio, 1, `the PDF is ${size} bytes, over the ${RECORD_MAX >> 20} MiB ares paper render record accepts; no receipt was written`, "reduce embedded image sizes, then rerun atex ares build");
          }
          if (report.status === "ok" && pdf) {
            try {
              receipt = {
                v: 1, tool: "atex", version, environment: imageRef(io.image ?? IMAGE), evidenceSha256: inputs.evidenceSha256, manuscriptSha256: inputs.manuscriptSha256,
                template: chosen, outputs: [{ name: basename(ctx.cfg.outputs[0]!), sha256: pdf.sha256, pages: pdf.pages ?? 0 }],
                atexReceipt: (JSON.parse(readFileSync(join(ctx.last, "receipt.json"), "utf8")) as { id: string }).id,
              };
              receiptPath = join(state, "render-receipt.json");
              // Staged and renamed: the rename replaces whatever sits at the path instead of writing through it.
              const staged = join(state, `.render-receipt-${randomUUID()}.tmp`);
              writeFileSync(staged, JSON.stringify(receipt, null, 2) + "\n", { flag: "wx" });
              renameSync(staged, receiptPath);
            } catch (error) { return fail(tio, 3, `could not write the render receipt (${(error as Error).message})`, STATE_NEXT); }
          }
          const next = receiptPath ? ["ares", "paper", "render", "record", inputs.root, "--file", ctx.cfg.outputs[0]!, "--receipt", receiptPath].map(shellQuote).join(" ") : null;
          if (json) io.out(`${JSON.stringify({ ...report, receipt, receiptPath, next })}\n`);
          else {
            io.out(renderCheck(report, join(ctx.last, "log"), io.stdout ?? {}));
            if (next) io.out(renderFields("ares build", [["pdf", ctx.cfg.outputs[0]!], ["receipt", receiptPath!], ["next", next]], io.stdout ?? {}));
          }
          return report.status === "ok" ? 0 : 1;
        },
      }, tio);
    } finally { release(); }
  } catch (error) {
    if (error instanceof AresError) return fail(tio, error.exit, error.message, error.next);
    if (error instanceof ConfigError) return fail(tio, 2, error.message, error.next);
    if (error instanceof ExecutorError) return fail(tio, 3, error.message, "atex executor check");
    throw error;
  }
}
