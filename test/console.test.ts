// P12 (issue #13): the agent-console plugin against a throwaway home and state, with a stand-in container.
import { expect, spyOn, test } from "bun:test";
import { registerConsoleConformance } from "@staix/agent-console/conformance";
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import { lock, projectId } from "../src/build.ts";
import { main, type Io } from "../src/cli.ts";
import { createPlugin } from "../src/console/plugin.ts";
import * as compiled from "../src/compiled.ts";
import { textUnder } from "../src/console/state.ts";
import type { Runner } from "../src/executor/docker.ts";
import { OUTPUT_CAPS, jobnames, readTar, sha256, tar, type Job } from "../src/protocol.ts";
import { project } from "./helpers.ts";

const enc = new TextEncoder();

/** A valid RGBA PNG of the given size. */
function png(width: number, height: number): Uint8Array {
  const table = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (b: Buffer) => { let c = 0xffffffff; for (const x of b) c = table[(c ^ x) & 0xff]! ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type: string, data: Buffer) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type), data]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([len, td, c]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4); ihdr[8] = 8; ihdr[9] = 6;
  const raw = Buffer.alloc(height * (1 + width * 4));
  return new Uint8Array(Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]));
}

const BBOX = '<page width="600" height="800"><word xMin="60" yMin="80" xMax="120" yMax="96">Results</word><word xMin="130" yMin="80" xMax="200" yMax="96">table</word><word xMin="60" yMin="700" xMax="120" yMax="716">Footer</word></page>\n<page width="600" height="800"><word xMin="60" yMin="80" xMax="120" yMax="96">Two</word></page>';
const LOG = "(./paper.tex\nLaTeX Warning: Reference `sec:x' on page 1 undefined on input line 3.\n)";

/** The container stand-in: a two-page PDF whose bytes change with `build`, check outputs, and render PNGs. */
function runner(state: { build: number; fail?: boolean; omit?: string[]; log?: string }): Runner {
  return async (_argv, input) => {
    const parts: Uint8Array[] = [];
    await input(async c => { parts.push(c); });
    const job = JSON.parse(new TextDecoder().decode(readTar(Buffer.concat(parts), () => Infinity).get(".atex/job.json")!)) as Job;
    const name = jobnames(job)[0]!;
    if (state.fail) {
      const failed = { v: 1, status: "failed", steps: [{ name: "latexmk", exitCode: 1, seconds: 1, upToDate: false }], outputs: [], omitted: (state.omit ?? []).map(path => ({ path, bytes: 2, cap: 1, next: "write less" })) };
      const log: [string, Uint8Array][] = state.omit?.includes(`log/${name}.log`) ? [] : [[`log/${name}.log`, enc.encode(LOG)]];
      return { code: 1, stdout: tar([["result.json", enc.encode(JSON.stringify(failed))], ...log]) };
    }
    const pdf = enc.encode(`%PDF-1.5 build ${state.build}`);
    const files: [string, Uint8Array][] = [[`out/${name}.pdf`, pdf], [`log/${name}.log`, enc.encode(state.log ?? LOG)], [`deps/${name}.fls`, enc.encode("")]];
    const tools = job.check ? ["pdfinfo", "pdffonts", "chktex"].map(t => ({ path: `check/${name}.${t}.txt`, exitCode: 0 })).concat({ path: `check/${name}.bbox.html`, exitCode: 0 }) : undefined;
    if (job.check) files.push([`check/${name}.pdfinfo.txt`, enc.encode("Pages: 2\n")], [`check/${name}.pdffonts.txt`, enc.encode("name type\n---- ----\n")], [`check/${name}.chktex.txt`, enc.encode("")], [`check/${name}.bbox.html`, enc.encode(BBOX)], [`aux/${name}.aux`, enc.encode("")]);
    if (job.render) for (let page = job.render.first; page <= Math.min(job.render.last, 2); page++) files.push([`render/${name}-${page}.png`, png(60, 80)]);
    const result = { v: 1, status: "ok", steps: [{ name: "latexmk", exitCode: 0, seconds: 1, upToDate: false }], outputs: [{ variant: "default", path: `out/${name}.pdf`, sha256: await sha256(pdf), pages: 2 }], omitted: [], ...(tools ? { tools } : {}) };
    return { code: 0, stdout: tar([["result.json", enc.encode(JSON.stringify(result))], ...files]) };
  };
}

function setup(mainFile = "paper.tex") {
  const home = project({ [`work/${mainFile}`]: "\\documentclass{article}\n\\begin{document}\nSee \\ref{sec:x}.\n\\end{document}\n" });
  const root = join(home, "work");
  const env = { HOME: home, XDG_CONFIG_HOME: join(home, "config"), XDG_STATE_HOME: join(home, "state"), AGENTHUB_HOME: join(home, "agenthub") };
  const state: { build: number; fail: boolean; omit?: string[]; log?: string } = { build: 1, fail: false };
  const out: string[] = [];
  const err: string[] = [];
  const io: Io = { out: t => { out.push(t); }, err: t => { err.push(t); }, exec: async () => ({ code: 1, stdout: "", stderr: "" }), run: runner(state), cli: "docker", cwd: root, env };
  const cli = async (...args: string[]) => {
    out.length = 0; err.length = 0;
    const code = await main([...args, "--json"], io);
    return { code, json: out.length ? JSON.parse(out.join("")) : null, err: err.join("") };
  };
  return { home, root, env, state, cli, id: projectId(root) };
}

/** The PDF hash the default render folder of a test project shows (render.json). */
const shown = (s: ReturnType<typeof setup>) => JSON.parse(readFileSync(join(s.env.XDG_STATE_HOME, "atex", "projects", s.id, "render", "render.json"), "utf8")).pdfSha256 as string;

function pageAssetId(id: string, pdf: string, file: string): string {
  return `${id}/render/${pdf}/${Buffer.from(file, "utf8").toString("base64url")}`;
}

// Conformance runs at load time, so its fixture is a project that has been checked and rendered.
const fixture = setup();
await fixture.cli("console", "add");
await fixture.cli("check");
await fixture.cli("render", "--pages", "1-2");
registerConsoleConformance(createPlugin({ env: fixture.env, start: () => {} }), {
  home: join(fixture.home, "agenthub"),
  destructive: [{ action: "rebuild", project: fixture.id }, { action: "render", project: fixture.id }],
  assets: [`${fixture.id}/pdf`, pageAssetId(fixture.id, shown(fixture), "paper-1.png")],
  reviewDocs: [{ panel: "pages", pick: (snap: Record<string, unknown>) => ((snap.byProject as Record<string, { review: { doc: unknown } }>)[fixture.id]!.review.doc) }],
});

async function provider(env: Record<string, string>, start: (args: string[], cwd: string) => void | Promise<void> = () => {}) {
  return createPlugin({ env, start }).open({ home: env.AGENTHUB_HOME!, log: () => {} });
}

async function reviewIdentity(p: Awaited<ReturnType<typeof provider>>, id: string) {
  const snapshot = await p.snapshot({ after: 0, panel: "pages" }) as {
    byProject: Record<string, { review: { doc: { path: string; contentHash: string; pages: { label: string }[] } } }>;
  };
  return snapshot.byProject[id]!.review.doc;
}

