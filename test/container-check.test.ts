// Container tests for P4 (issue #5): opt-in, they run only with ATEX_TEST_IMAGE (CI sets atex:test after building it).
import { describe, expect, test } from "bun:test";
import { chmodSync, cpSync, copyFileSync, existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { build, projectId } from "../src/build.ts";
import { main, type Io } from "../src/cli.ts";
import { chktexReadable, parseChktex } from "../src/check/pdf.ts";
import { createPlugin } from "../src/console/plugin.ts";
import { exec } from "../src/env.ts";
import { sha256 } from "../src/protocol.ts";
import { env, project } from "./helpers.ts";

const IMAGE = process.env.ATEX_TEST_IMAGE;
const CLI = process.env.ATEX_TEST_CLI ?? "docker";
const LONG = 600_000;
const PAPER = join(import.meta.dir, "fixtures", "check", "paper");
const FLOATS = join(import.meta.dir, "fixtures", "floats");

async function atex(root: string, args: string[], environment: Record<string, string> = env(root)) {
  const [repo, tag] = IMAGE!.split(":");
  let out = "";
  let err = "";
  const io: Io = {
    out: t => { out += t; }, err: t => { err += t; }, exec,
    cli: CLI, image: { repo: repo!, tag: tag ?? "latest", digest: "" }, cwd: root, env: environment,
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

  test("#80: a bibliography of an extra is found and read as TeX finds it", async () => {
    const entry = (key: string) => `@book{${key}, author = {A. Author}, title = {Title}, publisher = {P}, year = {2020}}\n`;
    const home = project({
      "paper/paper.tex": "\\documentclass{article}\n\\begin{document}\nA~\\cite{one}, b~\\cite{two}, c~\\cite{three}.\n\\bibliographystyle{plain}\\bibliography{both,sub/./Deep}\n\\end{document}\n",
      "paper/atex.toml": '[snapshot]\nextra = [{ path = "../shared", as = "shared" }]\n',
      "paper/both.bib": entry("one") + entry("two") + entry("local"), "shared/both.bib": entry("one"), "shared/a/sub/deep.bib": entry("three") + entry("spare"),
    });
    const { code, json } = await atex(join(home, "paper"), ["check"]);
    expect([code, json.findings.filter((f: { code: string }) => /cit|bib|input/.test(f.code)).map((f: { message: string }) => f.message)]).toEqual([0, ["bibliography entry local is never cited"]]);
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

describe.skipIf(!IMAGE)("ChkTeX exit codes in the image (issue #72)", () => {
  test("T1: 0 clean or no input file, 2 warnings, 3 a warning promoted to an error, 1 when it could not run", async () => {
    const root = project({
      "clean.tex": "\\documentclass{article}\n\\begin{document}\nText.\n\\end{document}\n",
      "warning.tex": "\\documentclass{article}\n\\begin{document}\nSee \\ref{a}.\n\\end{document}\n",
      // Bad on purpose: one file that sets off most of the rules.
      "rules/rules.tex": readFileSync(join(import.meta.dir, "fixtures/chktex-rules.tex"), "utf8"),
      "rules/.chktexrc": "UserWarn { text. }\nUserWarnRegex { spaces }\n",
      "broken/clean.tex": "Text.\n",
      "broken/.chktexrc": "CmdLine {\n",
      "format/warning.tex": "See \\ref{a}.\n",
      "format/.chktexrc": "CmdLine { -e2 -V1 }\n",
      "layout/warning.tex": "See \\ref{a}.\n",
      "layout/.chktexrc": 'OutFormat = { "x" "%f:%l:%c:%d:%m!n" }\nCmdLine { -V1 }\n',
      "file/warning.tex": "See \\ref{a}.\n",
      "file/.chktexrc": "CmdLine { -o/tmp/side }\n",
    });
    // The temporary folder is private to the host user, and the image runs as its own user; an unreadable input exits 0.
    for (const entry of [".", ...readdirSync(root, { recursive: true })]) chmodSync(join(root, String(entry)), 0o755);
    let out = "";
    // The format of images without the mark, then the one this image asks for.
    const plain = "%f:%l:%c:%n:%m\n";
    const own = JSON.parse(/^CHKTEX_FORMAT = (".*")$/m.exec(readFileSync(join(import.meta.dir, "../image/atex-run.py"), "utf8"))![1]!) as string;
    let format = plain;
    const run = async (dir: string, ...args: string[]) => {
      const p = Bun.spawn([CLI, "run", "--rm", "--network", "none", "--read-only", "--tmpfs", "/tmp", "--cap-drop", "ALL", "--cpus", "1", "--memory", "512m", "--pids-limit", "64", "-v", `${root}:/w:ro`, "-w", dir, "--entrypoint", "chktex", IMAGE!, "-q", "-I", "-f", format, ...args], { stdout: "pipe", stderr: "pipe" });
      const [text, code] = await Promise.all([new Response(p.stdout).text(), p.exited]);
      out = text;
      return { code, output: out.trim() !== "", readable: chktexReadable(out, code, format === own) };
    };
    expect(await run("/w", "clean.tex")).toEqual({ code: 0, output: false, readable: true });
    expect(await run("/w", "absent.tex")).toEqual({ code: 0, output: false, readable: true });
    expect(await run("/w", "warning.tex")).toEqual({ code: 2, output: true, readable: true });
    expect(await run("/w", "-e2", "warning.tex")).toEqual({ code: 3, output: true, readable: true });
    // The texts atex expects for the rules are the ones this ChkTeX prints.
    expect(await run("/w/rules", "-wall", "rules.tex")).toEqual({ code: 2, output: true, readable: true });
    expect(new Set(out.split("\n").map(line => line.split(":")[3]).filter(Boolean)).size).toBeGreaterThan(38);
    // With the mark the same run gives the same findings (issue #78).
    const unmarked = parseChktex(out);
    format = own;
    expect(await run("/w/rules", "-wall", "rules.tex")).toEqual({ code: 2, output: true, readable: true });
    expect(parseChktex(out, true)).toEqual(unmarked);
    expect(unmarked.length).toBeGreaterThan(10);
    expect(await run("/w/format", "warning.tex")).toMatchObject({ code: 3, output: true, readable: false });
    format = plain;
    // A -V in the project's .chktexrc wins over the format atex asks for.
    expect(await run("/w/format", "warning.tex")).toMatchObject({ code: 3, output: true, readable: false });
    // The same shape as atex's format, with the length where the rule number belongs.
    expect(await run("/w/layout", "warning.tex")).toEqual({ code: 2, output: true, readable: false });
    expect(await run("/w/file", "warning.tex")).toMatchObject({ code: 2, output: false, readable: false });
    expect(await run("/w/broken", "clean.tex")).toMatchObject({ code: 1, output: false });
  }, 120_000);

  test("#78: a project's own ChkTeX format is a gap for every PDF and gives no findings; without one the findings stay", async () => {
    const tex = "\\documentclass{article}\n\\begin{document}\nSee \\ref{a}. TODO\\label{a}\n\\end{document}\n";
    const own = (format: string) => `UserWarn { TODO }\nCmdLine { -nall -w20 -e2 -V1 }\nOutFormat = { "x" "${format}" }\n`;
    const check = async (rc: string) => {
      const root = project({ "paper.tex": tex, ".chktexrc": rc, "atex.toml": '[check]\nblocking = []\n[[variants]]\nname = "one"\n[[variants]]\nname = "two"\n' });
      const state = env(root);
      const { json } = await atex(root, ["check"], state);
      const kept = JSON.parse(readFileSync(join(state.XDG_STATE_HOME!, "atex", "projects", projectId(root), "last", "check.json"), "utf8"));
      return {
        gap: json.incomplete.includes("check/paper-one.chktex.txt"), complete: kept.checked.map((c: { complete: boolean }) => c.complete),
        rules: json.findings.filter((f: { code: string; line: number | null }) => f.code === "chktex" && f.line !== null).map((f: { file: string; line: number; message: string }) => [f.file, f.line, f.message.split(":")[0]]),
      };
    };
    const read = { gap: false, complete: [true, true], rules: [["paper.tex", 3, "warning 2"]] };
    expect(await check("")).toEqual(read);
    expect(await check("CmdLine { -e2 }\n")).toEqual(read);
    for (const format of ["%f:%l:%c:%n:%m", "%k:%f:%l:%c:%n:%m!n", "%f:%c:%l:%n:%m!n"]) expect([format, await check(own(format))]).toEqual([format, { gap: true, complete: [false, false], rules: [] }]);
  }, LONG);
});

describe.skipIf(!IMAGE)("the console's check state over several real PDFs (issue #61)", () => {
  test("AC1/AC3: a check records each PDF, and an edited speaker note makes it stale although the slides PDF is the same", async () => {
    const home = project({
      "work/talk.tex": "\\documentclass{beamer}\n\\begin{document}\n\\begin{frame}{One}Text\\note{First note.}\\end{frame}\n\\end{document}\n",
      "work/atex.toml": 'date = "2026-01-01"\n[[variants]]\nname = "slides"\n[[variants]]\nname = "notes"\n',
    });
    const root = join(home, "work");
    const own = { HOME: home, XDG_CONFIG_HOME: join(home, "config"), XDG_STATE_HOME: join(home, "state"), AGENTHUB_HOME: join(home, "agenthub") };
    const digest = (name: string) => sha256(readFileSync(join(root, `talk-${name}.pdf`)));
    expect((await atex(root, ["console", "add"], own)).code).toBe(0);
    expect((await atex(root, ["check"], own)).code).toBe(0);
    const id = projectId(root);
    const kept = JSON.parse(readFileSync(join(home, "state", "atex", "projects", id, "last", "check.json"), "utf8"));
    const slides = await digest("slides");
    const notes = await digest("notes");
    expect(kept.checked).toEqual([{ variant: "slides", sha256: slides, complete: true }, { variant: "notes", sha256: notes, complete: true }]);

    const plugin = await createPlugin({ env: own, start: () => {} }).open({ home: own.AGENTHUB_HOME, log: () => {} });
    const current = async () => (await plugin.snapshot({ after: 0, panel: "build" }) as { byProject: Record<string, { checkCurrent: boolean | null }> }).byProject[id]!.checkCurrent;
    expect(await current()).toBe(true);

    const tex = join(root, "talk.tex");
    writeFileSync(tex, readFileSync(tex, "utf8").replace("First note.", "Edited note."));
    expect((await atex(root, ["build"], own)).code).toBe(0);
    expect(await digest("slides")).toBe(slides);
    expect(await digest("notes")).not.toBe(notes);
    expect(await current()).toBe(false);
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

describe.skipIf(!IMAGE)("float mapping and rendering in the container (issue #15)", () => {
  function floatPaper(name: string): string {
    const root = project({});
    cpSync(join(FLOATS, name), root, { recursive: true });
    return root;
  }

  test("AC1: maps all three figures and two tables with and without hyperref", async () => {
    const plain = await atex(floatPaper("map-plain"), ["floats"]);
    const linkedRoot = floatPaper("map-hyperref");
    const [repo, tag] = IMAGE!.split(":");
    const code = await build({ cwd: linkedRoot, env: env(linkedRoot), job: { check: true }, after: ctx => {
      const decode = new TextDecoder();
      const aux = decode.decode(ctx.files.get("aux/paper.aux"));
      const linksEntry = ctx.files.get("links/paper.json");
      const entry = aux.split("\n").find(line => line.includes("\\newlabel{fig:alpha}"));
      const listEntry = aux.split("\n").find(line => line.includes("\\contentsline") && line.includes("Alpha"));
      const tool = ctx.result.tools?.find(item => item.path === "links/paper.json");
      console.log("T1 float evidence:", entry, listEntry, JSON.stringify(tool), linksEntry ? decode.decode(linksEntry).slice(0, 1200) : "(no link output)");
      expect(tool?.exitCode).toBe(0);
      expect(entry).toBeDefined();
      const links = JSON.parse(decode.decode(linksEntry)) as { links: { page: number; dest: string }[]; dests: Record<string, number> };
      const link = links.links.find(item => item.page === 1 && links.dests[item.dest] === 2);
      expect(link).toBeDefined();
      expect(entry).toContain(link!.dest);
      expect(listEntry).toContain(link!.dest);
      return 0;
    } }, { out: () => {}, err: () => {}, exec, cli: CLI, image: { repo: repo!, tag: tag ?? "latest", digest: "" } });
    expect(code).toBe(0);
    const linked = await atex(linkedRoot, ["floats"]);
    const snapshot = (result: typeof plain) => result.json.rows.map((row: { kind: string; number: string | number; label: string | null; page: number | null }) => ({
      kind: row.kind, number: row.number, label: row.label, page: row.page,
    }));

    expect(plain.code).toBe(0);
    expect(linked.code).toBe(0);
    expect(linked.json.placement).toBe("links");
    expect(snapshot(plain)).toEqual([
      { kind: "figure", number: "1", label: "fig:alpha", page: 2 },
      { kind: "figure", number: "2", label: "fig:beta", page: 3 },
      { kind: "figure", number: "3", label: "fig:gamma", page: 4 },
      { kind: "table", number: "1", label: "tab:summary", page: 5 },
      { kind: "table", number: "2", label: "tab:details", page: 6 },
    ]);
    expect(snapshot(linked)).toEqual(snapshot(plain));
  }, LONG);

  test("#77: plain LaTeX labels are found by their own counter, also on a page with a Roman number", async () => {
    const root = floatPaper("plain");
    const rows = async () => (await atex(root, ["floats"])).json.rows.map((r: { label: string; page: number | null }) => [r.label, r.page]);
    expect(await rows()).toEqual([["fig:one", 1], ["fig:two", 1], ["tab:one", 1]]);
    const tex = join(root, "paper.tex");
    writeFileSync(tex, readFileSync(tex, "utf8").replace("\\begin{document}\n", "\\begin{document}\\pagenumbering{roman}\n"));
    expect(await rows()).toEqual([["fig:one", null], ["fig:two", null], ["tab:one", null]]);
  }, LONG);

  for (const engine of ["pdflatex", "xelatex", "lualatex"]) for (const options of ["linktoc=all", "linktoc=all,destlabel"]) test(`#77 #90: the links of a list of figures are no references (${engine}, ${options})`, async () => {
    const root = floatPaper("listed"), tex = join(root, "paper.tex");
    writeFileSync(tex, readFileSync(tex, "utf8").replace("[linktoc=all]", `[${options}]`));
    writeFileSync(join(root, "atex.toml"), `engine = "${engine}"\n`);
    // With destlabel the link targets have the names of the labels; qpdf shows these two in different ways. The Roman page numbers leave only the targets to give the PDF pages.
    const named = options.includes("destlabel"), two = named ? "fig:overview-둘" : "fig:two", table = named ? "tab:둘 (2)" : "tab:one";
    if (named) writeFileSync(tex, readFileSync(tex, "utf8").replaceAll("fig:two", two).replaceAll("tab:one", table).replace("\\begin{document}\n", "\\begin{document}\\pagenumbering{roman}\n"));
    // fig:one has only a \\ref*, fig:two a link on page 2, and the lists on page 1 link to all.
    const map = await atex(root, ["floats"]);
    expect(map.json.placement).toBe("links");
    expect(map.json.rows.map((r: { label: string; pdfPage: number; firstRefPage: number | null }) => [r.label, r.pdfPage, r.firstRefPage])).toEqual([["fig:one", 4, null], [two, 4, 2], [table, 4, 2]]);
    const report = await atex(root, ["check"]);
    expect(report.json.incomplete).toContain("float-placement");
    expect(report.json.findings.filter((f: { code: string }) => f.code === "float-far-from-reference").map((f: { message: string }) => f.message.split(" is on ")[0]).sort()).toEqual([two, table]);
  }, LONG);

  test("AC2: reports unreferenced, distant and post-body floats with their labels", async () => {
    const root = floatPaper("misplaced");
    writeFileSync(join(root, "atex.toml"), '[check]\nmaxPages = 20\nbodyEndLabel = "body-end"\n');
    const result = await atex(root, ["check"]);
    const findings = result.json.findings.filter((f: { code: string }) => ["float-unreferenced", "float-far-from-reference", "float-after-body"].includes(f.code));
    expect(findings).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: "float-unreferenced", message: expect.stringContaining("fig:unreferenced") }),
      expect.objectContaining({ code: "float-far-from-reference", message: expect.stringContaining("fig:far") }),
      expect.objectContaining({ code: "float-after-body", message: expect.stringContaining("fig:unreferenced") }),
    ]));
  }, LONG);

  test("AC4: renders only the page for a selected float and returns label, page and PNG path", async () => {
    const root = floatPaper("map-hyperref");
    const map = await atex(root, ["floats"]);
    const selected = map.json.rows.find((row: { label: string }) => row.label === "fig:alpha");
    const rendered = await atex(root, ["render", "--labels", "fig:alpha", "--dpi", "50"]);
    expect(rendered.code).toBe(0);
    expect(rendered.json.floats).toEqual([expect.objectContaining({ label: "fig:alpha", page: selected.page, path: expect.any(String) })]);
    const path = rendered.json.floats[0].path as string;
    expect(path.startsWith(root + "/")).toBe(false);
    expect(readFileSync(path).subarray(1, 4).toString()).toBe("PNG");
  }, LONG);

  test("the float contact sheet is a PNG, with no individual page images", async () => {
    const root = floatPaper("map-hyperref");
    const result = await atex(root, ["render", "--sheet", "--floats"]);
    expect(result.code).toBe(0);
    expect(result.json.pages).toEqual([]);
    expect(readFileSync(result.json.sheet).subarray(1, 4).toString()).toBe("PNG");
  }, LONG);

  test("AC7: maps a starred float in a two-column document", async () => {
    const result = await atex(floatPaper("twocolumn"), ["floats"]);
    expect(result.code).toBe(0);
    expect(result.json.rows).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "figure", number: "1", label: "fig:wide", page: expect.any(Number) }),
    ]));
  }, LONG);
});
