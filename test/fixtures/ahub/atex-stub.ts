// Stands in for the atex executable in test/ahub.test.ts: the real CLI with a container stand-in, so the check script
// from docs/ahub.md runs the real `atex check` without a container runtime. ATEX_STUB_LOG is the TeX log of the "build".
import { main } from "../../../src/cli.ts";
import type { Runner } from "../../../src/executor/docker.ts";
import { sha256, tar } from "../../../src/protocol.ts";

const enc = new TextEncoder();
const FONTS = `name                                 type              encoding         emb sub uni object ID
------------------------------------ ----------------- ---------------- --- --- --- ---------
LTUHBM+CMR10                         Type 1            Builtin          yes yes yes      4  0
`;

const run: Runner = async (_argv, input) => {
  await input(async () => {});
  const pdf = enc.encode("%PDF-1.5 stub");
  const outputs: Record<string, string> = {
    "log/paper.log": process.env.ATEX_STUB_LOG ?? "", "check/paper.pdfinfo.txt": "Pages: 1\n", "check/paper.pdffonts.txt": FONTS,
    "check/paper.bbox.html": '<page width="10" height="10">', "check/paper.chktex.txt": "",
  };
  const result = {
    v: 1, status: "ok", steps: [{ name: "latexmk", exitCode: 0, seconds: 1, upToDate: false }], omitted: [],
    outputs: [{ variant: "default", path: "out/paper.pdf", sha256: await sha256(pdf), pages: 1 }],
    tools: Object.keys(outputs).filter(path => path.startsWith("check/")).map(path => ({ path, exitCode: 0 })),
  };
  return { code: 0, stdout: tar([["result.json", enc.encode(JSON.stringify(result))], ["out/paper.pdf", pdf], ...Object.entries(outputs).map(([path, text]) => [path, enc.encode(text)] as [string, Uint8Array])]) };
};

process.exitCode = await main(process.argv.slice(2), {
  out: text => { process.stdout.write(text); }, err: text => { process.stderr.write(text); },
  exec: async () => ({ code: 127, stdout: "", stderr: "" }), run, cli: "docker",
});
