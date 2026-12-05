// atex setup <agent|all> [--apply|--undo] (issue #9): register the atex MCP server in an agent's config. The default
// is a preview that writes nothing; --apply writes the entry and a receipt, --undo restores what the receipt recorded.
// Path resolution, locking, the edit and the receipt live in @staix/agent-hosts, which only this file imports.
import { applyEntry, EntryRefusal, planEntry, realPath, resolveHostPaths, undoEntry } from "@staix/agent-hosts";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setupConsole } from "./console/command.ts";
import { renderError, renderSetup, type OutputStream } from "./output.ts";

export const SETUP_TARGETS = ["claude", "codex", "kimi", "pi", "qwen", "jcode", "agy"] as const;
export type SetupTarget = typeof SETUP_TARGETS[number];
export type SetupMode = "preview" | "apply" | "undo";

export interface SetupAction {
  agent: SetupTarget;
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
  entry: { command: string; args: string[] };
  receipts: string;
  actions: SetupAction[];
  notes: string[];
}

export interface SetupIo { out: (text: string) => void; err: (text: string) => void; cwd?: string; env?: Record<string, string | undefined>; stdout?: OutputStream; stderr?: OutputStream }

export function runSetup(target: SetupTarget | "all", mode: SetupMode, options: { env: Record<string, string | undefined>; cwd: string }): SetupReport {
  const { env } = options;
  const home = realPath(env.HOME || homedir());
  const receipts = resolve(env.XDG_STATE_HOME || join(home, ".local", "state"), "atex", "setup");
  const entry = { command: "bun", args: [join(realPath(fileURLToPath(new URL("..", import.meta.url))), "bin", "atex.js"), "mcp"] };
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
  const preview = mode === "apply" ? agents.map(agent => act(agent, "preview")) : [];
  const blocked = preview.some(action => action.change === "refused");
  let stopped: SetupTarget | undefined;
  if (blocked) report.actions = preview;
  else for (const agent of agents) {
    const action: SetupAction = stopped ? { agent, file: paths.paths[agent]?.[0] ?? "", change: "unchanged", code: "not-attempted" } : act(agent, mode);
    report.actions.push(action);
    if (mode === "apply" && action.change === "refused") stopped = agent;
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
