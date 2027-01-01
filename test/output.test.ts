import { expect, test } from "bun:test";
import { main, type Io } from "../src/cli.ts";
import { renderBuild, renderError, renderWarning, type OutputStream } from "../src/output.ts";

const utf8 = { LANG: "C.UTF-8", TERM: "xterm" };
const esc = String.fromCharCode(27);

function capture(stdout: OutputStream = {}, stderr: OutputStream = {}) {
  const output = { out: "", err: "" };
  const io: Io = {
    stdout: { env: utf8, ...stdout },
    stderr: { env: utf8, ...stderr },
    out: text => { output.out += text; },
    err: text => { output.err += text; },
    exec: async () => ({ code: 127, stdout: "", stderr: "" }),
  };
  return { io, output };
}

test("help uses aligned command rows and command-specific flags and examples", async () => {
  const overview = capture();
  expect(await main(["--help"], overview.io)).toBe(0);
  const rows = overview.output.out.split("\n");
  expect(rows).toContain("▸ Commands");
  expect(rows.find(line => line.includes("Build a PDF"))).toBe("  atex build           Build a PDF in the pinned container");
  expect(rows).toContain("  atex env check       Check the container runtime and pinned image");
  expect(rows.every(line => Bun.stringWidth(line) <= 80)).toBe(true);

  const detail = capture();
  expect(await main(["help", "env", "check"], detail.io)).toBe(0);
  expect(detail.output.out).toContain("▸ Usage\n  atex env check [--json]\n");
  expect(detail.output.out).toContain("▸ Example\n  atex env check --json\n");
});

test("auto color follows each stream and NO_COLOR disables it on a TTY", async () => {
  const help = capture({ isTTY: true }, { isTTY: false });
  expect(await main(["--help"], help.io)).toBe(0);
  expect(help.output.out).toContain(esc);
  expect(await main(["unknown"], help.io)).toBe(2);
  expect(help.output.err).toBe("atex: unknown command or argument: unknown\n  → atex --help\n");

  const noColor = capture({ isTTY: true, env: { ...utf8, NO_COLOR: "1" } });
  await main(["--help"], noColor.io);
  expect(noColor.output.out).not.toContain(esc);
  expect(renderError("problem", "atex --help", { isTTY: true, env: utf8 })).toContain(esc);

  const pipe = capture({ isTTY: false, env: { ...utf8, FORCE_COLOR: "1" } });
  await main(["--help"], pipe.io);
  expect(pipe.output.out).toContain(esc);
});

test("a warning on stderr uses the warning marker, not the failure one", () => {
  expect(renderWarning("skipped a.tex", "split it", { isTTY: true, env: { ...utf8, NO_COLOR: "1" } }, "atex check")).toBe("  ⚠  atex check: skipped a.tex\n    →  split it\n");
});

test("explicit color is validated and JSON stays byte-identical with color forced", async () => {
  const invalid = capture();
  expect(await main(["--color=bad", "env", "check"], invalid.io)).toBe(2);
  expect(invalid.output.err).toContain("use auto, always or never");

  const plain = capture();
  const forced = capture({ isTTY: true, env: { ...utf8, FORCE_COLOR: "1" } });
  expect(await main(["env", "check", "--json"], plain.io)).toBe(3);
  expect(await main(["--color=always", "env", "check", "--json"], forced.io)).toBe(3);
  expect(forced.output.out).toBe(plain.output.out);
  expect(forced.output.out).not.toContain(esc);
});

test("build output reports each PDF and its receipt", () => {
  const text = renderBuild(["out/paper.pdf", "out/slides.pdf"], [2, null], "abcd", { env: utf8 });
  expect(text).toContain("✓  out/paper.pdf (2 pages)\n");
  expect(text).toContain("✓  out/slides.pdf (? pages)\n");
  expect(text).toContain("receipt:  abcd\n");
});
