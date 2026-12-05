// P8 (issue #9) T1: the MCP tool table. No container runtime and no network: a stand-in runner answers every job.
import { expect, test } from "bun:test";
import { runConformance } from "@staix/mcp-stdio";
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import { main, type Io } from "../src/cli.ts";
import type { Runner } from "../src/executor/docker.ts";
import { mcpOptions, renderImages, serveMcp } from "../src/mcp.ts";
import { callTool, TOOLS, type ToolResult } from "../src/mcp-tools.ts";
import { readTar, sha256, tar, type Job } from "../src/protocol.ts";
import { DOC, env, project } from "./helpers.ts";

const enc = new TextEncoder();
/** A valid 1x1 PNG (IHDR, IDAT and IEND with correct CRCs). */
const PNG_1X1 = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");
const png = (_page: number) => PNG_1X1;

/** A container stand-in: a two-page PDF and its log, plus the two page images when the job asks for a render. */
const runner: Runner = async (_argv, input) => {
  const parts: Uint8Array[] = [];
  await input(async chunk => { parts.push(chunk); });
  const job = JSON.parse(new TextDecoder().decode(readTar(Buffer.concat(parts), () => Infinity).get(".atex/job.json")!)) as Job;
  const base = (job.main ?? "paper.tex").replace(/\.tex$/, ""); // a compare job names no main file
  const pdf = enc.encode("%PDF-1.5 mcp");
  const result = { v: 1, status: "ok", steps: [{ name: "latexmk", exitCode: 0, seconds: 1, upToDate: false }], outputs: [{ variant: "default", path: `out/${base}.pdf`, sha256: await sha256(pdf), pages: 2 }], omitted: [] };
  return { code: 0, stdout: tar([["result.json", enc.encode(JSON.stringify(result))], [`out/${base}.pdf`, pdf], [`log/${base}.log`, enc.encode("(./paper.tex\n! Undefined control sequence.\nl.3 \\oops\n)")],
    ...(job.render ? [[`render/${base}-1.png`, png(1)], [`render/${base}-2.png`, png(2)]] as [string, Uint8Array][] : [])]) };
};

function session(files: Record<string, string> = { "paper.tex": DOC, "atex.toml": 'main = "paper.tex"\ndate = "2026-01-01"\n' }) {
  const root = project(files);
  const io: Io = { out: () => {}, err: () => {}, exec: async () => ({ code: 127, stdout: "", stderr: "" }), run: runner, cli: "docker", env: env(root) };
  return { root, io };
}

const tool = (name: string) => TOOLS.find(t => t.name === name)!;

async function viaCli(argv: string[], io: Io, cwd: string) {
  let out = "";
  let err = "";
  const exit = await main([...argv, "--json"], { ...io, out: t => { out += t; }, err: t => { err += t; }, cwd });
  return { exit, result: out ? JSON.parse(out) : null, message: err.trim() };
}

