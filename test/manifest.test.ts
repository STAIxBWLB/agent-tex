// P8 (issue #9) T3: atex manifest.
import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { main, type Io } from "../src/cli.ts";
import { IMAGE } from "../src/image.ts";
import { manifest } from "../src/manifest.ts";
import { TOOLS } from "../src/mcp-tools.ts";
import pkg from "../package.json";
import { project } from "./helpers.ts";

function cli(cwd: string) {
  const out: string[] = [];
  const io: Io = { out: t => { out.push(t); }, err: () => {}, exec: async () => { throw new Error("manifest starts no process"); }, cwd, env: {} };
  return { io, out };
}

test("AC5: atex manifest --json needs no project and no container runtime", async () => {
  const run = cli(project({}));
  expect(await main(["manifest", "--json"], run.io)).toBe(0);
  const value = JSON.parse(run.out.join(""));
  expect(value).toEqual(manifest());
  expect(value).toMatchObject({ v: 1, name: "atex", version: pkg.version, formats: { atexConfig: 1, atexProtocol: 1, atexReceipt: 1 }, image: { digest: IMAGE.digest, tag: IMAGE.tag } });
  expect(value.image.ref).toContain(IMAGE.digest);
  expect(value.mcp.tools.map((t: { name: string }) => t.name)).toEqual(TOOLS.map(t => t.name));
  expect(value.mcp.tools.filter((t: { readOnly: boolean }) => t.readOnly).map((t: { name: string }) => t.name)).toEqual(["atex_log", "atex_compare", "atex_env_check", "atex_manifest"]);
});

test("the manifest's command list is the help table: every name has a help page, and the new commands are in it", async () => {
  const names = manifest().commands.map(c => c.name);
  expect(names).toEqual(expect.arrayContaining(["build", "check", "render", "mcp", "setup", "manifest", "pack", "watch"]));
  for (const name of names) expect(await main(["help", ...name.split(" ")], cli(project({})).io)).toBe(0);
  const human = cli(project({}));
  expect(await main(["manifest", "--color=never"], human.io)).toBe(0);
  expect(human.out.join("")).toContain(`version:   ${pkg.version}`);
  expect(await main(["manifest", "extra"], human.io)).toBe(2);
});

test("#49: manifest skills are package paths, the agent-suite shape, and each ships its SKILL.md in the packed tarball", () => {
  expect(manifest().skills).toEqual(["skills/tex"]);
  const packed = spawnSync(process.execPath, ["pm", "pack", "--dry-run"], { cwd: join(import.meta.dir, ".."), encoding: "utf8", timeout: 60_000 });
  expect(packed.status).toBe(0);
  const files = new Set(packed.stdout.split("\n").map(line => /^packed \S+ (\S+)$/.exec(line.trim())?.[1]).filter(Boolean));
  for (const path of manifest().skills) expect(files.has(`${path}/SKILL.md`)).toBe(true);
});
