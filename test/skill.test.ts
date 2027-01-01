// P11 (issue #12): the tex skill tree, its drift check, export, install and status, against a throwaway home.
import { expect, spyOn, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { checkSkill, SKILL_LINES } from "../scripts/check-skill.ts";
import { main, type Io } from "../src/cli.ts";
import * as compiled from "../src/compiled.ts";
import { bundledSkill, skillAction, treeVersion } from "../src/setup.ts";
import { version } from "../package.json";
import { project } from "./helpers.ts";

const bt3 = (s: string) => `\`${s}\``;
const TREE = join(import.meta.dir, "..", "skills", "tex");

function home(files: Record<string, string> = {}) {
  const root = project({ "ws/keep": "", ...files });
  const out: string[] = [];
  const err: string[] = [];
  const io: Io = { out: t => { out.push(t); }, err: t => { err.push(t); }, exec: async () => ({ code: 127, stdout: "", stderr: "" }), cwd: join(root, "ws"), env: { HOME: root, XDG_STATE_HOME: join(root, "state") } };
  const run = async (...args: string[]) => {
    out.length = 0; err.length = 0;
    const code = await main(["skill", ...args, "--json"], io);
    return { code, json: out.length ? JSON.parse(out.join("")) : null, err: err.join("") };
  };
  return { root, io, run };
}

test("AC2/AC5/AC6: the shipped skill passes the drift check, and the check catches each kind of drift", () => {
  expect(checkSkill(TREE)).toEqual([]);
  expect(readFileSync(join(TREE, "SKILL.md"), "utf8").split("\n").length).toBeLessThanOrEqual(SKILL_LINES);
  const copy = join(project({}), "tex");
  cpSync(TREE, copy, { recursive: true });
  const skill = join(copy, "SKILL.md");
  const extra = ["", "- Run " + bt3("atex frobnicate") + ", then " + bt3("atex build --turbo") + ".", "- If TeX is missing, brew install mactex.", "- Install a container runtime first.", "- See " + bt3("atex help frobnicate") + ", " + bt3("atex mcp --json") + " and the " + bt3("made-up-warning") + " code.", "", "```sh", "atex buidl --json", "```", ...Array(SKILL_LINES).fill("x")].join("\n");
  writeFileSync(skill, readFileSync(skill, "utf8") + extra + "\n");
  const checks = join(copy, "references", "checks.md");
  writeFileSync(checks, readFileSync(checks, "utf8").replace(/^\| `type3-font` .*\n/m, "| `made-up-code` | nothing |\n"));
  const problems = checkSkill(copy).join("\n");
  for (const expected of ["over the 100-line budget", "`atex frobnicate` names no atex command", "atex build has no --turbo", "names a package manager", "mentions installing without forbidding it", "does not list type3-font", "lists made-up-code",
    "`atex help frobnicate` names no help topic", "atex mcp has no --json", "`made-up-warning` is no check code", "`atex buidl --json` names no atex command"]) {
    expect(problems).toContain(expected);
  }
});

test("export --out copies the tree with skill.json into a new folder and refuses a non-empty one", async () => {
  const h = home({ "full/x": "keep" });
  const fresh = await h.run("export", "--out", join(h.root, "out", "tex"));
  expect(fresh).toMatchObject({ code: 0, json: { version } });
  expect(readdirSync(join(h.root, "out", "tex")).sort()).toEqual(["SKILL.md", "references", "skill.json"]);
  expect(JSON.parse(readFileSync(join(h.root, "out", "tex", "skill.json"), "utf8"))).toEqual({ name: "tex", version, cli: `>=${version}` });
  expect((await h.run("export", "--out", join(h.root, "full"))).code).toBe(2);
  expect(readdirSync(join(h.root, "full"))).toEqual(["x"]);
  // A link is never followed, an empty folder is taken over, and no staging folder is left behind.
  symlinkSync(join(h.root, "full"), join(h.root, "link"));
  expect((await h.run("export", "--out", join(h.root, "link"))).code).toBe(2);
  mkdirSync(join(h.root, "empty"));
  expect((await h.run("export", "--out", join(h.root, "empty"))).code).toBe(0);
  expect(readdirSync(h.root).filter(n => n.includes(".atex-"))).toEqual([]);
  // status reads only a bounded, regular package.json beside another install's tree.
  mkdirSync(join(h.root, "pkg", "package.json"), { recursive: true });
  mkdirSync(join(h.root, "pkg", "skills", "tex"), { recursive: true });
  expect(treeVersion(join(h.root, "pkg", "skills", "tex"))).toBeNull();
});

test("AC3/AC4: --install is idempotent, replaces only its own link, refuses a foreign folder; status reports each state", async () => {
  const h = home({ ".codex/skills/tex/SKILL.md": "someone else's skill\n" });
  const before = await h.run("status");
  expect(before.json.skills.find((r: { agent: string }) => r.agent === "claude")).toMatchObject({ state: "absent" });
  expect(before.json.skills.find((r: { agent: string }) => r.agent === "codex")).toMatchObject({ state: "foreign" });

  expect(await h.run("export", "--install", "claude")).toMatchObject({ code: 0, json: { agent: "claude", change: "add", path: join(h.root, ".claude", "skills", "tex") } });
  expect(readFileSync(join(h.root, ".claude", "skills", "tex", "SKILL.md"), "utf8")).toBe(readFileSync(join(bundledSkill(), "SKILL.md"), "utf8"));
  expect((await h.run("export", "--install", "claude")).json).toMatchObject({ change: "unchanged" });
  const foreign = await h.run("export", "--install", "codex");
  expect(foreign.code).toBe(2);
  expect(readFileSync(join(h.root, ".codex", "skills", "tex", "SKILL.md"), "utf8")).toBe("someone else's skill\n");

  // An owned link to another install's tree is outdated until --install points it at this one.
  const other = join(h.root, "old", "node_modules", "@staix", "agent-tex");
  mkdirSync(join(other, "skills"), { recursive: true });
  cpSync(TREE, join(other, "skills", "tex"), { recursive: true });
  writeFileSync(join(other, "package.json"), JSON.stringify({ name: "@staix/agent-tex", version: "0.0.1" }));
  const options = { env: h.io.env!, cwd: h.io.cwd! };
  expect(skillAction("pi", "apply", options, join(other, "skills", "tex"))).toMatchObject({ change: "add" });
  const states = Object.fromEntries((await h.run("status")).json.skills.map((r: { agent: string; state: string; version: string | null }) => [r.agent, [r.state, r.version]]));
  expect(states).toMatchObject({ claude: ["current", version], codex: ["foreign", null], pi: ["outdated", "0.0.1"], qwen: ["absent", null] });
  // #60: a compiled build cannot make that link, so its status names the package that can.
  const reason = async () => (await h.run("status")).json.skills.find((r: { agent: string }) => r.agent === "pi").reason;
  expect(await reason()).toBe("run atex setup pi --apply");
  const spy = spyOn(compiled, "compiledBuild").mockReturnValue(true);
  try { expect(await reason()).toBe("run atex setup pi --apply from the npm package"); } finally { spy.mockRestore(); }
  expect((await h.run("export", "--install", "pi")).json).toMatchObject({ change: "replace" });
  expect((await h.run("status")).json.skills.find((r: { agent: string }) => r.agent === "pi")).toMatchObject({ state: "current" });
  expect(existsSync(join(h.root, ".claude", "skills", "tex"))).toBe(true);
});

test("#52: a suite link is `suite` (or outdated with the asuite repair), and setup leaves it unchanged", async () => {
  const h = home();
  const stage = (dir: string, v: string) => {
    const pkg = join(h.root, ".agenthub", "suite", "pkgs", "atex", dir, "node_modules", "@staix", "agent-tex");
    mkdirSync(join(pkg, "skills"), { recursive: true });
    cpSync(TREE, join(pkg, "skills", "tex"), { recursive: true });
    writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "@staix/agent-tex", version: v }));
    return join(pkg, "skills", "tex");
  };
  const link = (agent: string, to: string) => { mkdirSync(join(h.root, `.${agent}`, "skills"), { recursive: true }); symlinkSync(to, join(h.root, `.${agent}`, "skills", "tex")); };
  const old = stage("old", "0.0.1");
  link("claude", stage("current", version));
  link("codex", old);
  // A link elsewhere into an atex package, with no receipt, stays foreign.
  mkdirSync(join(h.root, "elsewhere"));
  cpSync(stage("x", version), join(h.root, "elsewhere", "tex"), { recursive: true });
  link("qwen", join(h.root, "elsewhere", "tex"));
  const rows = Object.fromEntries((await h.run("status")).json.skills.map((r: { agent: string }) => [r.agent, r]));
  expect(rows.claude).toMatchObject({ state: "suite", version });
  expect(rows.codex).toMatchObject({ state: "outdated", version: "0.0.1" });
  expect(rows.codex.reason).toContain("asuite sync --tools atex --apply");
  expect(rows.qwen).toMatchObject({ state: "foreign" });
  const options = { env: h.io.env!, cwd: h.io.cwd! };
  for (const mode of ["preview", "apply"] as const) {
    expect(skillAction("claude", mode, options)).toMatchObject({ change: "unchanged", code: "suite-managed" });
    expect(skillAction("claude", mode, options).reason).toContain("asuite sync --tools atex --apply");
  }
  const text: string[] = [];
  await main(["skill", "status"], { ...h.io, out: t => { text.push(t); } });
  expect(text.join("")).toContain("asuite sync --tools atex --apply");
  link("agy", stage("current", version));
  mkdirSync(join(h.root, "ws", ".agents", "skills"), { recursive: true });
  symlinkSync(stage("old", "0.0.1"), join(h.root, "ws", ".agents", "skills", "tex"));
  const agy = skillAction("agy", "preview", options);
  expect(agy).toMatchObject({ change: "unchanged", code: "suite-managed" });
  expect(agy.reason).toContain(`asuite sync --tools atex --hosts agy --workspace '${realpathSync(join(h.root, "ws"))}' --apply`);
  const exported = await h.run("export", "--install", "claude");
  expect(exported.json).toMatchObject({ change: "unchanged", code: "suite-managed" });
  expect(exported.json.reason).toContain("asuite sync --tools atex --apply");
  expect(readFileSync(join(h.root, ".claude", "skills", "tex", "SKILL.md"), "utf8")).toBe(readFileSync(join(TREE, "SKILL.md"), "utf8"));
  // Whitespace around the suite home variable does not hide the link.
  h.io.env!.AGENT_SUITE_HOME = ` ${join(h.root, ".agenthub", "suite")} `;
  expect((await h.run("status")).json.skills.find((r: { agent: string }) => r.agent === "claude")).toMatchObject({ state: "suite" });
});

test("#60: a compiled build refuses --install with a remedy and links nothing; --out still copies", async () => {
  const h = home();
  const spy = spyOn(compiled, "compiledBuild").mockReturnValue(true);
  try {
    const refused = await h.run("export", "--install", "claude");
    expect(refused).toMatchObject({ code: 2, json: null });
    expect(refused.err).toContain("from the npm package");
    expect(refused.err).toContain("atex skill export --out DIR");
    expect(existsSync(join(h.root, ".claude"))).toBe(false);
    expect((await h.run("export", "--out", join(h.root, "copy"))).code).toBe(0);
  } finally { spy.mockRestore(); }
});