// Each row: an MCP input and the CLI call it stands for. `reset` puts the folder back so both runs see the same state.
const TABLE: { name: string; args: Record<string, unknown>; argv: string[]; sub?: string; reset?: (root: string) => void }[] = [
  { name: "atex_build", args: {}, argv: ["build"] },
  { name: "atex_build", args: { main: "paper.tex", out: "build", fresh: true }, argv: ["build", "paper.tex", "--out", "build", "--fresh"] },
  { name: "atex_build", args: { executor: "nowhere" }, argv: ["build", "--executor", "nowhere"] },
  { name: "atex_check", args: { main: "paper.tex" }, argv: ["check", "paper.tex"] },
  { name: "atex_render", args: { pages: "1-2", dpi: 90 }, argv: ["render", "--pages", "1-2", "--dpi", "90"] },
  { name: "atex_render", args: { frames: [1, 2], sheet: true, out: "png" }, argv: ["render", "--frames", "1,2", "--sheet", "--out", "png"] },
  { name: "atex_log", args: {}, argv: ["log"] },
  { name: "atex_compare", args: { a: "a.pdf", b: "b.pdf", threshold: 0.9 }, argv: ["compare", "a.pdf", "b.pdf", "--threshold", "0.9"] },
  { name: "atex_pack", args: { out: "p.tar.gz", executor: "nowhere" }, argv: ["pack", "--out", "p.tar.gz", "--executor", "nowhere"] },
  { name: "atex_pack", args: { out: "p.tar.gz", target: "arxiv", main: "paper.tex", executor: "nowhere" }, argv: ["pack", "--out", "p.tar.gz", "--target", "arxiv", "--main", "paper.tex", "--executor", "nowhere"] },
  { name: "atex_new", args: { kind: "paper", target: "draft", title: "A title", author: "An author" }, argv: ["new", "paper", "draft", "--title", "A title", "--author", "An author"], reset: root => rmSync(join(root, "draft"), { recursive: true, force: true }) },
  { name: "atex_new", args: { kind: "slides", target: "deck", template: "article" }, argv: ["new", "slides", "deck", "--template", "article"], reset: root => rmSync(join(root, "deck"), { recursive: true, force: true }) },
  { name: "atex_adopt", args: {}, argv: ["adopt"] },
  { name: "atex_adopt", args: { confirm: "0123456789abcdef" }, argv: ["adopt", "--confirm", "0123456789abcdef"] },
  { name: "atex_clean", args: {}, argv: ["clean"] },
  { name: "atex_clean", args: { dir: "sub" }, argv: ["clean"], sub: "sub" },
  { name: "atex_notes", args: { action: "list" }, argv: ["notes", "list"] },
  { name: "atex_notes", args: { action: "show", id: "0123abcd" }, argv: ["notes", "show", "0123abcd"] },
  { name: "atex_env_check", args: {}, argv: ["env", "check"] },
  { name: "atex_manifest", args: {}, argv: ["manifest"] },
];

test("AC1: every tool's result equals its CLI command's --json result, exit code and error text", async () => {
  const { root, io } = session({ "paper.tex": DOC, "atex.toml": 'main = "paper.tex"\ndate = "2026-01-01"\n', "paper.aux": "aux", "sub/notes.log": "log", "a.pdf": "%PDF-1.5 a", "b.pdf": "%PDF-1.5 b" });
  expect(new Set(TABLE.map(row => row.name))).toEqual(new Set(TOOLS.map(t => t.name)));
  const exits = new Set<number>();
  for (const row of TABLE) {
    row.reset?.(root);
    const cli = await viaCli(row.argv, io, join(root, row.sub ?? "."));
    row.reset?.(root);
    const mcp = await callTool(tool(row.name), row.args, main, io, root);
    expect({ row: `${row.name} ${JSON.stringify(row.args)}`, ...mcp }).toEqual({ row: `${row.name} ${JSON.stringify(row.args)}`, ...cli, truncated: [] });
    exits.add(mcp.exit);
  }
  // The table is not a row of identical failures: it holds successes, a document problem and usage errors.
  expect([...exits].sort()).toContain(0);
  expect(exits.size).toBeGreaterThan(1);
  const built = await callTool(tool("atex_build"), {}, main, io, root);
  expect(built).toMatchObject({ exit: 0, message: "", result: { status: "ok", outputs: [join(root, "paper.pdf")] } });
  const pages = await callTool(tool("atex_render"), { pages: "1-2" }, main, io, root) as ToolResult & { result: { pages: { path: string }[] } };
  expect(pages.exit).toBe(0);
  expect(pages.result.pages.map(p => existsSync(p.path))).toEqual([true, true]);
});

