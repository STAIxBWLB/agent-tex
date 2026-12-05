// atex skill export|status (issue #12): the tex skill shipped in skills/tex. --out copies the tree into a new folder;
// --install links it into an agent's skill root through the same entries atex setup applies; status reports each agent.
import { cpSync, existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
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
      : renderFields("skill status", [["bundled", `${SKILL_NAME} ${version ?? "?"}`], ...rows.map(r => [r.agent, `${r.state}${r.version ? ` (${r.version})` : ""} ${r.path}`] as const)], io.stdout));
    return 0;
  }
  if (sub !== "export" || value === undefined || value.startsWith("-") || rest.length) return usage("use atex skill export --out DIR, atex skill export --install AGENT or atex skill status");
  if (flag === "--install") {
    if (!isTarget(value)) return usage(`expected one of ${SETUP_TARGETS.join(", ")}`);
    const action = skillAction(value, "apply", options);
    if (action.change === "refused") {
      return fail(action.code === "io-error" || action.code === "lock-held" ? 3 : 2, `${action.file}: ${action.reason ?? action.code}`,
        "atex links only into an empty name or its own link; move the other skill away, or keep it and skip this agent");
    }
    io.out(json ? `${JSON.stringify({ v: 1, agent: value, path: action.file, change: action.change, version: treeVersion(bundledSkill()) })}\n`
      : renderFields("skill export", [["agent", value], ["path", action.file], ["change", action.change]], io.stdout));
    return 0;
  }
  if (flag !== "--out") return usage(`unknown argument: ${flag}`);
  const dest = resolve(options.cwd, value);
  if (existsSync(dest) && (!statSync(dest).isDirectory() || readdirSync(dest).length)) return fail(2, `${dest} exists and is not an empty folder`, "choose a new or empty folder for --out");
  try {
    mkdirSync(dest, { recursive: true });
    cpSync(bundledSkill(), dest, { recursive: true });
    const version = treeVersion(bundledSkill());
    writeFileSync(join(dest, "skill.json"), `${JSON.stringify({ name: SKILL_NAME, version, cli: version ? `>=${version}` : null }, null, 2)}\n`);
  } catch (error) {
    return fail(3, `could not write ${dest} (${(error as NodeJS.ErrnoException).code ?? String(error)})`, `check that ${dest} is writable`);
  }
  io.out(json ? `${JSON.stringify({ v: 1, out: dest, version: treeVersion(bundledSkill()) })}\n` : renderFields("skill export", [["out", dest]], io.stdout));
  return 0;
}