test("AC2: the Build panel holds the findings atex check --json printed, and the Pages panel every rendered page", async () => {
  const s = setup();
  expect((await s.cli("console", "add")).json.projects).toEqual([s.root]);
  const checked = await s.cli("check");
  expect(checked.code).toBe(1);
  await s.cli("render", "--pages", "1-2");
  const p = await provider(s.env);
  const snap = await p.snapshot({ after: 0, panel: "build" }) as { projects: { id: string }[]; byProject: Record<string, { findings: { code: string; message: string }[]; checkCurrent: boolean; review: { doc: { pages: unknown[] } } }> };
  const data = snap.byProject[s.id]!;
  expect(data.findings.map(f => [f.code, f.message])).toEqual(checked.json.findings.map((f: { code: string; message: string }) => [f.code, f.message]));
  expect(data.checkCurrent).toBe(true);
  expect((await reviewIdentity(p, s.id)).pages).toHaveLength(2);
});

test("AC3: assets are only the declared PDF and the PNGs the render folder lists; nothing else is reachable", async () => {
  const s = setup();
  await s.cli("console", "add");
  await s.cli("check");
  await s.cli("render", "--pages", "1-2");
  writeFileSync(join(s.home, "secret.png"), png(1, 1));
  const renderDir = join(s.env.XDG_STATE_HOME, "atex", "projects", s.id, "render");
  symlinkSync(join(s.home, "secret.png"), join(renderDir, "paper-9.png"));
  writeFileSync(join(s.root, "notes.txt"), "source");
  const p = await provider(s.env);
  expect((await p.asset!({ id: `${s.id}/pdf` }))?.mime).toBe("application/pdf");
  const hash = shown(s);
  expect((await p.asset!({ id: pageAssetId(s.id, hash, "paper-1.png") }))?.mime).toBe("image/png");
  expect(await p.asset!({ id: pageAssetId(s.id, "0".repeat(64), "paper-1.png") })).toBeNull();
  // A render folder that is a link (here to a copy outside the state directory) serves nothing.
  const outside = join(s.home, "outside-render");
  cpSync(renderDir, outside, { recursive: true });
  renameSync(renderDir, `${renderDir}.real`);
  symlinkSync(outside, renderDir);
  expect(await p.asset!({ id: pageAssetId(s.id, hash, "paper-1.png") })).toBeNull();
  renameSync(renderDir, `${renderDir}.link`);
  renameSync(`${renderDir}.real`, renderDir);
  for (const id of [pageAssetId(s.id, hash, "paper-9.png"), pageAssetId(s.id, hash, "../../../secret-1.png"), `${s.id}/notes.txt`, `${s.id}/render/notes.txt`, "0000000000000000/pdf", "../pdf", `${s.id}/render/paper-sheet.png`]) {
    expect(await p.asset!({ id })).toBeNull();
  }
});

test("AC4: rebuild and render need the confirm flow and its current fingerprint before the CLI starts", async () => {
  const s = setup();
  await s.cli("console", "add");
  await s.cli("check");
  const started: [string[], string][] = [];
  const p = await provider(s.env, (args, cwd) => { started.push([args, cwd]); });
  const ask = await p.action({ action: "rebuild", project: s.id });
  expect(ask).toMatchObject({ ok: false, needsConfirm: true, preview: expect.arrayContaining([expect.stringContaining("atex check")]) });
  expect(await p.action({ action: "rebuild", project: s.id, confirmed: true, fingerprint: "0000000000000000" })).toMatchObject({ needsConfirm: true });
  expect(started).toEqual([]);
  const fingerprint = (ask as { fingerprint: string }).fingerprint;
  expect(await p.action({ action: "rebuild", project: s.id, confirmed: true, fingerprint })).toMatchObject({ ok: true });
  expect(started).toEqual([[["check"], s.root]]);
  // A new build changes the receipt, so an old confirmation no longer counts.
  s.state.build = 2;
  await s.cli("check");
  expect(await p.action({ action: "rebuild", project: s.id, confirmed: true, fingerprint })).toMatchObject({ needsConfirm: true });
  const render = await p.action({ action: "render", project: s.id }) as { fingerprint: string };
  await p.action({ action: "render", project: s.id, confirmed: true, fingerprint: render.fingerprint });
  expect(started.at(-1)).toEqual([["render", "--pages", "1-2"], s.root]);
});

test("AC5/AC6: a note on a page region carries page, rect, the text under it and the PDF hash; after a rebuild it is stale, never dropped", async () => {
  const s = setup();
  await s.cli("console", "add");
  await s.cli("check");
  await s.cli("render", "--pages", "1-2");
  const p = await provider(s.env);
  const { path, contentHash } = await reviewIdentity(p, s.id);
  const anchor = { path, contentHash, selectors: [{ kind: "page", page: 1, rect: [0.05, 0.05, 0.5, 0.2] }] };
  expect(await p.action({ action: "comment", project: s.id, anchor: { ...anchor, contentHash: undefined }, body: "no identity" })).toMatchObject({ ok: false, error: expect.stringContaining("reload") });
  expect(await p.action({ action: "comment", project: s.id, anchor, body: "Move this table up" }, { identity: "local", node: "n", via: "console", actor: { kind: "person", id: "local" } })).toMatchObject({ ok: true });
  expect(await p.action({ action: "comment", project: s.id, anchor: { ...anchor, selectors: [{ kind: "page", page: 9 }] }, body: "x" })).toMatchObject({ ok: false, error: expect.stringContaining("select a page") });
  const listed = await s.cli("notes", "list");
  const pdf = (await s.cli("check")).code !== undefined ? JSON.parse(readFileSync(join(s.env.XDG_STATE_HOME, "atex", "projects", s.id, "last", "receipt.json"), "utf8")).outputs[0].sha256 : "";
  expect(listed.json.notes).toEqual([expect.objectContaining({ page: 1, rect: [0.05, 0.05, 0.5, 0.2], text: "Move this table up", under: "Results table", pdfSha256: pdf, state: "open", stale: false })]);
  const id = listed.json.notes[0].id;

  s.state.build = 2;
  await s.cli("check");
  const after = await s.cli("notes", "list");
  expect(after.json.notes).toEqual([expect.objectContaining({ id, stale: true })]);
  type Snap = { byProject: Record<string, { morePages?: string; review: { doc: { contentHash: string }; threads: { anchor: { contentHash: string } }[] } }> };
  // Until the pages are rendered again they still show the earlier PDF, and the note stays on them.
  const before = (await p.snapshot({ after: 0, panel: "pages" }) as Snap).byProject[s.id]!;
  expect(before.review.threads[0]!.anchor.contentHash).toBe(before.review.doc.contentHash);
  expect(before.morePages).toContain("earlier build");
  // A mark drawn on those old images is refused once the folder shows the new build.
  const oldAsset = pageAssetId(s.id, shown(s), "paper-1.png");
  await s.cli("render", "--pages", "1-2");
  // An image the panel fetches after the new render, by the id of the old one, is refused rather than mixed in.
  expect(await p.asset!({ id: oldAsset })).toBeNull();
  const now = (await p.snapshot({ after: 0, panel: "pages" }) as Snap).byProject[s.id]!.review;
  expect(now.threads[0]!.anchor.contentHash).not.toBe(now.doc.contentHash);
  expect(await p.action({ action: "comment", project: s.id, anchor: { ...anchor, contentHash: pdf }, body: "late" })).toMatchObject({ ok: false, error: expect.stringContaining("reload") });
  expect((await s.cli("notes", "list")).json.notes).toHaveLength(1);
  expect((await s.cli("notes", "resolve", id)).json.note).toMatchObject({ id, state: "resolved" });
  expect((await s.cli("notes", "show", "ffffffff")).code).toBe(2);
});