test("AC3: atex_clean deletes only with the current fingerprint", async () => {
  const { root, io } = session({ "paper.tex": DOC, "paper.aux": "aux", "paper.log": "log" });
  const files = () => readdirSync(root).sort();
  const before = files();
  const preview = await callTool(tool("atex_clean"), {}, main, io, root) as ToolResult & { result: { fingerprint: string; status: string } };
  expect(preview.result.status).toBe("preview");
  expect(files()).toEqual(before);
  const stale = await callTool(tool("atex_clean"), { confirm: "0123456789abcdef" }, main, io, root);
  expect(stale).toMatchObject({ exit: 2, result: null });
  expect(stale.message).toContain("does not match");
  expect(files()).toEqual(before);
  writeFileSync(join(root, "paper.toc"), "toc");
  expect((await callTool(tool("atex_clean"), { confirm: preview.result.fingerprint }, main, io, root)).exit).toBe(2);
  expect(files()).toEqual([...before, "paper.toc"].sort());
  const current = await callTool(tool("atex_clean"), {}, main, io, root) as ToolResult & { result: { fingerprint: string } };
  expect(await callTool(tool("atex_clean"), { confirm: current.result.fingerprint }, main, io, root)).toMatchObject({ exit: 0, result: { status: "deleted" } });
  expect(files()).toEqual(["paper.tex"]);
});

test("AC3: atex_adopt applies only with the fingerprint of the proposal as it is now", async () => {
  const { root, io } = session({ "paper.tex": DOC });
  const toml = join(root, "atex.toml");
  const preview = await callTool(tool("atex_adopt"), {}, main, io, root) as ToolResult & { result: { fingerprint: string; status: string } };
  expect(preview.result).toMatchObject({ status: "preview", fingerprint: expect.stringMatching(/^[0-9a-f]{16}$/) });
  const bare = await callTool(tool("atex_adopt"), { apply: true }, main, io, root);
  expect(bare).toMatchObject({ exit: 2, result: null });
  expect(bare.message).toContain("apply needs confirm");
  expect((await callTool(tool("atex_adopt"), { apply: true, confirm: "0123456789abcdef" }, main, io, root)).exit).toBe(2);
  // The proposal changes with the sources, so the fingerprint of the earlier preview no longer applies.
  writeFileSync(join(root, "paper.tex"), DOC.replace("\\begin{document}", "\\usepackage{fontspec}\n\\begin{document}"));
  const changed = await callTool(tool("atex_adopt"), { apply: true, confirm: preview.result.fingerprint }, main, io, root);
  expect(changed.exit).toBe(2);
  expect(changed.message).toContain("does not match the proposal");
  expect(existsSync(toml)).toBe(false);
  const again = await callTool(tool("atex_adopt"), {}, main, io, root) as ToolResult & { result: { fingerprint: string; proposal: { toml: string } } };
  expect(again.result.fingerprint).not.toBe(preview.result.fingerprint);
  expect(await callTool(tool("atex_adopt"), { apply: true, confirm: again.result.fingerprint }, main, io, root)).toMatchObject({ exit: 0, result: { status: "applied" } });
  expect(readFileSync(toml, "utf8")).toBe(again.result.proposal.toml);
});

test("results are bounded: long lists and strings are cut and the cut is reported", async () => {
  const report = { diagnostics: Array.from({ length: 450 }, (_, i) => ({ line: i })), raw: `HEAD${"x".repeat(100_000)}TAIL`, nested: { list: ["a".repeat(40_000)] } };
  const fake = async (_argv: string[], io: Io) => { io.out(`${JSON.stringify(report)}\n`); io.err(`atex log: ${"e".repeat(10_000)}\n`); return 1; };
  const { root, io } = session();
  const got = await callTool(tool("atex_log"), {}, fake, io, root) as ToolResult & { result: { diagnostics: unknown[]; raw: string } };
  expect(got.result.diagnostics).toHaveLength(200);
  expect(got.result.raw.startsWith("HEAD")).toBe(true);
  expect(got.result.raw.endsWith("TAIL")).toBe(true);
  expect(got.result.raw).toContain("[... 67240 characters omitted ...]");
  expect(got.truncated).toEqual([{ path: "message", kept: 4096, total: 10_011 }, { path: "/diagnostics", kept: 200, total: 450 }, { path: "/raw", kept: 32768, total: 100_008 }, { path: "/nested/list/0", kept: 32768, total: 40_000 }]);
  expect(got.message).toHaveLength(4096);
  // Output that is not JSON is passed on as text instead of being dropped.
  expect((await callTool(tool("atex_log"), {}, async (_argv, o) => { o.out("not json\n"); return 0; }, io, root)).result).toBe("not json\n");
});

