// The tex skill cannot drift from the CLI (issue #12). Authoring forms it enforces, in every Markdown file of the tree:
// - a command is written as a code span `atex ...` or a line starting with `atex ` in a fenced block; it must name a
//   command of the help table (or `atex help <command>`, `atex --version`, `atex --help`) and only that command's flags;
// - any other code span in kebab case (`a-b`) must be a check code, an atex pack warning code, a template id or a Beamer
//   variant preset, and references/checks.md must list exactly the check codes in its table;
// - SKILL.md has front matter and stays within its line budget, and no line names a package manager or mentions
//   installing without forbidding it.
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { PRESETS } from "../src/beamer/variants.ts";
import { CHECK_CODES } from "../src/check/codes.ts";
import { commandList } from "../src/output.ts";
import { PACK_WARNING_CODES } from "../src/pack.ts";

export const SKILL_LINES = 100;
const PACKAGE_MANAGERS = /\b(brew|apt-get|apt|dnf|yum|pacman|choco|winget|tlmgr|install-tl|mactex|miktex)\b/i;
const TEMPLATES = readdirSync(join(import.meta.dir, "..", "templates"), { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name);
const KNOWN = new Set<string>([...CHECK_CODES, ...PACK_WARNING_CODES, ...TEMPLATES, ...Object.keys(PRESETS)]);

function markdown(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(e => {
    const path = join(dir, e.name);
    return e.isDirectory() ? markdown(path) : e.name.endsWith(".md") ? [path] : [];
  });
}

export function checkSkill(dir: string): string[] {
  const problems: string[] = [];
  const commands = commandList().sort((a, b) => b.name.length - a.name.length);
  const named = (rest: string) => commands.find(c => rest === c.name || rest.startsWith(`${c.name} `));
  const command = (at: string, text: string) => {
    if (/^atex (--version|--help)$/.test(text)) return;
    const help = /^atex help(?: (.+))?$/.exec(text);
    if (help) {
      const topic = help[1]?.trim();
      // A placeholder such as <command> stands for any topic.
      if (topic && !/^<[a-z-]+>$/.test(topic) && !commands.some(c => c.name === topic)) problems.push(`${at}: \`${text}\` names no help topic`);
      return;
    }
    const found = named(text.slice("atex ".length));
    if (!found) { problems.push(`${at}: \`${text}\` names no atex command`); return; }
    for (const [flag] of text.matchAll(/--[a-z][a-z-]*/g)) {
      if (flag !== "--color" && !new RegExp(`${flag}(?![a-z-])`).test(found.usage)) problems.push(`${at}: atex ${found.name} has no ${flag}`);
    }
  };
  const skill = readFileSync(join(dir, "SKILL.md"), "utf8");
  const lines = skill.trimEnd().split("\n").length;
  if (lines > SKILL_LINES) problems.push(`SKILL.md has ${lines} lines, over the ${SKILL_LINES}-line budget`);
  if (!/^---\nname: tex\ndescription: \S[^\n]*\n---\n/.test(skill)) problems.push("SKILL.md needs front matter with name: tex and a description");
  for (const file of markdown(dir)) {
    const name = relative(dir, file);
    let fenced = false;
    readFileSync(file, "utf8").split("\n").forEach((line, index) => {
      const at = `${name}:${index + 1}`;
      if (line.trimStart().startsWith("```")) { fenced = !fenced; return; }
      if (PACKAGE_MANAGERS.test(line)) problems.push(`${at}: names a package manager`);
      if (/\binstall(s|ing)?\b/i.test(line.replace(/--install\b/g, "")) && !/\b(never|not|no)\b/i.test(line)) problems.push(`${at}: mentions installing without forbidding it`);
      if (fenced) {
        if (/^\s*atex /.test(line)) command(at, line.trim().replace(/\s+#.*$/, ""));
        return;
      }
      for (const match of line.matchAll(/`([^`]+)`/g)) {
        const span = match[1]!;
        if (span.startsWith("atex ")) command(at, span);
        else if (/^[a-z0-9]+(-[a-z0-9]+)+$/.test(span) && !KNOWN.has(span)) problems.push(`${at}: \`${span}\` is no check code, pack warning, template or variant`);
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