test("textUnder keeps the words whose centre is inside the rectangle of that page", () => {
  expect(textUnder(BBOX, 1, [0, 0, 1, 0.2])).toBe("Results table");
  expect(textUnder(BBOX, 1, null)).toBe("Results table Footer");
  expect(textUnder(BBOX, 3, null)).toBeNull();
  expect(textUnder(BBOX.replace("Results", "&amp;lt;"), 1, null)).toBe("&lt; table Footer");
});

test("setup console previews, writes the registration the console reads, refuses a foreign file and undoes only its own", async () => {
  const s = setup();
  const file = join(s.env.AGENTHUB_HOME, "console", "plugins", "atex.json");
  expect((await s.cli("setup", "console")).json).toMatchObject({ mode: "preview", change: "add", applied: false });
  expect(existsSync(file)).toBe(false);
  const applied = await s.cli("setup", "console", "--apply");
  expect(applied.json).toMatchObject({ change: "add", applied: true });
  const written = JSON.parse(readFileSync(file, "utf8"));
  const module = String(written.module);
  expect(module).toMatch(/src\/console\/plugin\.ts$/);
  expect([written.api, written.tool]).toEqual([1, "atex"]);
  expect(written.sha256).toBe(new Bun.CryptoHasher("sha256").update(readFileSync(module)).digest("hex"));
  expect(statSync(file).mode & 0o777).toBe(0o600);
  expect((await s.cli("setup", "console", "--apply")).json.change).toBe("unchanged");
  expect((await s.cli("setup", "console", "--undo")).json.change).toBe("removed");
  expect(existsSync(file)).toBe(false);
  mkdirSync(join(s.env.AGENTHUB_HOME, "console", "plugins"), { recursive: true });
  writeFileSync(file, JSON.stringify({ api: 1, tool: "other", module: "/x.ts", sha256: "0".repeat(64) }));
  expect((await s.cli("setup", "console", "--apply")).code).toBe(2);
  expect(JSON.parse(readFileSync(file, "utf8")).tool).toBe("other");
  utimesSync(file, new Date(), new Date());
});

test("#60: a compiled build refuses setup console in every mode and leaves an existing registration alone", async () => {
  const s = setup();
  const file = join(s.env.AGENTHUB_HOME, "console", "plugins", "atex.json");
  const spy = spyOn(compiled, "compiledBuild").mockReturnValue(true);
  try {
    for (const mode of [[], ["--apply"], ["--undo"]]) {
      const refused = await s.cli("setup", "console", ...mode);
      expect(refused).toMatchObject({ code: 2, json: null });
      expect(refused.err).toContain("no plugin file on disk");
      expect(refused.err).toContain(`run ${["atex setup console", ...mode].join(" ")} from the npm package`);
      expect(refused.err).not.toContain("asuite");
      expect(existsSync(file)).toBe(false);
    }
    spy.mockReturnValue(false);
    await s.cli("setup", "console", "--apply");
    const bytes = readFileSync(file, "utf8");
    spy.mockReturnValue(true);
    expect((await s.cli("setup", "console", "--undo")).code).toBe(2);
    expect(readFileSync(file, "utf8")).toBe(bytes);
  } finally { spy.mockRestore(); }
});

test("console add refuses a folder atex cannot build; remove and list keep the user config list", async () => {
  const s = setup();
  expect((await s.cli("console", "add", join(s.home, "config-missing"))).code).toBe(2);
  await s.cli("console", "add");
  expect((await s.cli("console", "list")).json.projects).toEqual([s.root]);
  expect((await s.cli("console", "remove")).json.projects).toEqual([]);
  expect(JSON.parse(readFileSync(join(s.env.XDG_CONFIG_HOME, "atex", "console.json"), "utf8"))).toEqual({ v: 1, projects: [] });
});

test("an unreadable note store is refused, never replaced by an empty one", async () => {
  const s = setup();
  await s.cli("console", "add");
  await s.cli("check");
  await s.cli("render", "--pages", "1-2");
  const store = join(s.env.XDG_STATE_HOME, "atex", "projects", s.id, "notes.json");
  writeFileSync(store, "{ not json");
  const p = await provider(s.env);
  const { path, contentHash } = await reviewIdentity(p, s.id);
  const anchor = { path, contentHash, selectors: [{ kind: "page", page: 1 }] };
  expect(await p.action({ action: "comment", project: s.id, anchor, body: "x" })).toMatchObject({ ok: false, error: expect.stringContaining("cannot be read") });
  expect(await p.action({ action: "comment", project: s.id, anchor: { selectors: "bad" }, body: "x" })).toMatchObject({ ok: false });
  expect(readFileSync(store, "utf8")).toBe("{ not json");
  expect((await s.cli("notes", "list")).code).toBe(3);
});

test("setup console leaves a link or a non-atex file at the registration path alone", async () => {
  const s = setup();
  const file = join(s.env.AGENTHUB_HOME, "console", "plugins", "atex.json");
  expect((await s.cli("setup", "console", "--undo")).json.change).toBe("absent");
  mkdirSync(join(s.env.AGENTHUB_HOME, "console", "plugins"), { recursive: true });
  writeFileSync(join(s.home, "elsewhere.json"), "{}");
  symlinkSync(join(s.home, "elsewhere.json"), file);
  expect((await s.cli("setup", "console", "--apply")).code).toBe(2);
  expect((await s.cli("setup", "console", "--undo")).code).toBe(2);
  expect(readFileSync(join(s.home, "elsewhere.json"), "utf8")).toBe("{}");
});


test("a comment binds to the ordered displayed pages even when the PDF hash stays the same", async () => {
  const s = setup();
  await s.cli("console", "add");
  await s.cli("check");
  await s.cli("render", "--pages", "1");
  const p = await provider(s.env);
  const comment = (doc: Awaited<ReturnType<typeof reviewIdentity>>, body: string) =>
    p.action({ action: "comment", project: s.id, body, anchor: { path: doc.path, contentHash: doc.contentHash, selectors: [{ kind: "page", page: 1 }] } });
  const first = await reviewIdentity(p, s.id);

  await s.cli("render", "--pages", "2");
  const second = await reviewIdentity(p, s.id);
  expect(second.contentHash).toBe(first.contentHash);
  expect(second.path).not.toBe(first.path);
  expect(await comment(first, "stale range")).toMatchObject({ ok: false, error: expect.stringContaining("reload") });
  expect(await comment(second, "selected second page")).toMatchObject({ ok: true });

  await s.cli("render", "--pages", "1-2");
  const both = await reviewIdentity(p, s.id);
  const dir = join(s.env.XDG_STATE_HOME, "atex", "projects", s.id);
  rmSync(join(dir, "render", "paper-1.png"));
  const remaining = await reviewIdentity(p, s.id);
  expect(remaining.pages.map(page => page.label)).toEqual(["p. 2"]);
  expect(await comment(both, "stale availability")).toMatchObject({ ok: false, error: expect.stringContaining("reload") });
  writeFileSync(join(dir, "last", "bbox.html"), BBOX.replace("Two", "stale text"));
  expect(await comment(remaining, "first visible slot")).toMatchObject({ ok: true });
  expect((await s.cli("notes", "list")).json.notes.map(({ text, page, under }: { text: string; page: number; under: string | null }) => ({ text, page, under })))
    .toEqual([{ text: "selected second page", page: 2, under: "Two" }, { text: "first visible slot", page: 2, under: null }]);
});


test("the console provider uses its declared paths without reading the project sources again", async () => {
  const s = setup();
  await s.cli("console", "add");
  await s.cli("check");
  await s.cli("render", "--pages", "1");
  rmSync(join(s.root, "paper.tex"));
  const p = await provider(s.env);
  expect(await p.snapshot({ after: 0, panel: "pages" })).toMatchObject({
    projects: [expect.objectContaining({ id: s.id, status: "ok" })],
  });
  expect((await p.asset!({ id: `${s.id}/pdf` }))?.mime).toBe("application/pdf");
});