test("results have byte budgets: output or a result over its budget comes back as null with one row for the whole result", async () => {
  const { root, io } = session();
  // 200 strings of 32 KiB pass the per-field cuts and still make a result over the budget.
  const wide = async (_argv: string[], o: Io) => { o.out(JSON.stringify({ rows: Array.from({ length: 200 }, () => "r".repeat(32 * 1024)) })); o.err("e".repeat(5000)); return 0; };
  const big = await callTool(tool("atex_log"), {}, wide, io, root);
  expect(big).toMatchObject({ exit: 0, result: null, truncated: [{ path: "message", kept: 4096, total: 5000 }, { path: "", kept: 0 }] });
  expect(big.truncated[1]!.total).toBeGreaterThan(768 * 1024);
  expect(Buffer.byteLength(JSON.stringify(big))).toBeLessThan(8 * 1024);
  // Output past the capture budget is counted, not kept or parsed.
  const flood = async (_argv: string[], o: Io) => { for (let i = 0; i < 9; i++) o.out("x".repeat(1024 * 1024)); return 0; };
  expect(await callTool(tool("atex_log"), {}, flood, io, root)).toEqual({ exit: 0, result: null, message: "", truncated: [{ path: "", kept: 0, total: 9 * 1024 * 1024 }] });
  // The budgets count UTF-8 bytes: 3 Mi three-byte characters are 9 MiB, and a cut never splits a character.
  const hangul = async (_argv: string[], o: Io) => { o.out(JSON.stringify("가".repeat(3 * 1024 * 1024))); o.err("나".repeat(2000)); return 1; };
  expect(await callTool(tool("atex_log"), {}, hangul, io, root)).toEqual({ exit: 1, result: null, message: "나".repeat(1365), truncated: [{ path: "message", kept: 4095, total: 6000 }, { path: "", kept: 0, total: 9 * 1024 * 1024 + 2 }] });
});

test("atex_new cannot replace files: it has no force, and a non-empty target is refused (issue #9)", async () => {
  expect(Object.keys((tool("atex_new").inputSchema as { properties: object }).properties)).not.toContain("force");
  expect(tool("atex_new").argv({ kind: "paper", target: "x", force: true })).not.toContain("--force");
  const { root, io } = session({ "draft/keep.txt": "mine" });
  expect((await callTool(tool("atex_new"), { kind: "paper", target: "draft" }, main, io, root)).exit).toBe(2);
  expect(readdirSync(join(root, "draft"))).toEqual(["keep.txt"]);
});

const frames = (...messages: unknown[]) => messages.map(m => `${JSON.stringify(m)}\n`).join("");
const INIT = [{ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "0" } } }, { jsonrpc: "2.0", method: "notifications/initialized" }];

async function serveOnce(io: Io, ...messages: unknown[]) {
  let text = "";
  const output = new Writable({ write(chunk, _encoding, done) { text += chunk.toString(); done(); } });
  await serveMcp(main, io, { input: Readable.from([Buffer.from(frames(...INIT, ...messages))]), output });
  return text.trim().split("\n").map(line => JSON.parse(line));
}

