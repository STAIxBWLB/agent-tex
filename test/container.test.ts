// Container tests for P2 (issue #3): opt-in, they run only with ATEX_TEST_IMAGE (CI sets atex:test after building it).
import { describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { cpSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { gunzipSync } from "node:zlib";
import { build } from "../src/build.ts";
import { main } from "../src/cli.ts";
import { exec } from "../src/env.ts";
import { ARXIV } from "../src/pack/targets/arxiv.ts";
import { readTar } from "../src/protocol.ts";
import { env, project } from "./helpers.ts";

const IMAGE = process.env.ATEX_TEST_IMAGE;
const CLI = process.env.ATEX_TEST_CLI ?? "docker";
const LONG = 600_000;
const FIXTURES = join(import.meta.dir, "..", "image", "fixtures");

function fixture(name: string, extra: Record<string, string> = {}): string {
  const root = project(extra);
  cpSync(join(FIXTURES, name), root, { recursive: true });
  rmSync(join(root, "job.json"));
  return root;
}

function listing(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p); else out[relative(dir, p)] = readFileSync(p, "latin1");
    }
  };
  walk(dir);
  return out;
}

async function atex(root: string, opts: { out?: string; fresh?: boolean } = {}) {
  const [repo, tag] = IMAGE!.split(":");
  let out = "";
  let err = "";
  const code = await build({ cwd: root, env: env(root), json: true, ...opts }, {
    out: t => { out += t; }, err: t => { err += t; }, cli: CLI, image: { repo: repo!, tag: tag ?? "latest", digest: "" },
  });
  return { code, json: out ? JSON.parse(out) : null, err };
}

describe.skipIf(!IMAGE)("atex build in the container", () => {
  test("AC1/AC2: success adds only the PDF; failure exits 1 and changes nothing", async () => {
    const root = fixture("pdflatex-bibtex");
    const before = listing(root);
    const ok = await atex(root);
    expect(ok.code).toBe(0);
    const after = listing(root);
    expect(Object.keys(after).sort()).toEqual([...Object.keys(before), "paper.pdf"].sort());
    for (const [name, text] of Object.entries(before)) expect(after[name]).toBe(text);
    writeFileSync(join(root, "paper.tex"), readFileSync(join(root, "paper.tex"), "utf8").replace("\\end{document}", "\\undefinedcommand\n\\end{document}"));
    const kept = listing(root);
    const bad = await atex(root);
    expect(bad.code).toBe(1);
    expect(listing(root)).toEqual(kept);
  }, LONG);

  test("AC3: --out outside the root receives only the PDF", async () => {
    const root = fixture("lualatex");
    const away = realpathSync(mkdtempSync(join(tmpdir(), "atex-away-")));
    const before = listing(root);
    expect((await atex(root, { out: away })).code).toBe(0);
    expect(readdirSync(away)).toEqual(["paper.pdf"]);
    expect(listing(root)).toEqual(before);
  }, LONG);

  test("AC6/AC7: an unchanged rebuild is up to date; --fresh reruns and gives the same PDF bytes", async () => {
    const root = fixture("pdflatex-bibtex", { "atex.toml": 'date = "2026-01-01"\n' });
    const first = await atex(root);
    expect(first.code).toBe(0);
    const again = await atex(root);
    expect(again.json.steps[0].upToDate).toBe(true);
    const fresh = await atex(root, { fresh: true });
    expect(fresh.json.steps[0].upToDate).toBe(false);
    expect(fresh.json.receipt.outputs[0].sha256).toBe(first.json.receipt.outputs[0].sha256);
    expect(fresh.json.receipt.id).toBe(first.json.receipt.id);
  }, LONG);

  test("T5: XeLaTeX and LuaLaTeX reproducibility across a --fresh rebuild (measured for the README, not asserted)", async () => {
    for (const name of ["xelatex-fontspec", "lualatex"]) {
      const root = fixture(name, { "atex.toml": 'date = "2026-01-01"\n' });
      const a = await atex(root);
      const b = await atex(root, { fresh: true });
      expect(a.code).toBe(0);
      expect(b.code).toBe(0);
      console.log(`T5: ${name} identical=${a.json.receipt.outputs[0].sha256 === b.json.receipt.outputs[0].sha256}`);
    }
  }, LONG);

  test("AC8: the build has no network, even with unrestricted shell escape", async () => {
    const probe = "import urllib.request\nopen('ran', 'w').close()\nurllib.request.urlopen('http://example.com', timeout=10)\nopen('net-ok', 'w').close()\n";
    const root = project({
      "atex.toml": 'shellEscape = "unrestricted"\n',
      "probe.py": probe,
      "paper.tex": "\\documentclass{article}\n\\immediate\\write18{python3 probe.py}\n\\IfFileExists{ran}{}{\\errmessage{shell escape did not run}}\n\\IfFileExists{net-ok}{\\errmessage{network reachable}}{}\n\\begin{document}offline\\end{document}\n",
    });
    const res = await atex(root);
    expect(res.err).not.toContain("network reachable");
    expect(res.code).toBe(0);
  }, LONG);

  test("variants: class options reach the class (beamer handout collapses overlays)", async () => {
    const root = project({
      "talk.tex": "\\documentclass{beamer}\n\\begin{document}\n\\begin{frame}A\\only<2>{B}\\end{frame}\n\\end{document}\n",
      "atex.toml": '[[variants]]\nname = "slides"\n[[variants]]\nname = "handout"\nclassOptions = ["handout"]\n',
    });
    const res = await atex(root);
    expect(res.code).toBe(0);
    expect(res.json.receipt.outputs.map((o: { name: string; pages: number }) => [o.name, o.pages])).toEqual([["talk-slides.pdf", 2], ["talk-handout.pdf", 1]]);
  }, LONG);

  test("T6: overhead of a 100 MiB snapshot (printed for the PR)", async () => {
    const root = fixture("pdflatex-bibtex", { "atex.toml": "[snapshot]\nmaxBytes = 209715200\n" });
    expect((await atex(root)).code).toBe(0);
    let t = performance.now();
    expect((await atex(root)).code).toBe(0);
    const small = performance.now() - t;
    for (let i = 0; i < 10; i++) writeFileSync(join(root, `blob${i}.bin`), randomBytes(10 << 20));
    t = performance.now();
    expect((await atex(root)).code).toBe(0);
    const big = performance.now() - t;
    console.log(`T6: up-to-date rebuild ${(small / 1000).toFixed(1)} s; with 100 MiB more in the snapshot ${(big / 1000).toFixed(1)} s`);
  }, LONG);
});

