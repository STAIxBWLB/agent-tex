import { expect, test } from "bun:test";
import { readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { build } from "../../src/build.ts";
import { exec } from "../../src/env.ts";
import { imageRef } from "../../src/image.ts";
import { sshArgv } from "../../src/executor/ssh.ts";
import { DOC, env, project } from "../helpers.ts";

const tag = process.env.ATEX_EXECUTOR_TEST_IMAGE;
const host = process.env.ATEX_EXECUTOR_TEST_SSH;
const apple = process.env.ATEX_EXECUTOR_TEST_APPLE === "1";
const timeout = 600_000;
const homeListing = () => exec(sshArgv(host!, ["find", ".", "-print"]), { timeoutMs: 20_000 });

test.skipIf(!host && !apple)("live: matching PDF text and pages, isolated build, no project or remote home artifacts", async () => {
  const input = DOC.replace("\nHi\n", "\nExecutor parity fixture.\n");
  const probe = [
    "import socket",
    "from pathlib import Path",
    "Path('probe-ran').touch()",
    "try: socket.create_connection(('1.1.1.1', 443), timeout=2).close()",
    "except OSError: pass",
    "else: Path('probe-connected').touch()",
  ].join("\n");
  const paper = input.replace("\\begin{document}", [
    "\\immediate\\write18{python3 probe.py}",
    "\\IfFileExists{probe-ran}{}{\\errmessage{network probe did not run}}",
    "\\IfFileExists{probe-connected}{\\errmessage{network reachable}}{}",
    "\\begin{document}",
  ].join("\n"));
  const config = project(host ? {
    "atex/config.toml": `[executors.remote]\ntype = "ssh"\nhost = ${JSON.stringify(host)}\n`,
  } : {});
  const before = host ? await homeListing() : null;
  if (before) expect(before.code).toBe(0);
  const observed: { pages: number; text: string }[] = [];
  const image = tag ? { repo: tag, tag: "test", digest: "" } : undefined;
  for (const executor of [...(host ? ["docker", "remote"] : []), ...(apple ? ["container"] : [])]) {
    const root = project({ "paper.tex": paper, "probe.py": probe, "atex.toml": 'shellEscape = "unrestricted"\ndate = "2026-01-01"\n' });
    try {
      let out = "";
      let err = "";
      const code = await build({ cwd: root, executor, json: true, env: { ...env(root), XDG_CONFIG_HOME: config } }, {
        out: text => { out += text; }, err: text => { err += text; }, image,
      });
      expect({ code, err }).toEqual({ code: 0, err: "" });
      expect(readdirSync(root).sort()).toEqual(["atex.toml", "paper.pdf", "paper.tex", "probe.py"]);
      const receipt = JSON.parse(out).receipt;
      expect(receipt.networkIsolated).toBe(true);
      const pdf = join(root, "paper.pdf");
      const runtime = executor === "container" ? "container" : "docker";
      const text = await readInContainer(runtime, imageRef(image), pdf);
      expect(text.code).toBe(0);
      observed.push({ pages: receipt.outputs[0].pages, text: text.stdout.trim() });
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(`${root}-state`, { recursive: true, force: true });
    }
  }
  const expected = { pages: 1, text: "Executor parity fixture.\n\n1" };
  expect(observed).toEqual(observed.map(() => expected));
  if (before) {
    const after = await homeListing();
    expect(after.code).toBe(0);
    expect(after.stdout.trim().split("\n").sort()).toEqual(before.stdout.trim().split("\n").sort());
  }
  rmSync(config, { recursive: true, force: true });
}, timeout);

async function readInContainer(runtime: string, image: string, pdf: string) {
  const proc = Bun.spawn([runtime, "run", "--rm", "-i", "--network", "none", "--read-only", "--tmpfs", "/tmp",
    "--cap-drop", "ALL", "--user", "1000:1000", "--cpus", "2", "--memory", "4g", image, "pdftotext", "-", "-"], {
    stdin: Bun.file(pdf), stdout: "pipe", stderr: "inherit",
  });
  const stdout = await new Response(proc.stdout).text();
  return { code: await proc.exited, stdout };
}
