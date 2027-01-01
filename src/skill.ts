// atex skill export|status (issue #12): the tex skill shipped in skills/tex. --out copies the tree into a new folder;
// --install links it into an agent's skill root through the same entries atex setup applies; status reports each agent.
import { cpSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { COMPILED_REFUSAL } from "./compiled.ts";
import { renderError, renderFields, type OutputStream } from "./output.ts";
import { bundledSkill, SETUP_TARGETS, SKILL_NAME, skillAction, skillStatus, treeVersion, type SetupTarget } from "./setup.ts";

interface SkillIo { out: (text: string) => void; err: (text: string) => void; cwd?: string; env?: Record<string, string | undefined>; stdout?: OutputStream; stderr?: OutputStream }

const isTarget = (name: string): name is SetupTarget => (SETUP_TARGETS as readonly string[]).includes(name);

export function skillCommand(args: string[], json: boolean, io: SkillIo, usage: (message: string) => number): number {
  const options = { env: io.env ?? process.env, cwd: io.cwd ?? process.cwd() };
  const fail = (code: number, what: string, next: string) => {
    io.err(json ? `atex skill: ${what}\n  next: ${next}\n` : renderError(what, next, io.stderr, "atex skill"));
    return code;
  };
  const [sub, flag, value, ...rest] = args;
  if (sub === "status" && args.length === 1) {
    const rows = skillStatus(SETUP_TARGETS, options);
    const version = treeVersion(bundledSkill());
    io.out(json ? `${JSON.stringify({ v: 1, name: SKILL_NAME, version, skills: rows })}\n`
      : renderFields("skill status", [["bundled", `${SKILL_NAME} ${version ?? "?"}`], ...rows.map(r => [r.agent, `${r.state}${r.version ? ` (${r.version})` : ""} ${r.path}${r.reason ? ` (${r.reason})` : ""}`] as const)], io.stdout));
    return 0;
  }
  if (sub !== "export" || value === undefined || value.startsWith("-") || rest.length) return usage("use atex skill export --out DIR, atex skill export --install AGENT or atex skill status");
  if (flag === "--install") {
    if (!isTarget(value)) return usage(`expected one of ${SETUP_TARGETS.join(", ")}`);
    const action = skillAction(value, "apply", options);
    if (action.change === "refused") {
      const next = action.code === "lock-held" ? "another program is changing that skill root; run it again when it is done"
        : action.code === "io-error" ? "check that the skill root exists and is writable, then run it again"
        : action.code === COMPILED_REFUSAL ? "or copy the skill into a folder with atex skill export --out DIR"
        : "atex links only into a free name or its own link; move the other skill away, or keep it and skip this agent";
      return fail(action.code === "io-error" || action.code === "lock-held" ? 3 : 2, `${action.file}: ${action.reason ?? action.code}`, next);
    }
    io.out(json ? `${JSON.stringify({ v: 1, agent: value, path: action.file, change: action.change, ...(action.code ? { code: action.code } : {}), ...(action.reason ? { reason: action.reason } : {}), version: treeVersion(bundledSkill()) })}\n`
      : renderFields("skill export", [["agent", value], ["path", action.file], ["change", action.change], ...(action.reason ? [["reason", action.reason] as const] : [])], io.stdout));
    return 0;
  }
  if (flag !== "--out") return usage(`unknown argument: ${flag}`);
  const dest = resolve(options.cwd, value);
  const taken = () => fail(2, `${dest} exists and is not an empty folder`, "choose a new or empty folder for --out");
  let existing;
  try { existing = lstatSync(dest); } catch { existing = null; }
  if (existing && (!existing.isDirectory() || readdirSync(dest).length)) return taken();
  // Staged beside the destination, then renamed into place: a rename never replaces a folder that gained files meanwhile.
  let stage = "";
  try {
    mkdirSync(dirname(dest), { recursive: true });
    stage = mkdtempSync(join(dirname(dest), `.${basename(dest)}.atex-`));
    cpSync(bundledSkill(), stage, { recursive: true });
    const version = treeVersion(bundledSkill());
    writeFileSync(join(stage, "skill.json"), `${JSON.stringify({ name: SKILL_NAME, version, cli: version ? `>=${version}` : null }, null, 2)}\n`, { flag: "wx" });
    if (existing) rmdirSync(dest); // empty, checked above; fails if it is no longer empty
    renameSync(stage, dest);
  } catch (error) {
    if (stage) rmSync(stage, { recursive: true, force: true });
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOTEMPTY" || code === "EEXIST" || code === "ENOTDIR") return taken();
    return fail(3, `could not write ${dest} (${code ?? String(error)})`, `check that ${dirname(dest)} is writable`);
  }
  io.out(json ? `${JSON.stringify({ v: 1, out: dest, version: treeVersion(bundledSkill()) })}\n` : renderFields("skill export", [["out", dest]], io.stdout));
  return 0;
}