test("notes, check and render JSON symlinks never expose outside contents", async () => {
  const s = setup();
  await s.cli("console", "add");
  await s.cli("check");
  await s.cli("render", "--pages", "1");
  const dir = join(s.env.XDG_STATE_HOME, "atex", "projects", s.id);
  const p = await provider(s.env);
  const render = join(dir, "render", "render.json");
  const hash = shown(s);
  const check = join(dir, "last", "check.json");
  for (const file of [render, check]) {
    const outside = join(s.home, file === render ? "outside-render.json" : "outside-check.json");
    renameSync(file, outside);
    symlinkSync(outside, file);
  }
  symlinkSync(join(s.home, "missing-notes.json"), join(dir, "notes.json"));
  expect((await s.cli("notes", "list")).code).toBe(3);
  writeFileSync(join(s.home, "missing-notes.json"), JSON.stringify({ v: 1, notes: [{ text: "outside notes" }] }));
  expect((await s.cli("notes", "list")).code).toBe(3);
  expect(await p.asset!({ id: pageAssetId(s.id, hash, "paper-1.png") })).toBeNull();
  expect(await p.snapshot({ after: 0, panel: "build" })).toMatchObject({ byProject: { [s.id]: { findings: [] } } });
});

test("invalid project lists are refused without replacing their contents", async () => {
  const s = setup();
  await s.cli("console", "add");
  const file = join(s.env.XDG_CONFIG_HOME, "atex", "console.json");
  for (const bad of [
    "{ invalid", '{"v":1,"projects":[null]}', '{"v":1,"projects":[],"future":true}',
    JSON.stringify({ v: 1, projects: [{ root: s.root, stateDir: s.root, outputs: [join(s.root, "paper.pdf")], variant: null, future: true }] }),
  ]) {
    writeFileSync(file, bad);
    expect((await s.cli("console", "list")).code).toBe(2);
    expect((await s.cli("console", "add")).code).toBe(2);
    expect((await s.cli("console", "remove")).code).toBe(2);
    expect(readFileSync(file, "utf8")).toBe(bad);
  }
  writeFileSync(file, JSON.stringify({ v: 1, projects: [s.root] }));
  expect((await s.cli("console", "list")).json.projects).toEqual([s.root]);
  expect((await s.cli("console", "add")).code).toBe(0);
  expect(JSON.parse(readFileSync(file, "utf8")).projects[0]).toMatchObject({ root: s.root, outputs: [join(s.root, "paper.pdf")] });
});


test("a newer unsuccessful build does not mark an earlier failed check current", async () => {
  const s = setup();
  await s.cli("console", "add");
  s.state.fail = true;
  expect((await s.cli("check")).code).toBe(1);
  const p = await provider(s.env);
  const current = async () => {
    const snap = await p.snapshot({ after: 0, panel: "build" }) as { byProject: Record<string, { checkCurrent: boolean }> };
    return snap.byProject[s.id]!.checkCurrent;
  };
  expect(await current()).toBe(true);
  expect((await s.cli("build")).code).toBe(1);
  expect(await current()).toBe(false);
});


test("a confirmed action that cannot start the CLI returns a recoverable error", async () => {
  const s = setup();
  await s.cli("console", "add");
  const p = await provider(s.env, async () => { throw Object.assign(new Error("spawn test"), { code: "ENOENT" }); });
  const first = await p.action({ action: "rebuild", project: s.id }) as { fingerprint: string };
  expect(await p.action({ action: "rebuild", project: s.id, confirmed: true, fingerprint: first.fingerprint }))
    .toMatchObject({ ok: false, error: expect.stringContaining("ENOENT") });
});

test("a console running on a Bun below the floor reports it instead of a start", async () => {
  const s = setup();
  await s.cli("console", "add");
  const p = await createPlugin({ env: s.env }).open({ home: s.env.AGENTHUB_HOME!, log: () => {} });
  const first = await p.action({ action: "rebuild", project: s.id }) as { fingerprint: string };
  const versions = Object.getOwnPropertyDescriptor(process, "versions")!;
  Object.defineProperty(process, "versions", { ...versions, value: { ...process.versions, bun: "0.0.1" } });
  try {
    expect(await p.action({ action: "rebuild", project: s.id, confirmed: true, fingerprint: first.fingerprint }))
      .toMatchObject({ ok: false, error: expect.stringContaining("the console runs on Bun 0.0.1") });
  } finally { Object.defineProperty(process, "versions", versions); }
});


test("a failed render restores the manifest and the earlier page review", async () => {
  const s = setup();
  await s.cli("console", "add");
  expect((await s.cli("render", "--pages", "1")).code).toBe(0);
  const p = await provider(s.env);
  const original = await reviewIdentity(p, s.id);
  const dir = join(s.env.XDG_STATE_HOME, "atex", "projects", s.id, "render");
  const initialBytes = readFileSync(join(dir, "paper-1.png"));
  mkdirSync(join(dir, "paper-2.png"));
  s.state.build = 2;
  expect((await s.cli("render", "--pages", "1-2")).code).toBe(3);
  expect(await reviewIdentity(p, s.id)).toEqual(original);
  expect(readFileSync(join(dir, "paper-1.png"))).toEqual(initialBytes);
});


test("the console serves page images at the renderer's byte cap and refuses larger files", async () => {
  const s = setup();
  await s.cli("console", "add");
  expect((await s.cli("render", "--pages", "1")).code).toBe(0);
  const p = await provider(s.env);
  const id = pageAssetId(s.id, shown(s), "paper-1.png");
  const file = join(s.env.XDG_STATE_HOME, "atex", "projects", s.id, "render", "paper-1.png");
  // Keep the PNG header intact and vary the file size to exercise the asset reader's two bounds.
  truncateSync(file, OUTPUT_CAPS.png);
  expect((await p.asset!({ id }))?.bytes.byteLength).toBe(OUTPUT_CAPS.png);
  truncateSync(file, OUTPUT_CAPS.png + 1);
  expect(await p.asset!({ id })).toBeNull();
});


test("console add reports the project cap as a usage error and preserves the list", async () => {
  const s = setup();
  await s.cli("console", "add");
  const file = join(s.env.XDG_CONFIG_HOME, "atex", "console.json");
  const full = JSON.stringify({ v: 1, projects: Array.from({ length: 200 }, (_, i) => join(s.home, `saved-${i}`)) });
  writeFileSync(file, full);
  expect(await s.cli("console", "add")).toMatchObject({ code: 2, err: expect.stringContaining("atex console remove") });
  expect(readFileSync(file, "utf8")).toBe(full);
});


test("the Pages panel serves renderer filenames containing spaces and non-ASCII text", async () => {
  const s = setup("실험 결과 #1.tex");
  expect((await s.cli("console", "add")).code).toBe(0);
  expect((await s.cli("render", "--pages", "1")).code).toBe(0);
  const p = await provider(s.env);
  const pdf = shown(s);
  const filename = "실험 결과 #1-1.png";
  const id = pageAssetId(s.id, pdf, filename);
  expect(id.length).toBeLessThanOrEqual(512);
  expect(await p.snapshot({ after: 0, panel: "pages" })).toMatchObject({
    byProject: { [s.id]: { review: { doc: { pages: [{ label: "p. 1", asset: id }] } } } },
  });
  expect(await p.asset!({ id })).toMatchObject({ mime: "image/png", name: filename });
  expect(await p.asset!({ id: pageAssetId(s.id, pdf, "../실험 결과 #1-1.png") })).toBeNull();
});


