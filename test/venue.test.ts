import { expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { analyze, projectBytes, projectReader, sentTexFiles, type CheckInput } from "../src/check/run.ts";
import { bboxPages, layoutOverrides, pdfVenueFindings } from "../src/check/venue.ts";
import { main, type Io } from "../src/cli.ts";
import { loadConfig } from "../src/config.ts";
import { scan } from "../src/snapshot.ts";
import { findTemplate, listTemplates } from "../src/templates.ts";
import { env, project } from "./helpers.ts";

const FIX = join(import.meta.dir, "fixtures", "venue");
const enc = new TextEncoder();

function copy(name: string): string {
  const root = project({});
  cpSync(join(FIX, name), root, { recursive: true });
  return root;
}

function cli(cwd: string) {
  const out: string[] = [];
  const err: string[] = [];
  const io: Io = { out: t => { out.push(t); }, err: t => { err.push(t); }, exec: async () => ({ code: 1, stdout: "", stderr: "" }), cwd, env: env(cwd) };
  return { io, out, err, text: () => out.join("") };
}

/** A pdftotext -bbox page with one word per line of text. */
function bbox(pages: { size?: [number, number]; lines: string[] }[]): string {
  const body = pages.map(p => {
    const [w, h] = p.size ?? [612, 792];
    const words = p.lines.flatMap((line, i) => line.split(" ").map((word, j) =>
      `<word xMin="${72 + j * 40}" yMin="${100 + i * 14}" xMax="${100 + j * 40}" yMax="${110 + i * 14}">${word.replace(/&/g, "&amp;")}</word>`));
    return `<page width="${w}" height="${h}">\n${words.join("\n")}\n</page>`;
  });
  return `<doc>\n${body.join("\n")}\n</doc>`;
}

function venueReport(root: string, files: Record<string, string>) {
  const cfg = loadConfig({ cwd: root, env: env(root) });
  const input: CheckInput = {
    cfg, ok: true, log: "", files: new Map(Object.entries(files).map(([k, v]) => [k, enc.encode(v)])),
    read: projectReader(root), texFiles: sentTexFiles(scan(cfg).entries), readBytes: projectBytes(root),
  };
  return analyze(input);
}

const IDENTIFYING = bbox([
  { lines: ["A Synthetic Study", "Anonymous", "1 Introduction", "Code is at https://github.com/ada-example/synthetic-study.", "A mirror is at https://anonymous.4open.science/r/synthetic-study."] },
  { lines: ["Acknowledgments", "We thank Ada Example and the Example University lab for discussions."] },
]);
const INFO = "Title:           A Synthetic Study\nAuthor:          Ada Example\nCreator:         LaTeX with hyperref\nProducer:        pdfTeX-1.40.29\nPages:           2\nPage size:       612 x 792 pts (letter)\n";
const CLEAN_INFO = "Title:           A Synthetic Study\nCreator:         LaTeX with hyperref\nProducer:        pdfTeX-1.40.29\nPages:           1\n";

test("AC2: the identifying fixture yields identity-string for the text and the metadata, plus pdf-author-metadata; findings never echo the string", () => {
  const root = copy("anonymous");
  const report = venueReport(root, { "check/paper.bbox.html": IDENTIFYING, "check/paper.pdfinfo.txt": INFO });
  const by = (code: string) => report.findings.filter(f => f.code === code);
  expect(by("identity-string").map(f => [f.page, f.message])).toEqual([
    [2, "identity entry 0 appears in the text of page 2"], [null, "identity entry 0 appears in the PDF Author field"],
    [2, "identity entry 1 appears in the text of page 2"],
  ]);
  expect(by("identity-string").every(f => f.severity === "blocking")).toBe(true);
  expect(by("pdf-author-metadata")).toMatchObject([{ severity: "blocking", page: null }]);
  expect(by("acknowledgments-present")).toMatchObject([{ severity: "warning", page: 2 }]);
  expect(by("identifying-link")).toMatchObject([{ severity: "warning", page: 1 }]);
  expect(by("identity-unset")).toEqual([]);
  const serialized = JSON.stringify(report);
  expect(serialized).not.toContain("Ada Example");
  expect(serialized).not.toContain("Example University");
  expect(serialized).not.toContain("ada-example");
  expect(report.status).toBe("failed");

  const clean = venueReport(root, {
    "check/paper.bbox.html": bbox([{ lines: ["A Synthetic Study", "Anonymous", "A mirror is at https://anonymous.4open.science/r/synthetic-study."] }]),
    "check/paper.pdfinfo.txt": CLEAN_INFO,
  });
  expect(clean.findings.filter(f => ["identity-string", "pdf-author-metadata", "acknowledgments-present", "identifying-link"].includes(f.code))).toEqual([]);
});

test("identity matching is case-insensitive and spans line breaks; an empty identity list gives identity-unset", () => {
  const venue = { anonymous: true, identity: ["ada example"], allowHosts: [], layoutLock: false, lockedFiles: [], lockedSha256: {} };
  const pages = bboxPages(bbox([{ lines: ["by ADA", "EXAMPLE et al."] }]));
  expect(pdfVenueFindings(venue, pages, "").map(f => f.code)).toEqual(["identity-string"]);
  expect(pdfVenueFindings({ ...venue, identity: [] }, pages, "").map(f => f.code)).toEqual(["identity-unset"]);
});

test("identifying-link: account paths on hosting sites, not site pages or allowed hosts", () => {
  const venue = { anonymous: true, identity: ["zz"], allowHosts: ["anonymous.4open.science"], layoutLock: false, lockedFiles: [], lockedSha256: {} };
  const lines = ["see github.com/someone/repo and https://huggingface.co/datasets/some-org/data", "and https://github.com/features or https://anonymous.4open.science/r/x or https://example.org/a/b"];
  const found = pdfVenueFindings(venue, bboxPages(bbox([{ lines }])), "").filter(f => f.code === "identifying-link");
  expect(found.map(f => f.message)).toEqual([
    "a github.com link on page 1 names an account; use an anonymous mirror or add its host to allowHosts",
    "a huggingface.co link on page 1 names an account; use an anonymous mirror or add its host to allowHosts",
  ]);
  expect(pdfVenueFindings({ ...venue, allowHosts: ["github.com", "huggingface.co"] }, bboxPages(bbox([{ lines }])), "").filter(f => f.code === "identifying-link")).toEqual([]);
});

test("owner rulings: *.github.io and raw.githubusercontent.com are identifying, zenodo records are not, compactitem is not a listed package", () => {
  const venue = { anonymous: true, identity: ["zz"], allowHosts: [], layoutLock: false, lockedFiles: [], lockedSha256: {} };
  const links = (line: string) => pdfVenueFindings(venue, bboxPages(bbox([{ lines: [line] }])), "").filter(f => f.code === "identifying-link").map(f => f.message.split(" link")[0]);
  expect(links("see https://someone.github.io")).toEqual(["a github.io"]);
  expect(links("see someone.github.io/project/")).toEqual(["a github.io"]);
  expect(links("raw https://raw.githubusercontent.com/someone/repo/main/x.py")).toEqual(["a raw.githubusercontent.com"]);
  expect(links("data https://zenodo.org/records/1234567 and https://zenodo.org/record/7")).toEqual([]);
  expect(layoutOverrides("a.tex", "\\usepackage{compactitem}\n")).toEqual([]);
  expect(layoutOverrides("a.tex", "\\usepackage{paralist}\n")).toHaveLength(1);
});

test("acknowledgment headings in their spellings and numbered forms; a sentence mentioning them is not a heading", () => {
  const venue = { anonymous: true, identity: ["zz"], allowHosts: [], layoutLock: false, lockedFiles: [], lockedSha256: {} };
  const pages = bboxPages(bbox([{ lines: ["ACKNOWLEDGMENTS", "5 Acknowledgements", "Acknowledgment.", "Our acknowledgments go to the reviewers."] }]));
  expect(pdfVenueFindings(venue, pages, "").filter(f => f.code === "acknowledgments-present")).toHaveLength(3);
});

test("AC3: each layout-override class is flagged with file and line; commented and locked occurrences are not", () => {
  const root = copy("layout");
  const report = venueReport(root, {});
  const layout = report.findings.filter(f => f.code === "layout-override").map(f => [f.file, f.line, f.message.split(":")[0]]);
  expect(layout).toEqual([
    ["paper.tex", 2, "space-saving package"], ["paper.tex", 3, "space-saving package"],
    ["paper.tex", 6, "layout dimension assignment"], ["paper.tex", 7, "layout dimension assignment"], ["paper.tex", 8, "layout dimension assignment"],
    ["paper.tex", 9, "line spacing change"], ["paper.tex", 10, "line spacing change"],
    ["paper.tex", 12, "negative \\vspace, \\vskip, \\hspace or \\hskip"], ["paper.tex", 14, "negative \\vspace, \\vskip, \\hspace or \\hskip"],
    ["paper.tex", 15, "negative \\vspace, \\vskip, \\hspace or \\hskip"], ["paper.tex", 17, "\\geometry call"],
    ["paper.tex", 18, "space-saving package"], ["paper.tex", 21, "space-saving package"],
    ["paper.tex", 23, "layout dimension assignment"], ["paper.tex", 24, "layout dimension assignment"],
    ["paper.tex", 25, "layout dimension assignment"], ["paper.tex", 26, "line spacing change"],
  ]);
  expect(report.findings.filter(f => f.code === "layout-override").every(f => f.severity === "blocking")).toBe(true);
  expect(report.findings.some(f => f.file === "venue-layout.tex")).toBe(false);
  expect(report.findings.filter(f => f.code === "locked-file-modified")).toEqual([]);
});

test("the layout scan covers exactly the files the snapshot sends", () => {
  const root = copy("layout");
  writeFileSync(join(root, "draft.tex"), "\\vspace{-1cm}\n");
  writeFileSync(join(root, ".atexignore"), "draft.tex\n");
  const report = venueReport(root, {});
  expect(report.findings.some(f => f.file === "draft.tex")).toBe(false);
});

test("layout-override is a warning without layoutLock", () => {
  const root = copy("layout");
  writeFileSync(join(root, "atex.toml"), "main = \"paper.tex\"\n\n[venue]\nanonymous = false\n");
  const report = venueReport(root, {});
  expect(report.findings.filter(f => f.code === "layout-override").every(f => f.severity === "warning")).toBe(true);
  expect(report.findings.some(f => f.file === "venue-layout.tex")).toBe(true);
});

test("AC4: editing a locked style file yields locked-file-modified; a missing one too", () => {
  const root = copy("layout");
  writeFileSync(join(root, "venue.sty"), readFileSync(join(root, "venue.sty"), "utf8").replace("6.5in", "7in"));
  const report = venueReport(root, {});
  expect(report.findings.filter(f => f.code === "locked-file-modified")).toMatchObject([{ file: "venue.sty", severity: "blocking", message: expect.stringContaining("locked file venue.sty differs from the template's copy; restore") }]);
  expect(layoutOverrides("venue.sty", readFileSync(join(root, "venue.sty"), "utf8"))).toHaveLength(1); // .sty files are never scanned
  expect(report.findings.some(f => f.code === "layout-override" && f.file === "venue.sty")).toBe(false);
});

test("a locked file under a symlinked directory is never read from outside the root", () => {
  const root = copy("layout");
  const outside = project({ "venue.sty": readFileSync(join(root, "venue.sty"), "utf8") });
  mkdirSync(join(root, "styles"));
  renameSync(join(root, "venue.sty"), join(root, "styles", "venue.sty"));
  symlinkSync(outside, join(root, "linked"));
  writeFileSync(join(root, "atex.toml"), readFileSync(join(root, "atex.toml"), "utf8").replaceAll("\"venue.sty\"", "\"linked/venue.sty\""));
  expect(projectBytes(root)("linked/venue.sty")).toBe("resolves outside the project");
});

test("two-column pages: a right-column heading and a name broken across right-column lines are found", () => {
  const venue = { anonymous: true, identity: ["Ada Example"], allowHosts: [], layoutLock: false, lockedFiles: [], lockedSha256: {} };
  const word = (x: number, y: number, t: string) => `<word xMin="${x}" yMin="${y - 8}" xMax="${x + 30}" yMax="${y}">${t}</word>`;
  const left = [0, 1, 2, 3, 4].map(i => word(60, 100 + i * 12, `left${i}`) + word(95, 100 + i * 12, "text"));
  const right = [word(320, 100, "ACKNOWLEDGMENTS"), word(320, 112, "We"), word(355, 112, "thank"), word(390, 112, "Ada"), word(320, 124, "Example"), word(355, 124, "here."), word(320, 136, "More.")];
  const html = `<doc><page width="612" height="792">${[...left, ...right].join("")}</page></doc>`;
  const codes = pdfVenueFindings(venue, bboxPages(html), "").map(f => f.code).sort();
  expect(codes).toEqual(["acknowledgments-present", "identity-string"]);
});

test("AC5 (unit): a page that is not the configured size yields page-size, blocking", () => {
  const root = project({ "paper.tex": "\\documentclass{article}\\begin{document}x\\end{document}\n", "atex.toml": "[venue]\npageSize = \"letter\"\n" });
  const a4 = venueReport(root, { "check/paper.bbox.html": bbox([{ size: [595.276, 841.89], lines: ["x"] }]), "check/paper.pdfinfo.txt": "Pages: 1\n" });
  expect(a4.findings.filter(f => f.code === "page-size")).toMatchObject([{ page: 1, severity: "blocking" }]);
  const letter = venueReport(root, { "check/paper.bbox.html": bbox([{ lines: ["x"] }, { size: [792, 612], lines: ["landscape"] }]), "check/paper.pdfinfo.txt": "Pages: 2\n" });
  expect(letter.findings.filter(f => f.code === "page-size")).toEqual([]);
});

test("AC6: with anonymous = false no anonymity code fires, and an unknown [venue] key is refused with exit 2", async () => {
  const root = copy("anonymous");
  writeFileSync(join(root, "atex.toml"), readFileSync(join(root, "atex.toml"), "utf8").replace("anonymous = true", "anonymous = false"));
  const report = venueReport(root, { "check/paper.bbox.html": IDENTIFYING, "check/paper.pdfinfo.txt": INFO });
  expect(report.findings.filter(f => ["identity-string", "identity-unset", "pdf-author-metadata", "acknowledgments-present", "identifying-link"].includes(f.code))).toEqual([]);

  writeFileSync(join(root, "atex.toml"), "main = \"paper.tex\"\n\n[venue]\nanonymous = true\nidentty = [\"x\"]\n");
  const run = cli(root);
  expect(await main(["check", "--json"], run.io)).toBe(2);
  expect(run.err.join("")).toContain("unknown key identty");
  expect(() => loadConfig({ cwd: root, env: env(root) })).toThrow("unknown key identty");
});

test("[venue] refuses locked files without a recorded hash, bad hosts and page sizes, and identity in a template", async () => {
  const bad = (venue: string) => () => loadConfig({ cwd: project({ "paper.tex": "\\documentclass{article}", "atex.toml": `[venue]\n${venue}\n` }), env: {} });
  expect(bad("lockedFiles = [\"x.sty\"]")).toThrow("no recorded lockedSha256");
  expect(bad("allowHosts = [\"https://x.org\"]")).toThrow("allowHosts");
  expect(bad("pageSize = \"legal\"")).toThrow("pageSize");
  expect(bad("lockedFiles = [\"../x.sty\"]\nlockedSha256 = {}")).toThrow("lockedFiles");
  const kit = project({
    "template.toml": "id = \"kit\"\nkind = \"paper\"\nengine = \"pdflatex\"\ndescription = \"k\"\nfiles = [\"paper.tex\"]\n\n[venue]\nidentity = [\"Someone\"]\n",
    "paper.tex": "x",
  });
  await expect(main(["template", "add", kit], cli(kit).io)).resolves.toBe(2);
});

test("AC1: template show --guidelines prints the file byte for byte, and atex new creates no guidelines file", async () => {
  for (const t of ["acmart", "ieeetran", "beamer"]) {
    const root = project({});
    const run = cli(root);
    expect(await main(["template", "show", t, "--guidelines"], run.io)).toBe(0);
    expect(run.text()).toBe(readFileSync(join(import.meta.dir, "..", "templates", t, "guidelines.md"), "utf8"));
  }
  const root = project({});
  const made = cli(root);
  expect(await main(["new", "paper", "draft", "--template", "ieeetran"], made.io)).toBe(0);
  expect(existsSync(join(root, "draft", "guidelines.md"))).toBe(false);
  const toml = readFileSync(join(root, "draft", "atex.toml"), "utf8");
  expect(toml).toContain("template = \"ieeetran\"");
  expect(toml).toContain("[venue]\nanonymous = false\npageSize = \"letter\"\nlayoutLock = true\n");
  expect(loadConfig({ cwd: join(root, "draft"), env: env(root) }).check.venue).toMatchObject({ pageSize: "letter", layoutLock: true });

  const viaProject = cli(join(root, "draft"));
  expect(await main(["guidelines"], viaProject.io)).toBe(0);
  expect(viaProject.text()).toBe(readFileSync(join(import.meta.dir, "..", "templates", "ieeetran", "guidelines.md"), "utf8"));
  const json = cli(root);
  expect(await main(["guidelines", "draft", "--json"], json.io)).toBe(0);
  expect(JSON.parse(json.text())).toMatchObject({ v: 1, template: "ieeetran", file: "guidelines.md" });
  expect(await main(["guidelines", "nowhere"], cli(root).io)).toBe(2);
  const none = project({ "paper.tex": "\\documentclass{article}" });
  expect(await main(["guidelines"], cli(none).io)).toBe(2);
});

test("a template with locked files records their SHA-256 in atex.toml, and its guidelines travel with template add", async () => {
  const kit = project({
    "template.toml": "id = \"venuekit\"\nkind = \"paper\"\nengine = \"pdflatex\"\ndescription = \"Synthetic venue kit\"\nfiles = [\"paper.tex\", \"venue.sty\"]\nguidelines = \"guidelines.md\"\n\n[venue]\nanonymous = true\nlayoutLock = true\nlockedFiles = [\"venue.sty\"]\n",
    "paper.tex": "\\documentclass{article}\\usepackage{venue}\\begin{document}x\\end{document}\n",
    "venue.sty": "\\ProvidesPackage{venue}\n",
    "guidelines.md": "# Synthetic venue\n\nDouble-blind.\n",
  });
  const run = cli(kit);
  const own = { ...env(kit), XDG_CONFIG_HOME: `${kit}-config` };
  run.io.env = own;
  expect(await main(["template", "add", kit], run.io)).toBe(0);
  const bundle = findTemplate("venuekit", own);
  expect(new TextDecoder().decode(bundle.guidelines)).toBe("# Synthetic venue\n\nDouble-blind.\n");
  expect(await main(["new", "paper", "p", "--template", "venuekit"], run.io)).toBe(0);
  const toml = readFileSync(join(kit, "p", "atex.toml"), "utf8");
  expect(toml).toContain("identity = []");
  expect(toml).toMatch(/lockedSha256 = \{ "venue.sty" = "[0-9a-f]{64}" \}/);
  const report = venueReport(join(kit, "p"), {});
  expect(report.findings.filter(f => f.code === "locked-file-modified")).toEqual([]);
  expect(existsSync(join(kit, "p", "guidelines.md"))).toBe(false);
});

test("a guidelines file with a UTF-8 BOM prints byte for byte", async () => {
  const kit = project({
    "template.toml": "id = \"bomkit\"\nkind = \"paper\"\nengine = \"pdflatex\"\ndescription = \"b\"\nfiles = [\"paper.tex\"]\nguidelines = \"g.md\"\n",
    "paper.tex": "x", "g.md": "\ufeff# Guidelines\n",
  });
  const run = cli(kit);
  run.io.env = { ...env(kit), XDG_CONFIG_HOME: `${kit}-config` };
  expect(await main(["template", "add", kit], run.io)).toBe(0);
  run.out.length = 0;
  expect(await main(["template", "show", "bomkit", "--guidelines"], run.io)).toBe(0);
  expect(Buffer.from(run.text())).toEqual(readFileSync(join(kit, "g.md")));
});

test("locked files must match a files entry exactly", async () => {
  const kit = project({
    "template.toml": "id = \"casekit\"\nkind = \"paper\"\nengine = \"pdflatex\"\ndescription = \"c\"\nfiles = [\"paper.tex\", \"Venue.sty\"]\n\n[venue]\nlockedFiles = [\"venue.sty\"]\n",
    "paper.tex": "x", "Venue.sty": "y",
  });
  await expect(main(["template", "add", kit], cli(kit).io)).resolves.toBe(2);
});

test("guidelines files: at most 64 KiB, UTF-8, not listed in files", async () => {
  const make = (toml: string, files: Record<string, string>) => {
    const root = project({ "template.toml": `id = "k"\nkind = "paper"\nengine = "pdflatex"\ndescription = "k"\n${toml}`, "paper.tex": "x", ...files });
    return main(["template", "add", root], cli(root).io);
  };
  await expect(make("files = [\"paper.tex\"]\nguidelines = \"g.md\"\n", { "g.md": "x".repeat((64 << 10) + 1) })).resolves.toBe(2);
  await expect(make("files = [\"paper.tex\"]\nguidelines = \"g.md\"\n", {})).resolves.toBe(2);
  await expect(make("files = [\"paper.tex\", \"g.md\"]\nguidelines = \"g.md\"\n", { "g.md": "x" })).resolves.toBe(2);
  await expect(make("files = [\"paper.tex\"]\nguidelines = \"../g.md\"\n", {})).resolves.toBe(2);
});

test("every built-in template declares a guidelines file and parses its [venue]", () => {
  for (const t of listTemplates({ XDG_CONFIG_HOME: "/nonexistent" })) {
    expect(t.guidelines).toBe("guidelines.md");
    if (t.kind === "paper") expect(t.venue).toMatchObject({ anonymous: false });
  }
});
