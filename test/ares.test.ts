// atex ares build (issue #10), offline: a stand-in container answers the pandoc job and the build.
import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { citedKeys, droppedSentences, imageTargets, paragraphs, texEscape, wrap } from "../src/ares/convert.ts";
import { AresError, readAsset, sha256 } from "../src/ares/inputs.ts";
import { lock, projectId } from "../src/build.ts";
import { main, type Io } from "../src/cli.ts";
import type { Runner } from "../src/executor/docker.ts";
import { readTar, tar, type Job } from "../src/protocol.ts";
import { aresStudy, tree } from "./ares-study.ts";
import { env } from "./helpers.ts";

const enc = new TextEncoder();
const dec = new TextDecoder();

// Pandoc JSON for the fixture manuscript (the container test checks the real one).
const str = (text: string) => text.split(" ").flatMap((w, i) => {
  const node = /^\[?@/.test(w) ? { t: "Cite", c: [[{ citationId: w.replace(/[[\]@.,]/g, "") }], [{ t: "Str", c: w }]] } : { t: "Str", c: w };
  return i ? [{ t: "Space" }, node] : [node];
});
const header = (text: string) => ({ t: "Header", c: [1, [text.toLowerCase(), [], []], str(text)] });
const para = (text: string) => ({ t: "Para", c: str(text) });
const SENTENCES = {
  intro: "Evidence-bound manuscripts keep every reported number traceable to a recorded run [@smith2020]. This study measures how often a synthetic classifier agrees with its reference labels.",
  method: "We trained the classifier on a synthetic split and evaluated it once, as @doe2021 recommend. The evaluation used a fixed seed.",
  results: "The classifier reached an agreement of 0.87 on the held-out split. The rate stayed stable across three seeds.",
  end: "Typesetting the built manuscript must not drop any sentence.",
};
function ast(extra = "") {
  return {
    "pandoc-api-version": [1, 23], meta: {}, blocks: [
      header("Introduction"), para(SENTENCES.intro + extra), header("Method"), para(SENTENCES.method),
      { t: "Figure", c: [["", [], []], [null, [{ t: "Plain", c: str("Agreement by split.") }]], [{ t: "Plain", c: [{ t: "Image", c: [["", [], []], str("Agreement by split."), ["figures/plot.png", ""]] }] }]] },
      header("Results"), para(SENTENCES.results), header("Conclusion"), para(SENTENCES.end),
    ],
  };
}

/** What the PDF shows: numeric citation labels, a hyphenated line break and a running head at a page break. */
function pdfWords(drop?: string): string {
  const text = ["Agreement of a Synthetic Classifier", "Introduction", SENTENCES.intro, "Method", SENTENCES.method, "Results", SENTENCES.results, "Conclusion", SENTENCES.end]
    .join(" ").replace("[@smith2020]", "[1]").replace("@doe2021", "Doe [2]").replace("classifier agrees", "class- ifier agrees")
    .replace("held-out split.", "held-out 2 Agreement of a Synthetic Classifier split.");
  const kept = drop ? text.replace(drop, "") : text;
  return `<page width="612" height="792">${kept.split(/\s+/).filter(Boolean).map(w => `<word xMin="1" yMin="1" xMax="2" yMax="2">${w.replace(/&/g, "&amp;")}</word>`).join("")}`;
}

function runner(opts: { ast?: unknown; bbox?: string | null; pdf?: Uint8Array } = {}): Runner & { jobs: (Job | { v: 1; mode: string })[]; sent: Map<string, Uint8Array>[] } {
  const run = (async (_argv, input) => {
    const parts: Uint8Array[] = [];
    await input(async c => { parts.push(c); });
    const files = readTar(Buffer.concat(parts), () => Infinity);
    const job = JSON.parse(dec.decode(files.get(".atex/job.json")!));
    run.jobs.push(job);
    run.sent.push(files);
    const step = (name: string) => ({ name, exitCode: 0, seconds: 0, upToDate: false });
    if (job.mode === "pandoc") {
      const result = { v: 1, status: "ok", steps: [step("pandoc:tex"), step("pandoc:json")], outputs: [], omitted: [] };
      return { code: 0, stdout: tar([["pandoc/body.tex", enc.encode("\\section{Introduction}\nbody\n")], ["pandoc/ast.json", enc.encode(JSON.stringify(opts.ast ?? ast()))], ["result.json", enc.encode(JSON.stringify(result))]]) };
    }
    const pdf = opts.pdf ?? enc.encode("%PDF-1.5 ares");
    const check: Record<string, string> = {
      "check/main.pdfinfo.txt": "Pages: 2\n", "check/main.pdffonts.txt": "name type encoding emb sub uni object ID\n---- ---- ---- --- --- --- ---------\n",
      "check/main.bbox.html": opts.bbox ?? pdfWords(), "check/main.chktex.txt": "",
    };
    if (opts.bbox === null) delete check["check/main.bbox.html"];
    const result = {
      v: 1, status: "ok", steps: [step("latexmk")], omitted: [], tools: Object.keys(check).map(path => ({ path, exitCode: 0 })),
      outputs: [{ variant: "default", path: "out/main.pdf", sha256: sha256(pdf), pages: 2 }],
    };
    return { code: 0, stdout: tar([["out/main.pdf", pdf], ["log/main.log", enc.encode("")], ...Object.entries(check).map(([k, v]) => [k, enc.encode(v)] as [string, Uint8Array]), ["result.json", enc.encode(JSON.stringify(result))]]) };
  }) as Runner & { jobs: (Job | { v: 1; mode: string })[]; sent: Map<string, Uint8Array>[] };
  run.jobs = [];
  run.sent = [];
  return run;
}

async function ares(study: string, args: string[], run = runner(), opts: { out?: string; env?: Record<string, string> } = {}) {
  const work = realpathSync(mkdtempSync(join(tmpdir(), "atex-ares-out-")));
  let out = "";
  let err = "";
  const io: Io = { out: t => { out += t; }, err: t => { err += t; }, exec: async () => ({ code: 1, stdout: "", stderr: "" }), run, cli: "docker", cwd: work, env: { ...env(work), ...opts.env } };
  const code = await main(["ares", "build", study, "--out", opts.out ?? "paper.pdf", ...args], io);
  return { code, out, err, run, work, json: args.includes("--json") && out ? JSON.parse(out) : null };
}

test("AC1/AC5: the study builds to --out with a renderReceipt v1 carrying both ares hashes; nothing is written in the study", async () => {
  const study = aresStudy();
  const before = tree(study);
  for (const template of ["article", "acmart"]) {
    const r = await ares(study, ["--template", template, "--json"]);
    expect(r.code).toBe(0);
    expect(r.run.jobs.map(j => ("mode" in j ? j.mode : "build"))).toEqual(["pandoc", "build"]);
    const sent = r.run.sent[1]!;
    const mainTex = dec.decode(sent.get("src/main.tex")!);
    expect(mainTex).toContain(template === "acmart" ? "{acmart}" : "\\usepackage[numbers]{natbib}");
    expect(mainTex).toContain("\\title{Agreement of a Synthetic Classifier}");
    expect(mainTex).toContain("\\bibliography{references}");
    expect([...sent.keys()].filter(k => k.startsWith("src/")).sort()).toEqual(["src/atex.toml", "src/body.tex", "src/figures/plot.png", "src/main.tex", "src/references.bib"]);
    const pdf = readFileSync(join(r.work, "paper.pdf"));
    expect(r.json.receipt).toEqual({
      v: 1, tool: "atex", version: expect.any(String), environment: expect.stringContaining("agent-tex"),
      evidenceSha256: sha256(readFileSync(join(study, "paper/build/evidence.json"))), manuscriptSha256: sha256(readFileSync(join(study, "paper/build/manuscript.md"))),
      template, outputs: [{ name: "paper.pdf", sha256: sha256(pdf), pages: 2 }], atexReceipt: expect.stringMatching(/^[0-9a-f]{16}$/),
    });
    expect(JSON.parse(readFileSync(r.json.receiptPath, "utf8"))).toEqual(r.json.receipt);
    expect(r.json.next).toBe(`ares paper render record ${study} --file ${join(r.work, "paper.pdf")} --receipt ${r.json.receiptPath}`);
    expect(r.json.findings).toEqual([]);
  }
  expect(tree(study)).toEqual(before);
});

test("AC2: an edited built manuscript or an edited source after the build is refused with exit 1 before any container runs", async () => {
  const edited = aresStudy();
  writeFileSync(join(edited, "paper/build/manuscript.md"), readFileSync(join(edited, "paper/build/manuscript.md"), "utf8").replace("0.87", "0.97"));
  const a = await ares(edited, []);
  expect(a.code).toBe(1);
  expect(a.err).toContain("differs from the last ares paper build");
  expect(a.err).toContain("ares paper check and ares paper build");
  expect(a.run.jobs).toEqual([]);

  const source = aresStudy();
  writeFileSync(join(source, "paper/manuscript.md"), "# Changed\n");
  const b = await ares(source, []);
  expect(b.code).toBe(1);
  expect(b.err).toContain("paper/manuscript.md changed after the last ares paper build");
  expect(existsSync(join(b.work, "paper.pdf"))).toBe(false);
});

test("AC6: an evidence format newer than atex reads, or a newer ledger, is refused with an upgrade message", async () => {
  const study = aresStudy();
  const file = join(study, "paper/build/evidence.json");
  writeFileSync(file, readFileSync(file, "utf8").replace('"v": 1', '"v": 5'));
  const r = await ares(study, []);
  expect(r.code).toBe(3);
  expect(r.err).toContain("evidence format v5");
  expect(r.err).toContain("update atex");

  const ledger = aresStudy();
  writeFileSync(join(ledger, "ledger.jsonl"), readFileSync(join(ledger, "ledger.jsonl"), "utf8") + '{"v":2,"type":"paper.built","data":{}}\n');
  const l = await ares(ledger, []);
  expect(l.code).toBe(3);
  expect(l.err).toContain("update atex");
});

test("AC3: a citation key absent from refs/references.bib fails with unknown-cite-key before the LaTeX build", async () => {
  const study = aresStudy();
  const r = await ares(study, [], runner({ ast: ast(" See [@nokey].") }));
  expect(r.code).toBe(1);
  expect(r.err).toContain("unknown-cite-key: nokey");
  expect(r.run.jobs).toHaveLength(1);
  expect(existsSync(join(r.work, "paper.pdf"))).toBe(false);
});

test("AC4: the text check reports nothing for the fixture and reports the sentence a faulty conversion dropped", async () => {
  const paras = paragraphs(ast());
  expect(droppedSentences(paras, dec.decode(enc.encode(pdfWords())).replace(/<[^>]+>/g, " "))).toEqual([]);
  const lost = "The evaluation used a fixed seed.";
  expect(droppedSentences(paras, pdfWords(lost).replace(/<[^>]+>/g, " "))).toEqual([lost]);

  const r = await ares(aresStudy(), ["--json"], runner({ bbox: pdfWords(lost) }));
  expect(r.code).toBe(0);
  expect(r.json.findings).toEqual([expect.objectContaining({ code: "dropped-sentence", severity: "warning", message: `not found in the PDF text: "${lost}"` })]);
});

test("pandoc AST helpers: cited keys, image targets and paragraphs without citations", () => {
  expect(citedKeys(ast()).sort()).toEqual(["doe2021", "smith2020"]);
  expect(imageTargets(ast())).toEqual(["figures/plot.png"]);
  expect(paragraphs(ast())[1]).not.toContain("smith2020");
  expect(paragraphs(ast())).not.toContain("Agreement by split.");
});

test("figures must stay inside paper/; metadata is escaped; usage errors exit 2", async () => {
  const study = aresStudy();
  for (const bad of ["../ledger.jsonl", "/etc/hosts", "https://example.org/a.png", "figures/../../ledger.jsonl", "figures/missing.png"]) {
    expect(() => readAsset(study, bad)).toThrow(AresError);
  }
  expect(readAsset(study, "figures/plot.png").length).toBeGreaterThan(0);
  expect(texEscape("50% of a_b & {c} \\x ~ ^")).toBe("50\\% of a\\_b \\& \\{c\\} \\textbackslash{}x \\textasciitilde{} \\textasciicircum{}");
  expect(wrap("article", { bibliography: false })).not.toContain("\\bibliography");
  // acmart brings its own math fonts; amssymb on top fails with "\\Bbbk already defined".
  expect(wrap("acmart", { bibliography: false })).not.toContain("amssymb");

  expect((await ares(study, ["--template", "lncs"])).code).toBe(2);
  const work = realpathSync(mkdtempSync(join(tmpdir(), "atex-ares-out-")));
  const io: Io = { out: () => {}, err: () => {}, exec: async () => ({ code: 1, stdout: "", stderr: "" }), run: runner(), cli: "docker", cwd: work, env: env(work) };
  expect(await main(["ares", "build", study], io)).toBe(2);
  expect(await main(["ares", "render", study, "--out", "a.pdf"], io)).toBe(2);
  writeFileSync(join(study, "paper/atex.toml"), "venue = \"x\"\n");
  expect((await ares(study, [])).code).toBe(2);
});

test("the state directory may not lie inside the study, directly or through a link", async () => {
  const study = aresStudy();
  const before = tree(study);
  const direct = await ares(study, [], runner(), { env: { XDG_STATE_HOME: join(study, "state") } });
  expect(direct.code).toBe(2);
  expect(direct.err).toContain("state directory is inside the study");
  const link = join(realpathSync(mkdtempSync(join(tmpdir(), "atex-ares-link-"))), "state");
  symlinkSync(join(study, "paper"), link);
  const aliased = await ares(study, [], runner(), { env: { XDG_STATE_HOME: link } });
  expect(aliased.code).toBe(2);
  expect(aliased.run.jobs).toEqual([]);
  // A nested link inside an otherwise outside state home is resolved too.
  const home = realpathSync(mkdtempSync(join(tmpdir(), "atex-ares-home-")));
  mkdirSync(join(home, "atex"));
  symlinkSync(join(study, "paper"), join(home, "atex", "projects"));
  expect((await ares(study, [], runner(), { env: { XDG_STATE_HOME: home } })).code).toBe(2);
  // Links at the leaves (the receipt, build()'s last directory) are refused too.
  for (const leaf of ["receipt", "last"]) {
    const h = realpathSync(mkdtempSync(join(tmpdir(), "atex-ares-leaf-")));
    const state = join(h, "atex", "ares", projectId(study));
    const at = leaf === "receipt" ? join(state, "render-receipt.json") : join(h, "atex", "projects", projectId(join(state, "project")), "last");
    mkdirSync(dirname(at), { recursive: true });
    symlinkSync(join(study, leaf === "receipt" ? "ledger.jsonl" : "paper"), at);
    const r = await ares(study, [], runner(), { env: { XDG_STATE_HOME: h } });
    expect(r.code).toBe(2);
    expect(r.err).toContain("the atex state has a link");
  }
  expect(tree(study)).toEqual(before);
});

test("a second build of the same study waits for the first (exit 75)", async () => {
  const study = aresStudy();
  const stateHome = realpathSync(mkdtempSync(join(tmpdir(), "atex-ares-state-")));
  const state = join(stateHome, "atex", "ares", projectId(study));
  mkdirSync(state, { recursive: true });
  const release = lock(state)!;
  try {
    const r = await ares(study, [], runner(), { env: { XDG_STATE_HOME: stateHome } });
    expect(r.code).toBe(75);
    expect(r.err).toContain("another atex ares build of this study is running");
  } finally { release(); }
});

test("no receipt without the PDF text check, for names ares refuses, or for PDFs over its 64 MiB cap; paths are quoted", async () => {
  const missing = await ares(aresStudy(), ["--json"], runner({ bbox: null }));
  expect(missing.code).toBe(1);
  expect(missing.json.receipt).toBeNull();
  expect(missing.json.findings).toContainEqual(expect.objectContaining({ code: "dropped-sentence", severity: "blocking", message: expect.stringContaining("could not check") }));

  const malformed = await ares(aresStudy(), ["--json"], runner({ bbox: "<html>no pages</html>" }));
  expect(malformed.code).toBe(1);
  expect(malformed.json.receipt).toBeNull();

  const stateHome = realpathSync(mkdtempSync(join(tmpdir(), "atex-ares-state-")));
  const study = aresStudy();
  const inState = await ares(study, [], runner(), { env: { XDG_STATE_HOME: stateHome }, out: join(stateHome, "atex", "ares", projectId(study), "project", "x.pdf") });
  expect(inState.code).toBe(2);
  expect(inState.err).toContain("choose an --out outside");

  const named = await ares(aresStudy(), [], runner(), { out: "my paper.pdf" });
  expect(named.code).toBe(2);
  expect(named.run.jobs).toEqual([]);

  const big = new Uint8Array((64 << 20) + 1);
  big.set(enc.encode("%PDF-1.5"));
  const large = await ares(aresStudy(), [], runner({ pdf: big }));
  expect(large.code).toBe(1);
  expect(large.err).toContain("no receipt was written");

  const spaced = await ares(aresStudy(), ["--json"], runner(), { out: "out dir/paper.pdf" });
  expect(spaced.code).toBe(0);
  expect(spaced.json.next).toContain(`--file '${join(spaced.work, "out dir", "paper.pdf")}'`);
});

test("figure collection is bounded by count before any figure is read", async () => {
  const many = ast();
  many.blocks.push(...Array.from({ length: 1001 }, (_, i) => ({ t: "Para", c: [{ t: "Image", c: [["", [], []], [], [`figures/f${i}.png`, ""]] }] })) as never[]);
  const r = await ares(aresStudy(), [], runner({ ast: many }));
  expect(r.code).toBe(1);
  expect(r.err).toContain("over the 1000 atex ares build copies");
});