test("adding a project through a directory alias uses the build's canonical state and deduplicates", async () => {
  const s = setup();
  const alias = join(s.home, "alias");
  symlinkSync(s.root, alias);
  const file = join(s.env.XDG_CONFIG_HOME, "atex", "console.json");
  mkdirSync(join(s.env.XDG_CONFIG_HOME, "atex"), { recursive: true });
  writeFileSync(file, JSON.stringify({ v: 1, projects: [alias, s.root] }));
  expect(await s.cli("console", "add", alias)).toMatchObject({ code: 0, json: { projects: [s.root] } });
  expect(await s.cli("console", "add", s.root)).toMatchObject({ code: 0, json: { projects: [s.root] } });
  expect((await s.cli("render", "--pages", "1")).code).toBe(0);
  const p = await provider(s.env);
  expect((await reviewIdentity(p, s.id)).pages.map(p => p.label)).toEqual(["p. 1"]);
  expect((await p.asset!({ id: `${s.id}/pdf` }))?.mime).toBe("application/pdf");
});


test("console setup and undo report registration lock contention as an environment error", async () => {
  const s = setup();
  const dir = join(s.env.AGENTHUB_HOME, "console", "plugins");
  const file = join(dir, "atex.json");
  expect((await s.cli("setup", "console", "--apply")).code).toBe(0);
  const before = readFileSync(file, "utf8");
  const release = lock(dir)!;
  try {
    expect(await s.cli("setup", "console", "--undo")).toMatchObject({ code: 3, err: expect.stringContaining("run it again") });
    expect(readFileSync(file, "utf8")).toBe(before);
    rmSync(file);
    expect(await s.cli("setup", "console", "--apply")).toMatchObject({ code: 3, err: expect.stringContaining("run it again") });
    expect(existsSync(file)).toBe(false);
  } finally { release(); }
  expect((await s.cli("setup", "console", "--apply")).code).toBe(0);
});


test("render through an output alias keeps the default render manifest current", async () => {
  const s = setup();
  await s.cli("console", "add");
  expect((await s.cli("render", "--pages", "1")).code).toBe(0);
  const oldHash = shown(s);
  const dir = join(s.env.XDG_STATE_HOME, "atex", "projects", s.id, "render");
  const alias = join(s.home, "render-alias");
  symlinkSync(dir, alias);
  s.state.build = 2;
  expect((await s.cli("render", "--out", alias, "--pages", "2")).code).toBe(0);
  expect(shown(s)).not.toBe(oldHash);
  expect(existsSync(join(dir, "paper-1.png"))).toBe(false);
  const p = await provider(s.env);
  const review = await reviewIdentity(p, s.id);
  expect(review.contentHash).toBe(shown(s));
  expect(review.pages.map(page => page.label)).toEqual(["p. 2"]);
});

const why = (...entries: string[]) => `Missing or unusable: ${entries.join(", ")}. The README lists what to do for each under "Checks that could not run".`;

/** Two-output projects (issue #61): a successful check of `paper-main.pdf` and `paper-notes.pdf`, then edits of its stored state. */
async function twoOutputs() {
  const home = project({
    "work/paper.tex": "\\documentclass{article}\n\\begin{document}\nFixture.\n\\end{document}\n",
    "work/atex.toml": '[[variants]]\nname = "main"\n[[variants]]\nname = "notes"\n',
  });
  const root = join(home, "work"), id = projectId(root);
  const env = { HOME: home, XDG_CONFIG_HOME: join(home, "config"), XDG_STATE_HOME: join(home, "state"), AGENTHUB_HOME: join(home, "agenthub") };
  const state = { notes: "notes 1", missing: "", err: "" };
  const run: Runner = async (_argv, input) => {
    const parts: Uint8Array[] = [];
    await input(async c => { parts.push(c); });
    const job = JSON.parse(new TextDecoder().decode(readTar(Buffer.concat(parts), () => Infinity).get(".atex/job.json")!)) as Job;
    const files: [string, Uint8Array][] = [], outputs = [], tools = [];
    for (const [i, name] of jobnames(job).entries()) {
      const pdf = enc.encode(`%PDF-1.5 ${i ? state.notes : "main"}`);
      files.push([`out/${name}.pdf`, pdf]);
      for (const path of [`log/${name}.log`, `deps/${name}.fls`]) if (path !== state.missing) files.push([path, enc.encode("")]);
      outputs.push({ variant: job.variants[i]!.name, path: `out/${name}.pdf`, sha256: await sha256(pdf), pages: 2 });
      if (!job.check) continue;
      if (state.missing !== `aux/${name}.aux`) files.push([`aux/${name}.aux`, enc.encode("")]);
      const evidence = { "pdfinfo.txt": "Pages: 2\n", "pdffonts.txt": "name type\n---- ----\n", "bbox.html": BBOX, ...(i ? {} : { "chktex.txt": "" }) };
      for (const [tool, text] of Object.entries(evidence)) {
        const path = `check/${name}.${tool}`;
        if (path === state.missing) continue;
        files.push([path, enc.encode(text)]);
        tools.push({ path, exitCode: 0 });
      }
    }
    const steps = job.variants.map(v => ({ name: `latexmk:${v.name}`, exitCode: 0, seconds: 1, upToDate: false }));
    const result = { v: 1, status: "ok", steps, outputs, omitted: [], ...(job.check ? { tools } : {}) };
    return { code: 0, stdout: tar([["result.json", enc.encode(JSON.stringify(result))], ...files]) };
  };
  const io: Io = { out: () => {}, err: text => { state.err += text; }, exec: async () => ({ code: 1, stdout: "", stderr: "" }), run, cli: "docker", cwd: root, env };
  const cli = (...args: string[]) => main([...args, "--json"], io);
  const last = (name: string) => join(env.XDG_STATE_HOME, "atex", "projects", id, "last", name);
  const edit = (name: string, change: (data: any) => void) => {
    const data = JSON.parse(readFileSync(last(name), "utf8"));
    change(data);
    writeFileSync(last(name), JSON.stringify(data));
  };
  expect(await cli("console", "add")).toBe(0);
  const p = await provider(env);
  const build = async () => (await p.snapshot({ after: 0, panel: "build" }) as { byProject: Record<string, { checkCurrent: boolean | null; checkNotice?: string }> }).byProject[id]!;
  return { root, state, cli, edit, last, current: async () => (await build()).checkCurrent, notice: async () => (await build()).checkNotice };
}

test("#61 AC1: a changed notes PDF makes the check stale while the main PDF and the sources stay the same", async () => {
  const s = await twoOutputs();
  expect(await s.cli("check")).toBe(0);
  expect(await s.current()).toBe(true);
  const before = JSON.parse(readFileSync(s.last("receipt.json"), "utf8"));
  s.state.notes = "notes 2";
  expect(await s.cli("build")).toBe(0);
  const after = JSON.parse(readFileSync(s.last("receipt.json"), "utf8"));
  expect(after.sourceTreeSha256).toBe(before.sourceTreeSha256);
  expect(after.outputs[0]).toEqual(before.outputs[0]);
  expect(await s.current()).toBe(false);
  expect(await s.cli("check")).toBe(0);
  expect(await s.current()).toBe(true);
});

test("#61 AC1: the order of the outputs does not decide whether a check is current", async () => {
  for (const file of ["receipt.json", "result.json"]) {
    const s = await twoOutputs();
    await s.cli("check");
    s.edit(file, data => { data.outputs.reverse(); });
    expect(await s.current()).toBe(true);
  }
  const s = await twoOutputs();
  await s.cli("check");
  s.edit("check.json", data => { data.checked.reverse(); });
  expect(await s.current()).toBe(true);
});

