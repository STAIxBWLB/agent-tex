// Container tests for P4 (issue #5): opt-in, they run only with ATEX_TEST_IMAGE (CI sets atex:test after building it).
import { describe, expect, test } from "bun:test";
import { cpSync, copyFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { main, type Io } from "../src/cli.ts";
import { exec } from "../src/env.ts";
import { env, project } from "./helpers.ts";

const IMAGE = process.env.ATEX_TEST_IMAGE;
const CLI = process.env.ATEX_TEST_CLI ?? "docker";
const LONG = 600_000;
const PAPER = join(import.meta.dir, "fixtures", "check", "paper");

async function atex(root: string, args: string[]) {
  const [repo, tag] = IMAGE!.split(":");
  let out = "";
  let err = "";
  const io: Io = {
    out: t => { out += t; }, err: t => { err += t; }, exec,
    cli: CLI, image: { repo: repo!, tag: tag ?? "latest", digest: "" }, cwd: root, env: env(root),
  };
  const code = await main([...args, "--json"], io);
  return { code, json: out ? JSON.parse(out) : null, err };
}

function paper(toml = ""): string {
  const root = project({ "atex.toml": toml });
  cpSync(PAPER, root, { recursive: true });
  return root;
}

const codes = (report: { findings: { code: string }[] }) => [...new Set(report.findings.map(f => f.code))].sort();

describe.skipIf(!IMAGE)("atex check, render and compare in the container", () => {
  test("AC3/AC7: blocking findings exit 1 with every code; warnings alone exit 0; text over the page edge is flagged", async () => {
    const root = paper();
    const bad = await atex(root, ["check"]);
    expect(bad.code).toBe(1);
    expect(codes(bad.json)).toEqual(["outside-page-box", "undefined-citation", "undefined-reference", "unknown-cite-key", "unused-bib-entry"]);
    expect(bad.json.findings.find((f: { code: string }) => f.code === "outside-page-box")).toMatchObject({ page: 1, severity: "warning" });

    const tex = join(root, "paper.tex");
    writeFileSync(tex, readFileSync(tex, "utf8").replace("See Section~\\ref{sec:missing}, a", "A").replace(" and a missing one~\\cite{unknownkey}", ""));
    const warn = await atex(root, ["check"]);
    expect(warn.code).toBe(0);
    expect(codes(warn.json)).toEqual(["outside-page-box", "unused-bib-entry"]);
  }, LONG);

  test("AC4: over maxPages fails; with bodyEndLabel the references page does not count", async () => {
    const over = await atex(paper("[check]\nmaxPages = 2\nblocking = [\"page-limit\"]\n"), ["check"]);
    expect(over.code).toBe(1);
    expect(over.json.findings.filter((f: { severity: string }) => f.severity === "blocking"))
      .toEqual([expect.objectContaining({ code: "page-limit", page: 3 })]);
    const body = await atex(paper("[check]\nmaxPages = 2\nbodyEndLabel = \"body-end\"\nblocking = [\"page-limit\"]\n"), ["check"]);
    expect(body.code).toBe(0);
    expect(body.json.pages).toEqual({ default: 3 });
  }, LONG);

  test("AC5: render writes PNGs outside the project folder and returns their paths", async () => {
    const root = paper();
    const r = await atex(root, ["render", "--pages", "1-2", "--dpi", "50", "--sheet"]);
    expect(r.code).toBe(0);
    expect(r.json.pages.map((p: { page: number }) => p.page)).toEqual([1, 2]);
    for (const p of [...r.json.pages.map((x: { path: string }) => x.path), r.json.sheet]) {
      expect(p.startsWith(root + "/")).toBe(false);
      expect(readFileSync(p).subarray(1, 4).toString()).toBe("PNG");
    }
  }, LONG);

  test("AC6: two builds of the same source compare as unchanged; one edited sentence flags its page", async () => {
    const root = paper();
    expect((await atex(root, ["build", "--fresh"])).code).toBe(0);
    copyFileSync(join(root, "paper.pdf"), join(root, "first.pdf"));
    expect((await atex(root, ["build", "--fresh"])).code).toBe(0);
    const same = await atex(root, ["compare", "first.pdf", "paper.pdf", "--threshold", "1"]);
    expect(same.code).toBe(0);
    expect(same.json).toMatchObject({ status: "same", changed: [] });

    const tex = join(root, "paper.tex");
    writeFileSync(tex, readFileSync(tex, "utf8").replace("Body page two.", "Body page two, now with an edited sentence."));
    expect((await atex(root, ["build"])).code).toBe(0);
    const changed = await atex(root, ["compare", "first.pdf", "paper.pdf", "--threshold", "0.99"]);
    expect(changed.code).toBe(1);
    expect(changed.json).toMatchObject({ status: "changed", changed: [2] });
  }, LONG);
});

describe.skipIf(!IMAGE)("atex adopt parity flow in the container (issue #8)", () => {
  test("AC3/AC5: the adopted multi-file fixture builds, matches its reference PDF's page count, and its latexmkrc never runs", async () => {
    const root = project({});
    cpSync(join(import.meta.dir, "fixtures", "adopt", "article"), root, { recursive: true });
    const adopted = await atex(root, ["adopt", ".", "--apply"]);
    expect(adopted.json.status).toBe("applied");
    const built = await atex(root, ["build", "--out", "atex-build"]);
    expect(built.code).toBe(0);
    expect(existsSync(join(root, "ATEX_LATEXMKRC_RAN"))).toBe(false);
    const parity = await atex(root, ["compare", "main.pdf", "atex-build/main.pdf"]);
    expect(parity.code).toBe(0);
    expect(parity.json.a.pages).toBe(parity.json.b.pages);
    expect(parity.json.a.pages).toBeGreaterThan(0);
    // The unused-file report sees what the build read.
    const after = await atex(root, ["adopt", "."]);
    expect(after.json.unused).toEqual([]);
  }, LONG);
});

describe.skipIf(!IMAGE)("venue rules in the container (issue #14)", () => {
  const VENUE = join(import.meta.dir, "fixtures", "venue");
  const venueCodes = (report: { findings: { code: string }[] }) => codes(report).filter(c => ["identity-string", "pdf-author-metadata", "acknowledgments-present", "identifying-link", "page-size"].includes(c));

  test("AC2: the identifying fixture is flagged from the real PDF, never echoing the identity strings; the clean source clears it", async () => {
    const root = project({});
    cpSync(join(VENUE, "anonymous"), root, { recursive: true });
    const bad = await atex(root, ["check"]);
    expect(bad.code).toBe(1);
    expect(venueCodes(bad.json)).toEqual(["acknowledgments-present", "identifying-link", "identity-string", "pdf-author-metadata"]);
    const identity = bad.json.findings.filter((f: { code: string }) => f.code === "identity-string").map((f: { message: string }) => f.message);
    expect(identity).toContain("identity entry 0 appears in the PDF Author field");
    expect(identity.some((m: string) => /identity entry \d appears in the text of page \d/.test(m))).toBe(true);
    expect(JSON.stringify(bad.json)).not.toMatch(/Ada Example|Example University/);
    const clean = await atex(root, ["check", "clean.tex"]);
    expect(venueCodes(clean.json)).toEqual([]);
  }, LONG);

  test("AC5: an A4 build of a letter venue yields page-size", async () => {
    const root = project({});
    cpSync(join(VENUE, "a4"), root, { recursive: true });
    const a4 = await atex(root, ["check"]);
    expect(a4.code).toBe(1);
    expect(a4.json.findings.filter((f: { code: string }) => f.code === "page-size")).toMatchObject([{ page: 1, severity: "blocking" }]);
  }, LONG);
});
