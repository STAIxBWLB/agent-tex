// atex ares build (issue #10): an ares study's built manuscript to a venue PDF and a renderReceipt v1 for `ares paper render record`.
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { bibKeys } from "../bib.ts";
import { build, fail, projectId, type AfterBuild, type BuildIo } from "../build.ts";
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
    throw new AresError(`pandoc could not convert paper/build/manuscript.md${step ? ` (${step.name} exit ${step.exitCode})` : ""}`, "check the manuscript Markdown, then rerun ares paper build");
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
  const tio: BuildIo = { ...io, tool: "atex ares build", json };
  const cwd = io.cwd ?? process.cwd();
  const env = io.env ?? process.env;
  try {
    const inputs = readStudy(resolve(cwd, study));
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

    // The generated project lives in the state directory (same rule as loadConfig), never in the study.
    const state = join(env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "atex", "ares", projectId(inputs.root));
    const project = join(state, "project");
    rmSync(project, { recursive: true, force: true });
    mkdirSync(project, { recursive: true });
    const files = new Map<string, Uint8Array | string>([
      ["atex.toml", `main = "main.tex"\nengine = "pdflatex"\n`],
      ["main.tex", wrap(chosen as AresTemplate, { ...inputs.meta, bibliography: cited.length > 0 })],
      ["body.tex", body],
    ]);
    if (cited.length && inputs.bib) files.set("references.bib", inputs.bib);
    for (const target of imageTargets(ast)) {
      const name = target.split(/[?#]/)[0]!;
      if (files.has(name)) {
        return fail(tio, 1, `the figure ${name} collides with a file atex ares build generates`, "move the figure into a subfolder of paper/, then rerun ares paper build");
      }
      files.set(name, readAsset(inputs.root, target));
    }
    for (const [name, data] of files) {
      mkdirSync(dirname(join(project, name)), { recursive: true });
      writeFileSync(join(project, name), data);
    }

    const paras = paragraphs(ast);
    return await build({
      cwd: project, out: resolve(cwd, out), executor: executorName, json, env, job: { check: true },
      after: (ctx: AfterBuild) => {
        const report = analyze({ cfg: ctx.cfg, ok: ctx.ok, files: ctx.files, log: ctx.log, tools: ctx.result.tools, read: projectReader(ctx.cfg.root), requireEvidence: true });
        // The LaTeX is generated: chktex style hints and unused verified references are not the author's to fix.
        report.findings = report.findings.filter(f => f.code !== "chktex" && f.code !== "unused-bib-entry");
        const html = ctx.files.get("check/main.bbox.html");
        if (ctx.ok && html) {
          for (const sentence of droppedSentences(paras, pdfText(dec.decode(html)))) {
            report.findings.push({ code: "dropped-sentence", severity: ctx.cfg.check.blocking.includes("dropped-sentence") ? "blocking" : "warning", file: "paper/build/manuscript.md", line: null, page: null, variant: null, message: `not found in the PDF text: "${sentence.slice(0, 160)}"` });
          }
        }
        const blocking = report.findings.filter(f => f.severity === "blocking").length;
        report.counts = { blocking, warning: report.findings.length - blocking };
        if (report.status !== "build-failed") report.status = blocking ? "failed" : "ok";
        let receipt: RenderReceipt | null = null;
        let receiptPath: string | null = null;
        const pdf = ctx.result.outputs[0];
        if (report.status === "ok" && pdf) {
          receipt = {
            v: 1, tool: "atex", version, environment: imageRef(io.image ?? IMAGE), evidenceSha256: inputs.evidenceSha256, manuscriptSha256: inputs.manuscriptSha256,
            template: chosen, outputs: [{ name: basename(ctx.cfg.outputs[0]!), sha256: pdf.sha256, pages: pdf.pages ?? 0 }],
            atexReceipt: (JSON.parse(readFileSync(join(ctx.last, "receipt.json"), "utf8")) as { id: string }).id,
          };
          receiptPath = join(state, "render-receipt.json");
          writeFileSync(receiptPath, JSON.stringify(receipt, null, 2) + "\n");
        }
        const next = receiptPath ? `ares paper render record ${inputs.root} --file ${ctx.cfg.outputs[0]} --receipt ${receiptPath}` : null;
        if (json) io.out(`${JSON.stringify({ ...report, receipt, receiptPath, next })}\n`);
        else {
          io.out(renderCheck(report, join(ctx.last, "log"), io.stdout ?? {}));
          if (next) io.out(renderFields("ares build", [["pdf", ctx.cfg.outputs[0]!], ["receipt", receiptPath!], ["next", next]], io.stdout ?? {}));
        }
        return report.status === "ok" ? 0 : 1;
      },
    }, tio);
  } catch (error) {
    if (error instanceof AresError) return fail(tio, error.exit, error.message, error.next);
    if (error instanceof ConfigError) return fail(tio, 2, error.message, error.next);
    if (error instanceof ExecutorError) return fail(tio, 3, error.message, "atex executor check");
    throw error;
  }
}
