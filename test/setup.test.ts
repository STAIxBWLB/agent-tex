// P8 (issue #9) T2 and P11 (issue #12) T3: atex setup against a throwaway home. Nothing here reads the developer's own agent configs.
import { expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { main, type Io } from "../src/cli.ts";
import * as compiled from "../src/compiled.ts";
import { SETUP_TARGETS, type SetupReport } from "../src/setup.ts";
import { project } from "./helpers.ts";

// One existing config per agent, in that agent's format and with spacing a rewrite would not reproduce.
const CONFIGS: Record<typeof SETUP_TARGETS[number], { file: string; body: string }> = {
  claude: { file: ".claude.json", body: '{\n\t"theme": "dark",\n\t"mcpServers": {"other": {"command": "x"}}\n}\n' },
  codex: { file: ".codex/config.toml", body: 'model = "x"  # keep this comment\n\n[mcp_servers.other]\ncommand = "y"\n' },
  kimi: { file: ".kimi-code/mcp.json", body: '{ "mcpServers": {} }' },
  pi: { file: ".pi/agent/mcp.json", body: '{"mcpServers":{"other":{"command":"x","args":[]}}}\n' },
  qwen: { file: ".qwen/settings.json", body: '{\n  "ui": { "theme": "x" }\n}\n' },
  jcode: { file: ".jcode/mcp.json", body: '{ "servers": { "other": { "command": "x" } } }\n' },
  agy: { file: "ws/.agents/mcp_config.json", body: '{"mcpServers": {}}\n' },
};

function home(files: Record<string, string> = {}) {
  const root = project({ "ws/keep": "", ...files });
  const out: string[] = [];
  const err: string[] = [];
  const io: Io = { out: t => { out.push(t); }, err: t => { err.push(t); }, exec: async () => ({ code: 127, stdout: "", stderr: "" }), cwd: join(root, "ws"), env: { HOME: root, XDG_STATE_HOME: join(root, "state") } };
  const run = async (...args: string[]) => {
    out.length = 0; err.length = 0;
    const code = await main(["setup", ...args, "--json"], io);
    return { code, report: out.length ? JSON.parse(out.join("")) as SetupReport : null, err: err.join("") };
  };
  return { root, io, run };
}

/** Each agent's two rows: the MCP entry, then the tex skill link. */
const both = (agent: string, row: Record<string, unknown>, skill: Record<string, unknown> = row) => [{ agent, ...row }, { agent, item: "skill", ...skill }];

/** Every file under the home with its bytes; lock and receipt directories that are empty do not count. */
function tree(root: string): Record<string, string> {
  const files: Record<string, string> = {};
  const walk = (dir: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, e.name);
      if (e.isSymbolicLink()) files[relative(root, path)] = `link ${readlinkSync(path)}`;
      else if (e.isDirectory()) walk(path); else files[relative(root, path)] = readFileSync(path, "latin1");
    }
  };
  walk(root);
  return files;
}

for (const agent of SETUP_TARGETS) {
  const { file, body } = CONFIGS[agent];
  test(`AC4 ${agent}: preview changes nothing; --apply then --undo restores the config byte for byte`, async () => {
    const h = home({ [file]: body });
    const before = tree(h.root);
    const preview = await h.run(agent);
    expect(preview.code).toBe(0);
    expect(preview.report).toMatchObject({ mode: "preview", applied: false, actions: both(agent, { change: "add" }) });
    expect(preview.report?.actions[0]?.file).toBe(join(h.root, file));
    expect(tree(h.root)).toEqual(before);

    const applied = await h.run(agent, "--apply");
    expect(applied.report).toMatchObject({ mode: "apply", applied: true, actions: both(agent, { change: "add" }) });
    const written = readFileSync(join(h.root, file), "utf8");
    expect(written).not.toBe(body);
    expect(written).toContain(join("bin", "atex.js"));
    if (body.includes("other")) expect(written).toContain("other");
    expect(Object.keys(tree(h.root)).filter(f => f.startsWith(join("state", "atex", "setup")))).toHaveLength(1);
    expect((await h.run(agent, "--apply")).report).toMatchObject({ applied: false, actions: both(agent, { change: "unchanged" }) });

    const undone = await h.run(agent, "--undo");
    expect(undone.report).toMatchObject({ mode: "undo", applied: true, actions: both(agent, { change: "removed" }) });
    expect(tree(h.root)).toEqual(before);
    expect((await h.run(agent, "--undo")).report).toMatchObject({ applied: false, actions: both(agent, { change: "unchanged", code: "no-receipt" }) });
  });
}

