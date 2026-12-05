// P8 (issue #9) T4: the check script printed in docs/ahub.md, run as written against a sample project.
import { expect, test } from "bun:test";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { env, project } from "./helpers.ts";

const script = /```sh\n([\s\S]*?)```/.exec(readFileSync(join(import.meta.dir, "..", "docs", "ahub.md"), "utf8"))![1]!;
const STUB = join(import.meta.dir, "fixtures", "ahub", "atex-stub.ts");
const PAPER = "\\documentclass{article}\n\\begin{document}\nSee \\cite{missing}.\n\\end{document}\n";
const UNDEFINED = "LaTeX Warning: Citation `missing' on page 1 undefined on input line 3.\n";

function gate(log: string, pass: "argument" | "cwd") {
  const root = project({ "paper/paper.tex": PAPER, "bin/atex": `#!/bin/sh\nexec bun ${JSON.stringify(STUB)} "$@"\n`, "check-paper.sh": script });
  chmodSync(join(root, "bin", "atex"), 0o755);
  writeFileSync(join(root, "before"), "");
  const run = Bun.spawnSync(["sh", join(root, "check-paper.sh"), ...(pass === "argument" ? ["paper"] : [])], {
    cwd: pass === "argument" ? root : join(root, "paper"),
    env: { PATH: `${join(root, "bin")}:${process.env.PATH}`, HOME: root, ...env(root), ATEX_STUB_LOG: log },
  });
  return { code: run.exitCode, out: run.stdout.toString(), err: run.stderr.toString() };
}

test("AC6: the docs/ahub.md check script exits nonzero on a blocking finding and 0 without one", () => {
  const blocked = gate(UNDEFINED, "argument");
  expect(blocked.err).toBe("");
  expect(blocked.code).toBe(1);
  const report = JSON.parse(blocked.out);
  expect(report.findings.filter((f: { severity: string }) => f.severity === "blocking").map((f: { code: string }) => f.code)).toContain("undefined-citation");
  const clean = gate("", "cwd");
  expect(clean.code).toBe(0);
  expect(JSON.parse(clean.out).counts.blocking).toBe(0);
});
