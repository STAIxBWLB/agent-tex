import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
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