test("AC4: a config that did not exist is created by --apply and gone again after --undo", async () => {
  const h = home();
  const before = tree(h.root);
  expect((await h.run("claude", "--apply")).report?.applied).toBe(true);
  expect(JSON.parse(readFileSync(join(h.root, ".claude.json"), "utf8")).mcpServers.atex.args.at(-1)).toBe("mcp");
  await h.run("claude", "--undo");
  expect(tree(h.root)).toEqual(before);
});

test("all covers the user-level agents and is all or nothing: one refused config leaves the others untouched", async () => {
  const h = home({ ".claude.json": CONFIGS.claude.body, ".qwen/settings.json": "{ not json" });
  const before = tree(h.root);
  const refused = await h.run("all", "--apply");
  expect(refused.code).toBe(2);
  expect(refused.report?.applied).toBe(false);
  expect(refused.report?.actions.map(a => a.agent)).toEqual((["claude", "codex", "kimi", "pi", "qwen", "jcode"] as const).flatMap(a => [a, a]));
  expect(refused.report?.actions.find(a => a.agent === "qwen" && !a.item)).toMatchObject({ change: "refused", code: "invalid-configuration" });
  expect(tree(h.root)).toEqual(before);

  writeFileSync(join(h.root, ".qwen", "settings.json"), CONFIGS.qwen.body);
  const fixed = tree(h.root);
  expect((await h.run("all", "--apply")).report).toMatchObject({ applied: true, notes: [expect.stringContaining("atex setup agy")] });
  expect(existsSync(join(h.root, "ws", ".agents"))).toBe(false);
  await h.run("all", "--undo");
  expect(tree(h.root)).toEqual(fixed);
});

test("a refusal that only shows while writing stops all there and is reported as partial; a second run and --undo finish the job", async () => {
  const h = home({ ".claude.json": CONFIGS.claude.body, ".codex/config.toml": CONFIGS.codex.body, ".qwen/settings.json": CONFIGS.qwen.body });
  // The preview takes no lock, so this refusal shows only while writing, after claude, codex, kimi and pi.
  const lock = join(h.root, ".qwen", "settings.json.agent-hosts.lock");
  writeFileSync(lock, "");
  const before = tree(h.root);
  const stopped = await h.run("all", "--apply");
  expect(stopped.code).toBe(3);
  expect(stopped.report).toMatchObject({ applied: true, notes: [expect.any(String), expect.stringContaining("stopped at qwen")] });
  expect(stopped.report?.actions.map(a => [a.agent, a.change, a.code])).toEqual([
    ...["claude", "codex", "kimi", "pi"].flatMap(a => [[a, "add", undefined], [a, "add", undefined]]),
    ["qwen", "refused", "lock-held"], ["qwen", "unchanged", "not-attempted"], ["jcode", "unchanged", "not-attempted"], ["jcode", "unchanged", "not-attempted"],
  ]);
  expect(stopped.report?.actions[8]?.file).toBe(lock);
  expect(tree(h.root)[".qwen/settings.json"]).toBe(CONFIGS.qwen.body);
  expect(existsSync(join(h.root, ".jcode"))).toBe(false);
  const human = await main(["setup", "all", "--apply", "--color=never"], { ...h.io, out: () => {}, err: () => {} });
  expect(human).toBe(3);

  // With the lock gone a second run writes only what is missing, and --undo returns every earlier file to its bytes.
  rmSync(lock);
  const again = await h.run("all", "--apply");
  expect(again.code).toBe(0);
  expect(again.report?.actions.map(a => a.change)).toEqual([...Array(8).fill("unchanged"), "add", "add", "add", "add"]);
  expect((await h.run("all", "--undo")).code).toBe(0);
  const after = tree(h.root);
  for (const file of Object.keys(before).filter(file => file !== relative(h.root, lock))) expect(after[file]).toBe(before[file]!);
});

test("the entry an agent edited after --apply is left alone by --undo, which names the file", async () => {
  const h = home({ ".claude.json": CONFIGS.claude.body });
  await h.run("claude", "--apply");
  const file = join(h.root, ".claude.json");
  writeFileSync(file, readFileSync(file, "utf8").replace('"mcp"]', '"mcp","--edited"]'));
  const edited = readFileSync(file, "utf8");
  const undone = await h.run("claude", "--undo");
  expect(undone.code).toBe(2);
  expect(undone.report?.actions[0]).toMatchObject({ change: "refused", file });
  expect(readFileSync(file, "utf8")).toBe(edited);
});

test("usage: an unknown agent, a missing agent and --apply with --undo exit 2 and write nothing", async () => {
  const h = home();
  const before = tree(h.root);
  for (const args of [["emacs"], [], ["claude", "--apply", "--undo"], ["claude", "codex"]]) {
    const got = await h.run(...args);
    expect(got.code).toBe(2);
    expect(got.report).toBeNull();
    expect(got.err).toContain("atex setup:");
  }
  expect(tree(h.root)).toEqual(before);
});