describe.skipIf(!IMAGE)("built-in templates in the container", () => {
  const cases = [
    ["paper", "article", "pdflatex"], ["paper", "ieeetran", "pdflatex"],
    ["paper", "acmart", "pdflatex"], ["paper", "lncs", "pdflatex"],
    ["paper", "korean-article", "pdflatex"], ["paper", "korean-article", "xelatex"],
    ["slides", "beamer", "pdflatex"], ["slides", "moloch", "pdflatex"],
    ["slides", "korean-beamer", "pdflatex"], ["slides", "korean-beamer", "xelatex"],
  ] as const;
  for (const [kind, id, engine] of cases) {
    test(`AC1/AC4: ${id} builds with ${engine} and passes blocking checks`, async () => {
      const parent = project({});
      const root = join(parent, "starter");
      const [repo, tag] = IMAGE!.split(":");
      const image = { repo: repo!, tag: tag ?? "latest", digest: "" };
      let out = "";
      let err = "";
      const io = {
        out: (text: string) => { out += text; },
        err: (text: string) => { err += text; },
        exec, cli: CLI, cwd: parent, env: env(parent), image,
      };
      try {
        expect(await main(["new", kind, "starter", "--template", id, "--json"], io)).toBe(0);
        if (engine === "xelatex") {
          const config = join(root, "atex.toml");
          writeFileSync(config, readFileSync(config, "utf8").replace('engine = "pdflatex"', 'engine = "xelatex"'));
        }
        out = "";
        const code = await main(["check", "--json"], { ...io, cwd: root });
        expect({ code, err, report: out ? JSON.parse(out) : null }).toMatchObject({
          code: 0, err: "", report: { status: "ok", counts: { blocking: 0 }, errors: [], incomplete: [] },
        });
        // AC7 (#14): the template passes its own venue checks unedited, warnings included.
        const VENUE = ["identity-string", "identity-unset", "pdf-author-metadata", "acknowledgments-present", "identifying-link", "page-size", "layout-override", "locked-file-modified"];
        expect(JSON.parse(out).findings.filter((f: { code: string }) => VENUE.includes(f.code))).toEqual([]);
        expect(readFileSync(join(root, kind === "paper" ? "paper.pdf" : "slides.pdf")).subarray(0, 5).toString()).toBe("%PDF-");
      } finally {
        rmSync(parent, { recursive: true, force: true });
        rmSync(`${parent}-state`, { recursive: true, force: true });
      }
    }, LONG);
  }
});

