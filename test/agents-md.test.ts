import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT_BUDGET = 12_000; // bytes, generated blocks included (#57)
const CLIENT_LIMIT = 32 * 1024; // bytes an agent client reads across all instruction files
const bytes = (text: string) => Buffer.byteLength(text, "utf8");
const agents = readFileSync(join(import.meta.dir, "../AGENTS.md"), "utf8");

/** What a client assembles: each file under a header with its path, joined by a separator. */
const assembled = (personal: string, root: string) =>
  [`# Instructions from /synthetic/home/AGENTS.md\n\n${personal}`, `# Instructions from /synthetic/project/AGENTS.md\n\n${root}`].join("\n\n---\n\n");
const fits = (personal: string, root: string) => bytes(root) <= ROOT_BUDGET && bytes(assembled(personal, root)) <= CLIENT_LIMIT;

test("AGENTS.md stays within its budget and fits beside a 12 KiB personal file", () => {
  expect(bytes(agents)).toBeLessThanOrEqual(ROOT_BUDGET);
  expect(fits("p".repeat(12 * 1024), agents)).toBe(true);
});

test("an oversized root or personal file is detected, counted in bytes", () => {
  expect(fits("", "r".repeat(ROOT_BUDGET))).toBe(true);
  expect(fits("", "r".repeat(ROOT_BUDGET + 1))).toBe(false);
  expect(fits("", "가".repeat(ROOT_BUDGET / 3 + 1))).toBe(false);
  expect(fits("p".repeat(CLIENT_LIMIT), agents)).toBe(false);
  // At the limit the headers and the separator count: one byte more fails though the two bodies alone still fit.
  const root = "r".repeat(ROOT_BUDGET);
  const room = 20_664; // 32,768 - 12,000 - 104 bytes of framing, written out so that assembled() cannot move it
  expect(fits("p".repeat(room), root)).toBe(true);
  expect(fits("p".repeat(room + 1), root)).toBe(false);
  expect(room + 1 + ROOT_BUDGET).toBeLessThan(CLIENT_LIMIT);
});
