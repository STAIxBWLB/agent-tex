// The tex skill cannot drift from the CLI (issue #12): every `atex ...` code span names a command in the help table and
// only flags of that command, checks.md lists exactly the check codes, SKILL.md stays within its line budget, and no
// line tells an agent to install TeX or a container runtime.
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { CHECK_CODES } from "../src/check/codes.ts";
import { commandList } from "../src/output.ts";

export const SKILL_LINES = 100;
const GLOBAL_FLAGS = new Set(["--json", "--color", "--help", "--version"]);
const PACKAGE_MANAGERS = /\b(brew|apt-get|apt|dnf|yum|pacman|choco|winget|tlmgr|install-tl|mactex|miktex)\b/i;

function markdown(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(e => {
    const path = join(dir, e.name);
    return e.isDirectory() ? markdown(path) : e.name.endsWith(".md") ? [path] : [];
  });
}

export function checkSkill(dir: string): string[] {
  const problems: string[] = [];
  const commands = commandList().sort((a, b) => b.name.length - a.name.length);
  const skill = readFileSync(join(dir, "SKILL.md"), "utf8");
  const lines = skill.trimEnd().split("\n").length;
  if (lines > SKILL_LINES) problems.push(`SKILL.md has ${lines} lines, over the ${SKILL_LINES}-line budget`);
  if (!/^---\nname: tex\ndescription: \S[^\n]*\n---\n/.test(skill)) problems.push("SKILL.md needs front matter with name: tex and a description");
  for (const file of markdown(dir)) {
    const name = relative(dir, file);
    readFileSync(file, "utf8").split("\n").forEach((line, index) => {
      const at = `${name}:${index + 1}`;
      if (PACKAGE_MANAGERS.test(line)) problems.push(`${at}: names a package manager`);
      if (/\binstall(s|ing)?\b/i.test(line.replace(/--install\b/g, "")) && !/\b(never|not|no)\b/i.test(line)) problems.push(`${at}: mentions installing without forbidding it`);
      for (const match of line.matchAll(/`(atex [^`]*)`/g)) {
        const span = match[1]!;
        const command = commands.find(c => span === `atex ${c.name}` || span.startsWith(`atex ${c.name} `));
        if (!command) {
          if (!/^atex (help\b|--version$|--help$)/.test(span)) problems.push(`${at}: \`${span}\` names no atex command`);
          continue;
        }
        for (const [flag] of span.matchAll(/--[a-z][a-z-]*/g)) {
          if (!GLOBAL_FLAGS.has(flag) && !new RegExp(`${flag}(?![a-z-])`).test(command.usage)) problems.push(`${at}: atex ${command.name} has no ${flag}`);
        }
      }
    });
  }
  const listed = new Set([...readFileSync(join(dir, "references", "checks.md"), "utf8").matchAll(/^\| `([a-z0-9-]+)` \|/gm)].map(m => m[1]!));
  for (const code of CHECK_CODES) if (!listed.has(code)) problems.push(`references/checks.md does not list ${code}`);
  for (const code of listed) if (!(CHECK_CODES as readonly string[]).includes(code)) problems.push(`references/checks.md lists ${code}, which atex check does not have`);
  return problems;
}

if (import.meta.main) {
  const problems = checkSkill(join(import.meta.dir, "..", "skills", "tex"));
  for (const problem of problems) console.error(`skill: ${problem}`);
  if (problems.length) process.exit(1);
  console.log("skill: ok");
}