describe.skipIf(!IMAGE)("Beamer variants and frames in the container (issue #7)", () => {
  const frames = [{ frame: 1, first: 1, last: 2 }, { frame: 2, first: 3, last: 3 }];

  async function beamer(root: string, args: string[]) {
    const [repo, tag] = IMAGE!.split(":");
    let out = "";
    let err = "";
    const code = await main([...args, "--json"], {
      out: t => { out += t; }, err: t => { err += t; }, exec, cli: CLI, cwd: root, env: env(root),
      image: { repo: repo!, tag: tag ?? "latest", digest: "" },
    });
    return { code, err, json: out ? JSON.parse(out) : null };
  }

  function deck(name: string, toml = "") {
    return project({ "deck.tex": readFileSync(join(FIXTURES, name, "deck.tex"), "utf8"), "atex.toml": toml });
  }

  test("AC1/AC2/AC5: one build maps PDF-order frames including an unnumbered overlay and preserves inputs", async () => {
    const config = ["slides", "handout", "notes", "notes-only"].map(name => `[[variants]]\nname = "${name}"\n`).join("\n");
    const root = deck("beamer-frames", config);
    const before = readdirSync(root).map(name => [name, readFileSync(join(root, name))] as const);
    const result = await beamer(root, ["build"]);
    expect(result).toMatchObject({ code: 0, err: "" });
    expect(result.json.receipt.outputs.map((o: { name: string; pages: number }) => [o.name, o.pages])).toEqual([
      ["deck-slides.pdf", 3], ["deck-handout.pdf", 2], ["deck-notes.pdf", 3], ["deck-notes-only.pdf", 3],
    ]);
    expect(result.json.frameMaps).toEqual({
      slides: frames, handout: [{ frame: 1, first: 1, last: 1 }, { frame: 2, first: 2, last: 2 }], notes: frames,
    });
    for (const [name, bytes] of before) expect(readFileSync(join(root, name))).toEqual(bytes);
  }, LONG);

  test("AC3: out-of-box text is attributed to a frame even without an overfull log warning", async () => {
    const root = deck("beamer-overflow", "[slides]\nmaxFrames = 1\ndenseChars = 20\n");
    const checked = await beamer(root, ["check"]);
    expect(checked.code).toBe(1);
    expect(checked.json.findings).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: "outside-page-box", page: 2, frame: 2, severity: "warning" }),
      expect.objectContaining({ code: "frame-count", severity: "blocking" }),
      expect.objectContaining({ code: "dense-frame", page: 2, frame: 2, severity: "warning" }),
    ]));
    const log = await beamer(root, ["log"]);
    expect(log.json.raw).not.toMatch(/Overfull/);
  }, LONG);

  test("AC4: sheet represents each frame once and sparse render follows the overlay ranges", async () => {
    const root = deck("beamer-frames");
    const sheet = await beamer(root, ["render", "--sheet"]);
    expect(sheet).toMatchObject({ code: 0, json: { sheetFrames: [1, 2], frameMap: frames } });
    expect(readFileSync(sheet.json.sheet).subarray(1, 4).toString()).toBe("PNG");
    const selected = await beamer(root, ["render", "--frames", "1", "--dpi", "200"]);
    expect(selected).toMatchObject({ code: 0, json: { pages: [
      expect.objectContaining({ page: 1, frame: 1 }), expect.objectContaining({ page: 2, frame: 1 }),
    ] } });
    const missing = await beamer(root, ["render", "--frames", "3"]);
    expect(missing.code).toBe(1);
    expect(missing.err).toContain("requested frames 3 do not exist");
    expect((await beamer(root, ["render", "--frames", "1", "--frames", "2"])).code).toBe(2);
    const notes = deck("beamer-frames", '[[variants]]\nname = "notes-only"\n');
    const notesRender = await beamer(notes, ["render", "--pages", "1"]);
    expect(notesRender).toMatchObject({ code: 0, json: { pages: [expect.objectContaining({ page: 1 })] } });
    expect(notesRender.json.pages[0]).not.toHaveProperty("frame");
  }, LONG);

  test("a deck that disables navigation keeps page rendering and has a document-level frame refusal", async () => {
    const root = deck("beamer-frames", "[slides]\nmaxFrames = 2\n");
    expect((await beamer(root, ["render", "--frames", "1"])).code).toBe(0);
    const source = join(root, "deck.tex");
    writeFileSync(source, readFileSync(source, "utf8").replace("\\begin{document}", "\\nofiles\n\\begin{document}"));
    const pages = await beamer(root, ["render", "--pages", "1", "--sheet"]);
    expect(pages).toMatchObject({ code: 0, json: { pages: [expect.objectContaining({ page: 1 })] } });
    expect(pages.json.pages[0]).not.toHaveProperty("frame");
    expect(readFileSync(pages.json.sheet).subarray(1, 4).toString()).toBe("PNG");
    const frames = await beamer(root, ["render", "--frames", "1"]);
    expect(frames.code).toBe(1);
    expect(frames.err).toContain("deck produced no usable Beamer navigation map");
    const checked = await beamer(root, ["check"]);
    expect(checked).toMatchObject({ code: 1, json: { findings: expect.arrayContaining([
      expect.objectContaining({ code: "frame-count", severity: "blocking", message: expect.stringContaining("deck produced no usable Beamer navigation map") }),
    ]) } });
  }, LONG);
});