test("#61 AC2: missing, duplicate, malformed or legacy multi-output identity is unknown, and a definite difference is stale", async () => {
  const cases: [string, (data: any) => void, boolean | null][] = [
    ["check.json", data => { delete data.checked; }, null],
    ["check.json", data => { data.checked.pop(); }, null],
    ["check.json", data => { data.checked.push(data.checked[1]); }, null],
    ["check.json", data => { data.checked.push({ variant: "other", sha256: "0".repeat(64), complete: true }); }, null],
    ["check.json", data => { data.checked[1] = null; }, null],
    ["check.json", data => { data.checked = "both"; }, null],
    ["check.json", data => { delete data.checked[1].sha256; }, null],
    ["check.json", data => { data.checked[1].sha256 = ""; }, null],
    ["check.json", data => { delete data.checked[1].complete; }, null],
    ["check.json", data => { data.checked[1].complete = "yes"; }, null],
    ["check.json", data => { delete data.sourceTreeSha256; }, null],
    ["check.json", data => { data.sourceTreeSha256 = ""; }, null],
    ["check.json", data => { data.sourceTreeSha256 = "not a digest"; }, null],
    ["check.json", data => { data.sourceTreeSha256 = "0".repeat(64); }, false],
    ["check.json", data => { data.status = "build-failed"; }, false],
    ["result.json", data => { data.outputs.pop(); }, null],
    ["result.json", data => { data.outputs[1].variant = data.outputs[0].variant; }, null],
    ["result.json", data => { data.outputs[1].path = data.outputs[0].path; }, null],
    ["result.json", data => { delete data.outputs[1].path; }, null],
    ["receipt.json", data => { data.outputs.pop(); }, null],
    ["receipt.json", data => { data.outputs[1] = null; }, null],
    ["receipt.json", data => { data.outputs[1].name = data.outputs[0].name; }, null],
    ["receipt.json", data => { data.outputs[1].name = "other.pdf"; }, null],
    ["receipt.json", data => { delete data.outputs[1].name; }, null],
    // The same two digests under each other's names.
    ["receipt.json", data => { [data.outputs[0].sha256, data.outputs[1].sha256] = [data.outputs[1].sha256, data.outputs[0].sha256]; }, false],
    // A build by an atex that did not record its sources.
    ["result.json", data => { delete data.sourceTreeSha256; }, null],
    // A build whose PDFs could not be replaced leaves the receipt of the build before it.
    ["receipt.json", data => { data.outputs[1].sha256 = "0".repeat(64); }, false],
    ["receipt.json", data => { data.sourceTreeSha256 = "0".repeat(64); }, false],
    ["receipt.json", data => { data.sourceTreeSha256 = ""; }, null],
    ["receipt.json", data => { data.sourceTreeSha256 = "0".repeat(63); }, null],
    ["result.json", data => { data.sourceTreeSha256 = ""; }, null],
  ];
  const s = await twoOutputs();
  await s.cli("check");
  const saved = new Map(["check.json", "result.json", "receipt.json"].map(name => [name, readFileSync(s.last(name))] as const));
  for (const [file, change, expected] of cases) {
    s.edit(file, change);
    expect([change.toString(), await s.current()]).toEqual([change.toString(), expected]);
    expect(await s.notice()).toContain(expected === null ? "not known" : "earlier build");
    writeFileSync(s.last(file), saved.get(file)!);
  }
  expect(await s.current()).toBe(true);
});

test("#61 AC3: a PDF whose evidence is missing is recorded and shown as not fully checked", async () => {
  const s = await twoOutputs();
  await s.cli("check");
  expect(await s.notice()).toBeUndefined();
  s.state.missing = "check/paper-notes.pdffonts.txt";
  await s.cli("check");
  const { checked } = JSON.parse(readFileSync(s.last("check.json"), "utf8"));
  expect(checked.map((c: { variant: string; complete: boolean }) => [c.variant, c.complete])).toEqual([["main", true], ["notes", false]]);
  expect(await s.current()).toBe(true);
  expect(await s.notice()).toBe(`Some checks could not run on: notes. ${why("check/paper-notes.pdffonts.txt")}`);
  s.edit("check.json", data => { data.sourceTreeSha256 = "0".repeat(64); });
  expect(await s.notice()).toBe("The findings are from an earlier build; run Rebuild and check. Some checks could not run on: notes. " + why("check/paper-notes.pdffonts.txt"));
  // ChkTeX reads the shared sources once, so its failure concerns every PDF.
  s.state.missing = "check/paper-main.chktex.txt";
  await s.cli("check");
  expect(await s.notice()).toBe(`Some checks could not run on: main, notes. ${why(s.state.missing)}`);
  // Without the .aux no float check ran, even when the project names no expected float. The log and the recorder file
  // are left out of the output when they are over their size caps.
  for (const missing of ["aux/paper-notes.aux", "log/paper-notes.log", "deps/paper-notes.fls"]) {
    s.state.missing = missing;
    await s.cli("check");
    expect([missing, await s.notice()]).toEqual([missing, `Some checks could not run on: notes. ${why(missing)}`]);
  }
});

test("#61 AC3: a source over the read limit leaves every PDF partly checked, and the command names it", async () => {
  const s = await twoOutputs();
  writeFileSync(join(s.root, "atex.toml"), `${readFileSync(join(s.root, "atex.toml"), "utf8")}[venue]\nlayoutLock = true\n`);
  writeFileSync(join(s.root, "chapter.tex"), "\\vspace{-1cm}\n");
  expect(await s.cli("check")).toBe(1);
  expect(await s.notice()).toBeUndefined();
  expect(s.state.err).not.toContain("source checks skipped");
  writeFileSync(join(s.root, "chapter.tex"), `\\vspace{-1cm}\n${"%".repeat(8 << 20)}`);
  expect(await s.cli("check")).toBe(0);
  expect(await s.notice()).toBe(`Some checks could not run on: main, notes. ${why("chapter.tex")}`);
  expect(s.state.err).toContain("the source checks skipped chapter.tex");
  // A locked file that the build sent is compared whatever its size; one that it did not send is skipped over the limit.
  writeFileSync(join(s.root, "chapter.tex"), "Text.\n");
  const toml = readFileSync(join(s.root, "atex.toml"), "utf8");
  writeFileSync(join(s.root, "atex.toml"), `${toml}lockedFiles = ["style.sty"]\n[venue.lockedSha256]\n"style.sty" = "${"0".repeat(64)}"\n`);
  writeFileSync(join(s.root, "style.sty"), "changed\n");
  await s.cli("check");
  expect(await s.notice()).toBeUndefined();
  writeFileSync(join(s.root, "style.sty"), "%".repeat((8 << 20) + 1));
  await s.cli("check");
  expect(await s.notice()).toBeUndefined();
  writeFileSync(join(s.root, ".atexignore"), "style.sty\n");
  await s.cli("check");
  expect(await s.notice()).toBe(`Some checks could not run on: main, notes. ${why("style.sty")}`);
  expect(s.state.err).toContain("the source checks skipped style.sty");
});