test("human output names each file, the entry and the command that applies the preview", async () => {
  const h = home();
  const out: string[] = [];
  expect(await main(["setup", "codex", "--color=never"], { ...h.io, out: t => { out.push(t); } })).toBe(0);
  const text = out.join("");
  expect(text).toContain(`codex: would add ${join(h.root, ".codex", "config.toml")}`);
  expect(text).toContain("atex setup codex --apply");
});

test("#71: a blocked apply shows its planned rows as pending and says nothing was written; every other output stays as it was", async () => {
  const h = home({ ".claude.json": CONFIGS.claude.body, ".codex/skills/tex/SKILL.md": "mine\n" });
  const before = tree(h.root);
  const human = async (...args: string[]) => {
    const out: string[] = [];
    const code = await main(["setup", ...args, "--color=never"], { ...h.io, out: t => { out.push(t); }, stdout: { env: { LANG: "C.UTF-8" } } });
    return { code, text: out.join("") };
  };
  /** The mark and the change of each row, without its path. */
  const rows = (text: string) => [...text.matchAll(/^ *(\S+) +(claude|codex)( skill)?: (.*?) \//gm)].map(m => `${m[1]} ${m[2]}${m[3] ?? ""}: ${m[4]}`);
  const NOTHING = "nothing was written";

  const blocked = await human("codex", "--apply");
  expect(blocked.code).toBe(2);
  expect(rows(blocked.text)).toEqual(["~ codex: would add", "✗ codex skill: refused"]);
  expect(blocked.text.split(NOTHING)).toHaveLength(2);
  const all = await human("all", "--apply");
  expect(all.code).toBe(2);
  expect(rows(all.text)).toEqual(["~ claude: would add", "~ claude skill: would add", "~ codex: would add", "✗ codex skill: refused"]);
  expect(all.text.split(NOTHING)).toHaveLength(2);
  expect(tree(h.root)).toEqual(before);

  const others = [await human("claude"), await human("claude", "--apply"), await human("claude", "--apply"), await human("claude", "--undo"), await human("codex")];
  expect(others.map(o => o.code)).toEqual([0, 0, 0, 0, 2]);
  expect(others.map(o => rows(o.text))).toEqual([
    ["~ claude: would add", "~ claude skill: would add"],
    ["✓ claude: add", "✓ claude skill: add"],
    ["✓ claude: unchanged", "✓ claude skill: unchanged"],
    ["✓ claude: removed", "✓ claude skill: removed"],
    ["~ codex: would add", "✗ codex skill: refused"],
  ]);
  for (const o of others) expect(o.text).not.toContain(NOTHING);

  // Stopped partway: what was written before the refusal stays shown as done.
  writeFileSync(join(h.root, ".claude.json.agent-hosts.lock"), "");
  const stopped = await human("claude", "--apply");
  expect(stopped.code).toBe(3);
  expect(stopped.text).not.toContain(NOTHING);

  rmSync(join(h.root, ".claude.json.agent-hosts.lock"));
  rmSync(join(h.root, ".codex/skills/tex"), { recursive: true });
  writeFileSync(join(h.root, ".codex/config.toml.agent-hosts.lock"), "");
  const partway = await human("all", "--apply");
  expect(partway.code).toBe(3);
  expect(rows(partway.text)).toEqual(["✓ claude: add", "✓ claude skill: add", "✗ codex: refused"]);
  expect(partway.text).toContain("codex skill: unchanged (not-attempted)");
  expect(partway.text).not.toContain(NOTHING);
  rmSync(join(h.root, ".codex/config.toml.agent-hosts.lock"));

  // Blocked with nothing left to add: the entries are in place and only a skill folder is refused.
  expect((await human("codex", "--apply")).code).toBe(0);
  rmSync(join(h.root, ".codex/skills/tex"), { recursive: true });
  mkdirSync(join(h.root, ".codex/skills/tex"));
  writeFileSync(join(h.root, ".codex/skills/tex/SKILL.md"), "mine\n");
  const settled = await human("codex", "--apply");
  expect(settled.code).toBe(2);
  expect(rows(settled.text)).toEqual(["✓ codex: unchanged", "✗ codex skill: refused"]);
  expect(settled.text.split(NOTHING)).toHaveLength(2);
  // The report says so too, and only then.
  expect((await h.run("codex", "--apply")).report).toMatchObject({ applied: false, blocked: true });
  const inPlace = (await h.run("claude", "--apply")).report;
  expect(inPlace).toMatchObject({ applied: false });
  expect(inPlace).not.toHaveProperty("blocked");
  expect((await human("claude", "--undo")).code).toBe(0);

  // A compiled build that wrote the entry and refused only the link.
  const spy = spyOn(compiled, "compiledBuild").mockReturnValue(true);
  try {
    const written = await human("claude", "--apply");
    expect(written.code).toBe(2);
    expect(rows(written.text)).toEqual(["✓ claude: add", "✗ claude skill: refused"]);
    expect(written.text).not.toContain(NOTHING);
    const blockedToo = await human("codex", "--apply");
    expect(blockedToo.code).toBe(2);
    // The entry written above names another command, so this build would replace it.
    expect(rows(blockedToo.text)).toEqual(["~ codex: would replace", "✗ codex skill: refused"]);
  } finally { spy.mockRestore(); }
});

test("#60: a compiled build registers its executable for every agent, refuses only the skill link, and undoes both", async () => {
  const h = home(Object.fromEntries(Object.values(CONFIGS).map(c => [c.file, c.body])));
  const before = tree(h.root);
  const spy = spyOn(compiled, "compiledBuild").mockReturnValue(true);
  try {
    const preview = await h.run("all");
    expect(preview.code).toBe(2);
    expect(preview.report?.entry).toEqual({ command: process.execPath, args: ["mcp"] });
    expect(tree(h.root)).toEqual(before);
    const applied = await h.run("all", "--apply");
    expect(applied.code).toBe(2);
    expect(applied.report).toMatchObject({ applied: true, notes: [expect.stringContaining("user-level agents")] });
    const agents = SETUP_TARGETS.filter(a => a !== "agy");
    expect(applied.report?.actions).toMatchObject(agents.flatMap(agent => both(agent, { change: "add" }, { change: "refused", code: "compiled-build" })));
    for (const row of applied.report?.actions.filter(a => a.item === "skill") ?? []) {
      expect(row.reason).toContain(`atex setup ${row.agent} --apply from the npm package`);
      expect(row.reason).toContain("asuite sync --tools atex --apply");
      expect(existsSync(row.file)).toBe(false);
    }
    expect(JSON.parse(readFileSync(join(h.root, ".claude.json"), "utf8")).mcpServers.atex).toMatchObject({ command: process.execPath, args: ["mcp"] });
    // Nothing is rewritten by a second run, and undo is never refused.
    expect((await h.run("all", "--apply")).report?.applied).toBe(false);
    expect((await h.run("all", "--undo")).code).toBe(0);
    for (const { file, body } of Object.values(CONFIGS)) expect(readFileSync(join(h.root, file), "utf8")).toBe(body);
  } finally { spy.mockRestore(); }
});

test("#60: in a compiled build a skill folder atex does not own blocks the apply, as in the npm package", async () => {
  const h = home({ ".claude.json": CONFIGS.claude.body, ".codex/skills/tex/SKILL.md": "mine\n" });
  const before = tree(h.root);
  const spy = spyOn(compiled, "compiledBuild").mockReturnValue(true);
  try {
    const applied = await h.run("all", "--apply");
    expect(applied).toMatchObject({ code: 2, report: { applied: false } });
    expect(applied.report?.actions.find(a => a.agent === "codex" && a.item === "skill")).toMatchObject({ change: "refused", code: "unmanaged-skill-target" });
    expect(tree(h.root)).toEqual(before);
  } finally { spy.mockRestore(); }
});

test("#60: in a compiled build another refusal still blocks the apply, and --undo removes a link the npm package made", async () => {
  const h = home({ ".claude.json": CONFIGS.claude.body, ".codex/config.toml": "not [ toml" });
  expect((await h.run("claude", "--apply")).code).toBe(0);
  const linked = tree(h.root);
  const spy = spyOn(compiled, "compiledBuild").mockReturnValue(true);
  try {
    expect((await h.run("all", "--apply")).report?.applied).toBe(false);
    expect(tree(h.root)).toEqual(linked);
    expect((await h.run("claude", "--undo")).report?.actions).toMatchObject(both("claude", { change: "removed" }));
    expect(existsSync(join(h.root, ".claude/skills/tex"))).toBe(false);
    // The preview still names the command that writes the MCP entry.
    const text = async () => {
      const out: string[] = [];
      expect(await main(["setup", "claude", "--color=never"], { ...h.io, out: t => { out.push(t); }, stdout: { env: { LANG: "C.UTF-8" } } })).toBe(2);
      return out.join("");
    };
    expect(await text()).toMatch(/\n +→ +atex setup claude --apply\n/);
    // Once the entry is there, an apply would change nothing and is not suggested.
    await h.run("claude", "--apply");
    expect(await text()).not.toContain("→");
  } finally { spy.mockRestore(); }
});
