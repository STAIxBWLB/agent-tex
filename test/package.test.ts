import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { project } from "./helpers.ts";
import { PACKAGE } from "../src/index.ts";
import pkg from "../package.json";

test("package name matches the export", () => {
  expect(PACKAGE).toBe(pkg.name);
  // Runtime dependencies: exact-pinned first-party @staix/* packages only (AGENTS.md, scripts/check-boundary.ts).
  expect((pkg as { dependencies?: Record<string, string> }).dependencies ?? {}).toEqual({ "@staix/agent-hosts": "0.7.1", "@staix/cli-output": "0.1.6", "@staix/mcp-stdio": "1.4.1" });
});

test("the bootstrap guard and the README name the Bun floor that engines.bun declares", () => {
  const read = (file: string) => readFileSync(join(import.meta.dir, "..", file), "utf8");
  expect(read("bin/atex.js")).toContain(`atex: Bun ${pkg.engines.bun} is required`);
  expect(read("README.md")).toContain(`Requires Bun ${pkg.engines.bun.replace(">=", "")} or later`);
});

test("the bootstrap refuses a Bun below the declared floor and loads the CLI from the floor on", () => {
  const root = project({ "bun.ts": 'Object.defineProperty(process, "versions", { value: { ...process.versions, bun: process.env.FAKE_BUN } });' });
  const run = (version: string) => {
    const r = Bun.spawnSync([process.execPath, "--preload", join(root, "bun.ts"), join(import.meta.dir, "../bin/atex.js"), "--version"], { cwd: root, env: { ...process.env, FAKE_BUN: version } });
    return { code: r.exitCode, out: r.stdout.toString().trim(), err: r.stderr.toString() };
  };
  const floor = pkg.engines.bun.replace(">=", "");
  const [major, minor] = floor.split(".").map(Number) as [number, number];
  for (const old of [`${major}.${minor - 1}.99`, `${major - 1}.99.0`]) {
    expect(run(old)).toMatchObject({ code: 3, out: "", err: expect.stringContaining(`atex: Bun ${pkg.engines.bun} is required`) });
  }
  for (const ok of [floor, `${floor}-canary.1`, `${major}.${minor + 1}.0`, `${major + 1}.0.0`]) expect(run(ok)).toEqual({ code: 0, out: pkg.version, err: "" });
});