test("atex mcp lists the tools and answers a call over stdio; unknown fields and flag-like values are refused", async () => {
  const { root, io } = session({ "paper.tex": DOC, "paper.aux": "aux" });
  const call = (id: number, name: string, args: unknown) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });
  const replies = await serveOnce({ ...io, cwd: root }, { jsonrpc: "2.0", id: 2, method: "tools/list" }, call(3, "atex_clean", {}), call(4, "atex_clean", { force: true }), call(5, "atex_build", { main: "--fresh" }), call(6, "atex_manifest", {}));
  expect(replies[0].result.serverInfo.name).toBe("atex");
  expect(replies[1].result.tools.map((t: { name: string }) => t.name)).toEqual(["atex_build", "atex_check", "atex_render", "atex_log", "atex_compare", "atex_pack", "atex_new", "atex_adopt", "atex_clean", "atex_notes", "atex_env_check", "atex_manifest"]);
  expect(replies[1].result.tools.every((t: Record<string, unknown>) => !("argv" in t))).toBe(true);
  const clean = JSON.parse(replies[2].result.content[0].text);
  expect(clean).toMatchObject({ exit: 0, message: "", truncated: [], result: { status: "preview", entries: [{ path: "paper.aux" }] } });
  expect(replies[3].result.isError).toBe(true);
  expect(replies[3].result.content[0].text).toContain("force");
  expect(replies[4].result.isError).toBe(true);
  expect(JSON.parse(replies[5].result.content[0].text).result.mcp.tools).toHaveLength(12);
  expect(existsSync(join(root, "paper.aux"))).toBe(true);
});

test("the tool table passes the shared MCP stdio protocol cases", async () => {
  const { io } = session();
  const results = await runConformance(mcpOptions(async () => 0, io));
  expect(results.filter(r => !r.passed).map(r => r.id)).toEqual([]);
  expect(results.length).toBeGreaterThan(10);
});

test("atex mcp takes no arguments", async () => {
  const { io } = session();
  let err = "";
  expect(await main(["mcp", "--listen"], { ...io, err: t => { err += t; } })).toBe(2);
  expect(err).toContain("unknown argument: --listen");
});

test("AC2: atex_render returns the PNGs as image content after the JSON text, and drops what the result budget cannot hold", async () => {
  const { root, io } = session();
  const call = { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "atex_render", arguments: { pages: "1-2" } } };
  const [, reply] = await serveOnce({ ...io, cwd: root }, call);
  const [text, ...images] = reply.result.content;
  expect(JSON.parse(text.text)).toMatchObject({ exit: 0, truncated: [] });
  expect(images).toEqual([1, 2].map(n => ({ type: "image", mimeType: "image/png", data: png(n).toString("base64") })));

  // The bytes come from the render itself, not from rereading its output paths.
  const rendered = new Map<string, Uint8Array>();
  const value = await callTool(tool("atex_render"), { pages: "1-2" }, main, { ...io, images: (path, data) => rendered.set(path, data) }, root) as ToolResult & { result: { pages: { path: string }[] } };
  expect([...rendered.keys()]).toEqual(value.result.pages.map(p => p.path));
  expect(renderImages(value, rendered).images).toHaveLength(2);
  const each = Math.ceil(PNG_1X1.length / 3) * 4;
  const one = renderImages(value, rendered, Buffer.byteLength(JSON.stringify(value)) + 1024 + each);
  expect(one.images).toHaveLength(1);
  expect(one.value.truncated).toEqual([{ path: "images", kept: 1, total: 2 }]);
  expect(renderImages({ ...value, exit: 1 }, rendered).images).toEqual([]);
  const [first, second] = value.result.pages.map(p => p.path) as [string, string];
  const broken = new Map([[first, Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 1)], [second, rendered.get(second)!]]);
  expect(renderImages(value, broken)).toMatchObject({ images: [{ mimeType: "image/png" }], value: { truncated: [{ path: "images.unavailable", kept: 0, total: 1 }] } });
  expect(renderImages(value, new Map()).value.truncated).toEqual([{ path: "images.unavailable", kept: 0, total: 2 }]);
});