test("#61 AC4: after a check whose compile failed, the notice names the skipped sources and the report stays the failed build's", async () => {
  const s = setup();
  await s.cli("console", "add");
  await s.cli("check");
  const p = await provider(s.env);
  const build = async () => (await p.snapshot({ after: 0, panel: "build" }) as { byProject: Record<string, { checkCurrent: boolean | null; checkNotice?: string }> }).byProject[s.id]!;
  s.state.fail = true;
  expect((await s.cli("check")).code).toBe(1);
  expect(await build()).toMatchObject({ checkCurrent: true });
  expect((await build()).checkNotice).toBeUndefined();
  // A log or recorder file the container left out for its size is named too; one it never wrote is not.
  s.state.omit = ["log/paper.log", "deps/paper.fls"];
  const left = await s.cli("check");
  expect([left.code, left.json.status, left.json.incomplete]).toEqual([1, "build-failed", s.state.omit]);
  expect(await build()).toMatchObject({ checkCurrent: true, checkNotice: `Some checks could not run. ${why(...s.state.omit)}` });
  s.state.omit = undefined;
  const source = join(s.root, "paper.tex");
  writeFileSync(source, `${readFileSync(source, "utf8")}${"%".repeat(8 << 20)}`);
  expect((await s.cli("check")).code).toBe(1);
  expect(await build()).toMatchObject({ checkCurrent: true, checkNotice: `Some checks could not run. ${why("paper.tex")}` });
  expect((await s.cli("build")).code).toBe(1);
  expect(await build()).toMatchObject({ checkCurrent: false, checkNotice: `The findings are from an earlier build; run Rebuild and check. Some checks could not run. ${why("paper.tex")}` });
});

test("#61: a report with more findings than the Build panel shows still shows them, its notice and the total", async () => {
  const s = setup();
  await s.cli("console", "add");
  const source = join(s.root, "paper.tex");
  writeFileSync(source, `${readFileSync(source, "utf8")}${"%".repeat(8 << 20)}`);
  const many = 50_000;
  s.state.log = `(./paper.tex\nLaTeX Warning: Reference \`${"x".repeat(5000)}' on page 1 undefined on input line 3.\n${Array.from({ length: many }, (_, i) => `Overfull \\hbox (${i + 10}.0pt too wide) in paragraph at lines ${i + 1}--${i + 1}\n\n`).join("")})`;
  const { json } = await s.cli("check");
  expect(json.findings.length).toBeGreaterThan(many);
  expect(JSON.stringify(json).length).toBeGreaterThan(8 << 20);
  const p = await provider(s.env);
  const build = (await p.snapshot({ after: 0, panel: "build" }) as { byProject: Record<string, { checkCurrent: boolean | null; checkNotice?: string; findings: { message: string }[] }> }).byProject[s.id]!;
  expect(build.checkCurrent).toBe(true);
  expect(build.findings.length).toBe(500);
  expect(Math.max(...build.findings.map(f => f.message.length))).toBe(2003);
  expect(build.checkNotice).toBe(`Some checks could not run on: default. ${why("paper.tex")} Only the first 500 of ${json.findings.length} findings are shown; atex check lists them all.`);
});

