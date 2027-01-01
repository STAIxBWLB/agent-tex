// atex setup <agent|all> [--apply|--undo] (issues #9 and #12): register the atex MCP server in an agent's config and
// link the tex skill into its skill root. The default is a preview that writes nothing; --apply writes the entries and
// their receipts, --undo restores what the receipts recorded.
// Path resolution, locking, the edits and the receipts live in @staix/agent-hosts, which only this file imports.
import {
  applyEntry, applySkillEntry, classifySkillTarget, EntryRefusal, planEntry, planSkillEntry, realPath, resolveHostPaths,
  resolveSkillRoots, undoEntry, undoSkillEntry,
} from "@staix/agent-hosts";
import { existsSync, lstatSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, relative, resolve, isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { COMPILED_REFUSAL, compiledBuild } from "./compiled.ts";
import { setupConsole } from "./console/command.ts";
import { readBounded } from "./config.ts";
import { renderError, renderSetup, type OutputStream } from "./output.ts";

/** Agents atex setup and atex skill serve (the setup help lists them too). */
export const SETUP_TARGETS = ["claude", "codex", "kimi", "pi", "qwen", "jcode", "agy"] as const;
export type SetupTarget = typeof SETUP_TARGETS[number];
export type SetupMode = "preview" | "apply" | "undo";

export interface SetupAction {
  agent: SetupTarget;
  /** "skill" for the tex skill link (issue #12); absent for the MCP entry. */
  item?: "skill";
  file: string;
  change: "add" | "replace" | "remove" | "unchanged" | "restored" | "removed" | "refused";
  /** A refusal code, why an undo changed nothing (no-receipt, entry-already-absent, entry-already-restored), or
   *  not-attempted for an agent after the one that stopped an apply. */
  code?: string;
  reason?: string;
}

export interface SetupReport {
  v: 1;
  target: SetupTarget | "all";
  mode: SetupMode;
  applied: boolean;
  /** Set when a refusal found before writing stopped the whole apply: the other rows are still only planned. */
  blocked?: true;
  entry: { command: string; args: string[] };
  receipts: string;
  actions: SetupAction[];
  notes: string[];
}

export interface SetupIo { out: (text: string) => void; err: (text: string) => void; cwd?: string; env?: Record<string, string | undefined>; stdout?: OutputStream; stderr?: OutputStream }

export const SKILL_NAME = "tex";
/** Whether a refusal keeps an apply from writing. */
const halts = (action: SetupAction) => action.change === "refused" && action.code !== COMPILED_REFUSAL;
export type SkillState = "current" | "outdated" | "absent" | "foreign" | "suite";
export interface SkillRow { agent: SetupTarget; path: string; state: SkillState; version: string | null; code?: string; reason?: string }
type Options = { env: Record<string, string | undefined>; cwd: string };

/** The skill tree shipped in this package. */
export function bundledSkill(): string {
  return realPath(fileURLToPath(new URL("../skills/tex", import.meta.url)));
}

/** The atex version a skill tree belongs to: the package two levels above it, or null for any other tree. */
export function treeVersion(tree: string): string | null {
  try {
    // Bounded and regular files only: the tree may be another install's, and its package.json anything.
    const pkg = JSON.parse(readBounded(join(tree, "..", "..", "package.json"), 64 << 10, "package.json")) as { name?: unknown; version?: unknown };
    return pkg.name === "@staix/agent-tex" && typeof pkg.version === "string" ? pkg.version : null;
  } catch { return null; }
}

/** agy reads a project config, so asuite needs the workspace atex inspects (setup and status use options.cwd). */
const suiteRepair = (agent: SetupTarget, { cwd }: Options) =>
  agent === "agy" ? `asuite sync --tools atex --hosts agy --workspace '${realPath(cwd).replaceAll("'", "'\\''")}' --apply` : "asuite sync --tools atex --apply";

/** The tree a skill link resolves to when agent-suite owns it: a symlink under the suite home into an atex package. */
function suiteTree(path: string, { env }: Options): string | null {
  try {
    if (!lstatSync(path).isSymbolicLink()) return null;
    const home = env.HOME || homedir();
    const suiteHome = env.AGENT_SUITE_HOME?.trim(), hubHome = env.AGENTHUB_HOME?.trim();
    const suite = suiteHome || (hubHome ? join(hubHome, "suite") : join(home, ".agenthub", "suite"));
    const tree = realpathSync(path);
    const rel = relative(realPath(suite), tree);
    return rel && !rel.startsWith("..") && !isAbsolute(rel) && treeVersion(tree) !== null ? tree : null;
  } catch { return null; }
}

const stateHome = (env: Record<string, string | undefined>, home: string) => resolve(env.XDG_STATE_HOME || join(home, ".local", "state"), "atex");

/** Where an agent's tex skill link goes, and the receipts that make it atex's own. */
function skillTarget(agent: SetupTarget, { env, cwd }: Options) {
  const home = realPath(env.HOME || homedir());
  // agy reads skills from its workspace, as it reads its MCP file there.
  const roots = resolveSkillRoots({ env, home, hosts: [agent], ...(agent === "agy" ? { scopes: ["project" as const], workspaceRoot: realPath(cwd) } : {}) });
  const refusal = roots.refusals.find(row => row.host === agent);
  if (refusal) throw new EntryRefusal(refusal.code, refusal.reason, { file: refusal.file });
  const root = roots.roots[agent]?.[0];
  if (!root) throw new EntryRefusal("invalid-target", `no skill root for ${agent}`, {});
  return { host: agent, root, name: SKILL_NAME, receiptDir: join(stateHome(env, home), "skills") };
}

/** Preview, apply or undo the tex skill link for one agent. `source` is the tree to link (another install's, in tests). */
export function skillAction(agent: SetupTarget, step: SetupMode, options: Options, source = bundledSkill()): SetupAction {
  let file = "";
  try {
    const target = skillTarget(agent, options);
    file = join(target.root, SKILL_NAME);
    if (step === "undo") {
      const done = undoSkillEntry(target);
      return { agent, item: "skill", file, change: done.change === "removed" ? "removed" : "unchanged", ...(done.code ? { code: done.code } : {}) };
    }
    // A suite link has no atex receipt; agent-suite owns it, so setup neither replaces nor refuses it.
    if (classifySkillTarget({ targetPath: file, host: agent, receiptDir: target.receiptDir }).kind !== "owned-symlink" && suiteTree(file, options)) {
      return { agent, item: "skill", file, change: "unchanged", code: "suite-managed", reason: `agent-suite manages this skill; run ${suiteRepair(agent, options)} to change it` };
    }
    const plan = planSkillEntry({ ...target, sourcePath: source });
    if (plan.change === "refused") throw new EntryRefusal(plan.code, plan.reason, { file: plan.file });
    // After the plan, so a skill folder atex does not own is refused, and blocks an apply, as in the npm package.
    if (compiledBuild()) {
      return { agent, item: "skill", file, change: "refused", code: COMPILED_REFUSAL,
        reason: `the compiled atex has no skill folder on disk to link; run atex setup ${agent} --apply from the npm package, or ${suiteRepair(agent, options)}` };
    }
    const change = step === "preview" ? plan.change : applySkillEntry(plan).change;
    return { agent, item: "skill", file, change: change === "retarget" ? "replace" : change === "removed" ? "removed" : change };
  } catch (error) {
    if (!(error instanceof EntryRefusal)) throw error;
    return { agent, item: "skill", file: error.file ?? file, change: "refused", code: error.code, reason: error.reason };
  }
}

/** Whether each agent has the tex skill linked, and to which version. */
export function skillStatus(agents: readonly SetupTarget[], options: Options): SkillRow[] {
  const bundled = treeVersion(bundledSkill());
  return agents.map(agent => {
    let path = "";
    try {
      const target = skillTarget(agent, options);
      path = join(target.root, SKILL_NAME);
      const kind = classifySkillTarget({ targetPath: path, host: agent, receiptDir: target.receiptDir }).kind;
      if (kind === "absent") return { agent, path, state: "absent", version: null };
      if (kind !== "owned-symlink") {
        const tree = suiteTree(path, options);
        if (!tree) return { agent, path, state: "foreign", version: null };
        const version = treeVersion(tree);
        return version === bundled ? { agent, path, state: "suite", version } : { agent, path, state: "outdated", version, code: "suite-managed", reason: `agent-suite manages this skill; run ${suiteRepair(agent, options)}` };
      }
      const version = existsSync(path) ? treeVersion(realpathSync(path)) : null;
      return version !== null && version === bundled ? { agent, path, state: "current", version }
        : { agent, path, state: "outdated", version, reason: `run atex setup ${agent} --apply${compiledBuild() ? " from the npm package" : ""}` };
    } catch (error) {
      if (!(error instanceof EntryRefusal)) throw error;
      return { agent, path: error.file ?? path, state: "absent", version: null, code: error.code, reason: error.reason };
    }
  });
}

export function runSetup(target: SetupTarget | "all", mode: SetupMode, options: Options): SetupReport {
  const { env } = options;
  const home = realPath(env.HOME || homedir());
  const receipts = resolve(stateHome(env, home), "setup");
  const entry = compiledBuild() ? { command: process.execPath, args: ["mcp"] }
    : { command: "bun", args: [join(realPath(fileURLToPath(new URL("..", import.meta.url))), "bin", "atex.js"), "mcp"] };
  // agy reads a file in its workspace, so it is set up from there and never as part of `all`.
  const agents = target === "all" ? SETUP_TARGETS.filter(agent => agent !== "agy") : [target];
  const paths = resolveHostPaths({ env, home, hosts: agents, ...(target === "agy" ? { scopes: ["project" as const], workspaceRoot: realPath(options.cwd) } : {}) });

  const act = (agent: SetupTarget, step: SetupMode): SetupAction => {
    const file = paths.paths[agent]?.[0] ?? "";
    try {
      const refusal = paths.refusals.find(row => row.host === agent);
      if (refusal) throw new EntryRefusal(refusal.code, refusal.reason, { file: refusal.file });
      const selection = { host: agent, paths, name: "atex" };
      if (step === "undo") {
        const done = undoEntry({ ...selection, receiptDir: receipts });
        return { agent, file: done.file, change: done.change, ...(done.code ? { code: done.code } : {}) };
      }
      const plan = planEntry({ ...selection, entry });
      if (plan.change === "refused") throw new EntryRefusal(plan.code, plan.reason, { file: plan.file });
      if (step === "preview") return { agent, file, change: plan.change };
      return { agent, file, change: applyEntry(plan, { receiptDir: receipts, env }).change };
    } catch (error) {
      if (!(error instanceof EntryRefusal)) throw error;
      return { agent, file: error.file ?? file, change: "refused", code: error.code, reason: error.reason };
    }
  };

  const report: SetupReport = {
    v: 1, target, mode, applied: false, entry, receipts, actions: [],
    notes: target === "all" ? ["all covers the user-level agents; run atex setup agy inside its workspace"] : [],
  };
  // Apply checks every agent before it writes: a refusal the preview finds writes nothing. One that only shows while
  // writing (a held lock, a file changed since the preview) stops the run there. Nothing is rolled back, because undo
  // returns an agent to its state before atex was first set up, not to its state before this run; the report says
  // what was written, refused and not attempted, and a second run continues from there.
  // Each agent has two items: the MCP entry, then the skill link (issue #12).
  const steps = agents.flatMap(agent => [{ agent, skill: false }, { agent, skill: true }]);
  const run = (step: { agent: SetupTarget; skill: boolean }, how: SetupMode) => (step.skill ? skillAction(step.agent, how, options) : act(step.agent, how));
  const preview = mode === "apply" ? steps.map(step => run(step, "preview")) : [];
  const blocked = preview.some(halts);
  let stopped: SetupTarget | undefined;
  if (blocked) { report.actions = preview; report.blocked = true; }
  else for (const step of steps) {
    const action: SetupAction = stopped
      ? { agent: step.agent, ...(step.skill ? { item: "skill" as const } : {}), file: step.skill ? "" : paths.paths[step.agent]?.[0] ?? "", change: "unchanged", code: "not-attempted" }
      : run(step, mode);
    report.actions.push(action);
    if (mode === "apply" && halts(action)) stopped ??= step.agent;
  }
  if (stopped && report.actions.length > 1) {
    report.notes.push(`stopped at ${stopped}: the agents listed before it are written and the ones after it were not attempted; fix the cause and run atex setup ${target} --apply again, or atex setup ${target} --undo`);
  }
  report.applied = mode !== "preview" && !blocked && report.actions.some(action => action.change !== "unchanged" && action.change !== "refused");
  return report;
}

export function setupCommand(args: string[], json: boolean, io: SetupIo, usage: (message: string) => number): number {
  let target: string | undefined;
  let mode: SetupMode = "preview";
  for (const arg of args) {
    if ((arg === "--apply" || arg === "--undo") && mode === "preview") mode = arg === "--apply" ? "apply" : "undo";
    else if (!arg.startsWith("-") && target === undefined) target = arg;
    else return usage(`unknown or repeated argument: ${arg}`);
  }
  // The console plugin (issue #13) is a registration file, not an agent entry, and never part of all.
  if (target === "console") return setupConsole(mode, json, io);
  if (target !== "all" && !(SETUP_TARGETS as readonly string[]).includes(target ?? "")) return usage(`expected one of ${SETUP_TARGETS.join(", ")}, all or console`);
  let report: SetupReport;
  try { report = runSetup(target as SetupTarget | "all", mode, { env: io.env ?? process.env, cwd: io.cwd ?? process.cwd() }); }
  catch (error) {
    const { code, path, message } = error as NodeJS.ErrnoException;
    const what = path ? `could not read ${path} (${code ?? "error"})` : `setup stopped: ${message}`;
    const next = path ? `check that ${path} exists and can be read` : "check HOME, XDG_STATE_HOME and the working directory, then run it again";
    io.err(json ? `atex setup: ${what}\n  next: ${next}\n` : renderError(what, next, io.stderr, "atex setup"));
    return 3;
  }
  io.out(json ? `${JSON.stringify(report)}\n` : renderSetup(report, io.stdout ?? {}));
  const refused = report.actions.filter(action => action.change === "refused");
  if (!refused.length) return 0;
  return refused.some(action => action.code === "io-error" || action.code === "lock-held") ? 3 : 2;
}
