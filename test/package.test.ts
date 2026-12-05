import { expect, test } from "bun:test";
import { PACKAGE } from "../src/index.ts";
import pkg from "../package.json";

test("package name matches the export", () => {
  expect(PACKAGE).toBe(pkg.name);
  // Runtime dependencies: exact-pinned first-party @staix/* packages only (AGENTS.md, scripts/check-boundary.ts).
  expect((pkg as { dependencies?: Record<string, string> }).dependencies ?? {}).toEqual({ "@staix/agent-hosts": "0.7.0", "@staix/cli-output": "0.1.6", "@staix/mcp-stdio": "1.4.1" });
});