test("#73: a long message is never cut inside a character", async () => {
  const s = setup();
  // One extra letter moves the cut by one code unit, so one of the two messages is cut in the middle of a pair.
  s.state.log = `(./paper.tex\n${["", "x"].map(p => `LaTeX Warning: Reference \`${p}${"😀".repeat(3000)}' on page 1 undefined on input line 3.\n`).join("\n")})`;
  await s.cli("check");
  const { findings } = JSON.parse(readFileSync(join(s.env.XDG_STATE_HOME, "atex", "projects", s.id, "last", "check.json"), "utf8"));
  const long = findings.map((f: { message: string }) => f.message).filter((m: string) => m.includes("😀"));
  expect(long.map((m: string) => m.length).sort()).toEqual([2002, 2003]);
  for (const message of long) expect(message.isWellFormed()).toBe(true);
});

test.skipIf(process.getuid?.() === 0)("#61 AC1: a check is not current for PDFs that a failed replacement left in place", async () => {
  const s = await twoOutputs();
  expect(await s.cli("check")).toBe(0);
  s.state.notes = "notes 2";
  expect(await s.cli("build")).toBe(0);
  s.state.notes = "notes 1";
  chmodSync(s.root, 0o500);
  try { expect(await s.cli("build")).toBe(3); } finally { chmodSync(s.root, 0o700); }
  expect(readFileSync(join(s.root, "paper-notes.pdf"), "utf8")).toContain("notes 2");
  expect(await s.current()).toBe(false);
});

test("#73: an unknown tree digest hides neither another PDF nor two known trees that differ", async () => {
  const other = "0".repeat(64);
  const cases: [string, Record<string, (data: any) => void>, boolean | null][] = [
    ["receipt without a tree, other PDF", { "receipt.json": d => { d.sourceTreeSha256 = ""; d.outputs[1].sha256 = other; } }, false],
    ["result without a tree, other PDF", { "result.json": d => { d.sourceTreeSha256 = ""; }, "receipt.json": d => { d.outputs[1].sha256 = other; } }, false],
    ["old report, receipt of another tree", { "check.json": d => { delete d.checked; }, "receipt.json": d => { d.sourceTreeSha256 = other; } }, false],
    ["old report, other PDF", { "check.json": d => { delete d.checked; }, "receipt.json": d => { d.outputs[1].sha256 = other; } }, false],
    ["result without a tree, receipt of another tree", { "result.json": d => { d.sourceTreeSha256 = ""; }, "receipt.json": d => { d.sourceTreeSha256 = other; } }, false],
    ["receipt without a tree, other PDF and one more", { "receipt.json": d => { d.sourceTreeSha256 = ""; d.outputs[0].sha256 = other; d.outputs.push({ name: "paper-handout.pdf", sha256: other }); } }, false],
    ["receipt with one more PDF", { "receipt.json": d => { d.outputs.push({ name: "paper-handout.pdf", sha256: other }); } }, null],
    ["old report of a PDF that is gone", { "check.json": d => { delete d.checked; d.pdfSha256 = other; } }, false],
    ["old report of a PDF that is gone, without a tree", { "check.json": d => { delete d.checked; d.sourceTreeSha256 = ""; d.pdfSha256 = other; } }, false],
    ["a damaged PDF in the last build, of another tree", { "result.json": d => { d.sourceTreeSha256 = other; for (const pdf of d.outputs) pdf.sha256 = ""; } }, false],
    ["one damaged entry, another PDF under the other", { "check.json": d => { delete d.checked[0].complete; d.checked[1].sha256 = other; } }, false],
    ["old report, no difference", { "check.json": d => { delete d.checked; } }, null],
  ];
  const s = await twoOutputs();
  await s.cli("check");
  for (const [name, edits, expected] of cases) {
    const kept = Object.keys(edits).map(file => [file, readFileSync(s.last(file))] as const);
    for (const [file, change] of Object.entries(edits)) s.edit(file, change);
    expect([name, await s.current()]).toEqual([name, expected]);
    for (const [file, data] of kept) writeFileSync(s.last(file), data);
  }
  expect(await s.current()).toBe(true);
  // Without the last build's result, the check and the receipt can still show a difference, but never a match.
  rmSync(s.last("result.json"));
  expect(await s.current()).toBe(null);
  const kept = readFileSync(s.last("receipt.json"));
  s.edit("receipt.json", data => { data.sourceTreeSha256 = other; });
  expect(await s.current()).toBe(false);
  s.edit("check.json", data => { data.status = "build-failed"; });
  expect(await s.current()).toBe(null);
  s.edit("check.json", data => { data.status = "ok"; });
  // #80: another PDF shows it only when the check and the receipt name one each.
  writeFileSync(s.last("receipt.json"), kept);
  const report = readFileSync(s.last("check.json"));
  for (const old of [false, true]) {
    writeFileSync(s.last("check.json"), report);
    writeFileSync(s.last("receipt.json"), kept);
    if (old) s.edit("check.json", data => { delete data.checked; });
    s.edit("receipt.json", data => { data.outputs[0].sha256 = other; });
    expect([old, "two and two", await s.current()]).toEqual([old, "two and two", null]);
    s.edit("receipt.json", data => { data.outputs.pop(); });
    expect([old, "two and one", await s.current()]).toEqual([old, "two and one", null]);
    s.edit("check.json", data => { data.checked?.pop(); delete data.pages.notes; });
    expect([old, "one and one", await s.current()]).toEqual([old, "one and one", false]);
    // A result.json that says nothing is no result, and a page count that was not made can be another PDF's.
    for (const damaged of ["{}", '{"status":"ok"}', '{"status":"ok","outputs":[null]}', `{"status":"ok","outputs":[{"sha256":"${"1".repeat(64)}"}]}`, '{"status":"","buildId":"x"}', "[]", "{"]) {
      writeFileSync(s.last("result.json"), damaged);
      expect([old, damaged, await s.current()]).toEqual([old, damaged, false]);
    }
    rmSync(s.last("result.json"));
    s.edit("check.json", data => { data.incomplete = ["check/paper-notes.pdfinfo.txt"]; });
    expect([old, "a page count missing", await s.current()]).toEqual([old, "a page count missing", old ? null : false]);
    // The only PDF, whose count is the missing one.
    for (const pages of [{}, { main: null }]) {
      s.edit("check.json", data => { data.pages = pages; });
      expect([old, pages, await s.current()]).toEqual([old, pages, false]);
    }
    s.edit("check.json", data => { data.incomplete = []; data.status = "build-failed"; });
    expect([old, "failed check", await s.current()]).toEqual([old, "failed check", null]);
    s.edit("check.json", data => { data.status = "ok"; });
    s.edit("receipt.json", data => { data.outputs[0].sha256 = ""; });
    expect([old, "malformed", await s.current()]).toEqual([old, "malformed", null]);
    writeFileSync(s.last("receipt.json"), kept);
    s.edit("receipt.json", data => { data.outputs.pop(); });
    expect([old, "the same PDF", await s.current()]).toEqual([old, "the same PDF", null]);
  }
});

test("#61 AC2: a report of two PDFs from before the checked list stays unknown when only one is built now", async () => {
  const s = await twoOutputs();
  await s.cli("check");
  s.edit("check.json", data => { delete data.checked; });
  s.edit("result.json", data => { data.outputs.pop(); });
  s.edit("receipt.json", data => { data.outputs.pop(); });
  expect(await s.current()).toBe(null);
  // The same when the report has no page count for the second PDF.
  s.edit("check.json", data => { delete data.pages.notes; data.incomplete = ["check/paper-notes.pdfinfo.txt"]; });
  expect(await s.current()).toBe(null);
  // A damaged report is unknown too, and does not take the panel down.
  s.edit("check.json", data => { data.incomplete = [null]; });
  expect(await s.current()).toBe(null);
  s.edit("check.json", data => { data.incomplete = []; });
  expect(await s.current()).toBe(true);
  // A receipt that still names two PDFs is from the build before, even when its first PDF is the same.
  const one = readFileSync(s.last("receipt.json"));
  s.edit("receipt.json", data => { data.outputs.push({ ...data.outputs[0], name: "paper-notes.pdf", sha256: "0".repeat(64) }); });
  expect(await s.current()).toBe(false);
  writeFileSync(s.last("receipt.json"), one);
  s.edit("result.json", data => { delete data.outputs[0].path; });
  expect(await s.current()).toBe(null);
});

test("#61 AC2: a single-output report from before the checked list keeps its meaning", async () => {
  const s = setup();
  await s.cli("console", "add");
  await s.cli("check");
  const path = join(s.env.XDG_STATE_HOME, "atex", "projects", s.id, "last", "check.json");
  const { checked, ...legacy } = JSON.parse(readFileSync(path, "utf8"));
  expect(checked).toEqual([{ variant: "default", sha256: legacy.pdfSha256, complete: true }]);
  const p = await provider(s.env);
  const build = async (report: object) => {
    writeFileSync(path, JSON.stringify(report));
    return (await p.snapshot({ after: 0, panel: "build" }) as { byProject: Record<string, { checkCurrent: boolean | null; checkNotice?: string }> }).byProject[s.id]!;
  };
  const current = async (report: object) => (await build(report)).checkCurrent;
  expect(await current(legacy)).toBe(true);
  expect(await current({ ...legacy, pdfSha256: "0".repeat(64) })).toBe(false);
  // Without a well-formed tree digest nothing shows a difference, and nothing shows a match; another PDF is still a difference.
  for (const sourceTreeSha256 of [undefined, "", "not a digest"]) {
    expect(await current({ ...legacy, sourceTreeSha256 })).toBe(null);
    expect(await current({ ...legacy, sourceTreeSha256, pdfSha256: "0".repeat(64) })).toBe(false);
  }
  expect(await current({ ...legacy, sourceTreeSha256: "0".repeat(64) })).toBe(false);
  expect(await current({ ...legacy, pdfSha256: undefined })).toBe(null);
  expect(await build({ ...legacy, incomplete: ["nav/paper.nav"] })).toMatchObject({ checkCurrent: true, checkNotice: `Some checks could not run. ${why("nav/paper.nav")}` });
  // A receipt with another digest is from an earlier build: the last one's PDF was not put in place.
  const receipt = join(path, "..", "receipt.json"), kept = readFileSync(receipt, "utf8"), other = JSON.parse(kept);
  other.outputs[0].sha256 = "0".repeat(64);
  writeFileSync(receipt, JSON.stringify(other));
  expect(await current(legacy)).toBe(false);
  writeFileSync(receipt, JSON.stringify({ ...JSON.parse(kept), sourceTreeSha256: "" }));
  expect(await current(legacy)).toBe(null);
  rmSync(receipt);
  expect(await current(legacy)).toBe(null);
  writeFileSync(receipt, kept);
  // The same when that receipt is damaged and the last build's own digest is the only one left to differ.
  delete other.sourceTreeSha256;
  const result = join(path, "..", "result.json"), last = readFileSync(result, "utf8"), moved = JSON.parse(last);
  moved.outputs[0].sha256 = "0".repeat(64);
  other.outputs[0].sha256 = legacy.pdfSha256;
  writeFileSync(receipt, JSON.stringify(other));
  writeFileSync(result, JSON.stringify(moved));
  expect(await current(legacy)).toBe(false);
  writeFileSync(receipt, kept);
  rmSync(result);
  expect(await current({ ...legacy, checked })).toBe(null);
  writeFileSync(result, last);
  // With the checked list, both records of a single PDF still need to name a file, though the names may differ (--out).
  for (const [file, key] of [["result.json", "path"], ["receipt.json", "name"]] as const) {
    const stored = join(path, "..", file), saved = readFileSync(stored, "utf8"), data = JSON.parse(saved);
    data.outputs[0][key] = "other.pdf";
    writeFileSync(stored, JSON.stringify(data));
    expect([file, await current({ ...legacy, checked })]).toEqual([file, true]);
    delete data.outputs[0][key];
    writeFileSync(stored, JSON.stringify(data));
    expect([file, await current({ ...legacy, checked })]).toEqual([file, null]);
    expect([file, await current(legacy)]).toEqual([file, null]);
    data.outputs[0][key] = "";
    writeFileSync(stored, JSON.stringify(data));
    expect([file, await current(legacy)]).toEqual([file, null]);
    writeFileSync(stored, saved);
  }
});
