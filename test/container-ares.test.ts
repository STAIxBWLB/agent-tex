// Container tests for P9 (issue #10): opt-in, they run only with ATEX_TEST_IMAGE (CI sets atex:test after building it).
import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sha256 } from "../src/ares/inputs.ts";
import { main, type Io } from "../src/cli.ts";
import { exec } from "../src/env.ts";
import { aresStudy, tree } from "./ares-study.ts";
import { env } from "./helpers.ts";

const IMAGE = process.env.ATEX_TEST_IMAGE;
const CLI = process.env.ATEX_TEST_CLI ?? "docker";
const LONG = 600_000;

async function ares(study: string, args: string[]) {
  const [repo, tag] = IMAGE!.split(":");
  const work = realpathSync(mkdtempSync(join(tmpdir(), "atex-ares-out-")));
  let out = "";
  let err = "";
  const io: Io = {
    out: t => { out += t; }, err: t => { err += t; }, exec,
    cli: CLI, image: { repo: repo!, tag: tag ?? "latest", digest: "" }, cwd: work, env: env(work),
  };
  const code = await main(["ares", "build", study, "--out", "paper.pdf", ...args, "--json"], io);
  return { code, err, work, json: out ? JSON.parse(out) : null };
}

describe.skipIf(!IMAGE)("atex ares build in the container", () => {
  test("AC1/AC4/AC5: the synthetic study builds in article and acmart, every sentence survives, the study is untouched", async () => {
    const study = aresStudy();
    const before = tree(study);
    for (const template of ["article", "acmart"]) {
      const r = await ares(study, ["--template", template]);
      if (r.code !== 0) console.error(r.err, JSON.stringify(r.json?.findings));
      expect(r.code).toBe(0);
      expect(r.json.findings.filter((f: { code: string }) => f.code === "dropped-sentence")).toEqual([]);
      expect(r.json.receipt).toMatchObject({ template, evidenceSha256: sha256(readFileSync(join(study, "paper/build/evidence.json"))) });
      expect(r.json.receipt.outputs[0].sha256).toBe(sha256(readFileSync(join(r.work, "paper.pdf"))));
    }
    expect(tree(study)).toEqual(before);
  }, LONG);

  test("AC3: a key pandoc reads from the manuscript but the bibliography lacks fails with unknown-cite-key", async () => {
    const r = await ares(aresStudy(m => m.replace("a fixed seed.", "a fixed seed [@nokey].")), []);
    expect(r.code).toBe(1);
    expect(r.err).toContain("unknown-cite-key: nokey");
    expect(existsSync(join(r.work, "paper.pdf"))).toBe(false);
  }, LONG);
});