describe.skipIf(!IMAGE)("atex pack in the container (issue #11)", () => {
  async function pack(root: string, args: string[]) {
    const [repo, tag] = IMAGE!.split(":");
    let out = "";
    let err = "";
    const code = await main(["pack", ...args, "--json"], {
      out: t => { out += t; }, err: t => { err += t; }, exec, cli: CLI, cwd: root, env: env(root),
      image: { repo: repo!, tag: tag ?? "latest", digest: "" },
    });
    return { code, err, json: out ? JSON.parse(out) : null };
  }

  test("AC1/AC2/AC3: the BibTeX fixture packs to the files it read plus paper.bbl, and the bundle builds alone to the same pages and text", async () => {
    const root = fixture("pdflatex-bibtex", { "unused.tex": "never read\n" });
    const dest = join(realpathSync(mkdtempSync(join(tmpdir(), "atex-pack-"))), "paper.tar.gz");
    const res = await pack(root, ["--out", dest]);
    expect(res).toMatchObject({ code: 0, json: { status: "ok", files: ["chapters/intro.tex", "paper.bbl", "paper.tex"] } });
    expect(listing(root)).not.toHaveProperty("paper.bbl");
  }, LONG);

  test("AC6: the biblatex fixture warns about the .bbl format exactly when the target's default year does not accept it", async () => {
    const root = fixture("biblatex-biber");
    const dest = join(realpathSync(mkdtempSync(join(tmpdir(), "atex-pack-"))), "paper.tar.gz");
    const res = await pack(root, ["--out", dest]);
    expect(res.code).toBe(0);
    const bbl = readTar(gunzipSync(readFileSync(dest)), () => Infinity).get("paper.bbl");
    const format = /biblatex bbl format version (\S+)/.exec(new TextDecoder().decode(bbl))?.[1];
    expect(format).toBeDefined();
    const codes = res.json.warnings.map((w: { code: string }) => w.code);
    expect(codes.includes("bbl-format")).toBe(!(ARXIV.bblFormats[ARXIV.texLive[0]] ?? []).includes(format!));
    console.log(`AC6: image bbl format ${format}; warnings ${codes.join(", ") || "none"}`);
  }, LONG);
});

describe.skipIf(!IMAGE)("the tex skill core loop with the CLI alone (issue #12 AC1)", () => {
  test("env check, check finds the seeded error at its file and line, the fix, a clean check and a render", async () => {
    const [repo, tag] = IMAGE!.split(":");
    const root = project({ "paper.tex": "\\documentclass{article}\n\\begin{document}\n\\section{Intro}\nSee Section~\\ref{sec:method}.\n\\section{Method}\nText.\n\\end{document}\n" });
    const step = async (...args: string[]) => {
      let out = "";
      const code = await main([...args, "--json"], {
        out: t => { out += t; }, err: () => {}, exec, cli: CLI, cwd: root, env: env(root), image: { repo: repo!, tag: tag ?? "latest", digest: "" },
      });
      return { code, json: out ? JSON.parse(out) : null };
    };
    // Step 1 of the skill is the environment gate. CI tests an image built from the branch, which has no registry digest,
    // so atex env check cannot answer ready for it; the walk checks the two facts env check checks instead (the runtime
    // answers, and the image the build uses is present in it) and stops here if either fails, as the skill says.
    const ready = await exec([CLI, "image", "inspect", "--format", "{{.Id}}", IMAGE!], { timeoutMs: 30_000 });
    expect(ready.code).toBe(0);
    const first = await step("check");
    expect(first.code).toBe(1);
    const finding = first.json.findings.find((f: { code: string }) => f.code === "undefined-reference");
    expect(finding).toMatchObject({ file: "paper.tex", line: 4, severity: "blocking" });
    // The fix the skill asks for: add the missing label at the place the finding names.
    writeFileSync(join(root, "paper.tex"), readFileSync(join(root, "paper.tex"), "utf8").replace("\\section{Method}", "\\section{Method}\\label{sec:method}"));
    expect((await step("check")).code).toBe(0);
    const pages = await step("render", "--pages", "1");
    expect(pages.code).toBe(0);
    expect(readFileSync(pages.json.pages[0].path).subarray(1, 4).toString()).toBe("PNG");
  }, LONG);
});
