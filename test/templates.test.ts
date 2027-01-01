import { expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { brotliCompressSync, deflateSync, gzipSync, zstdCompressSync } from "node:zlib";
import { main, type Io } from "../src/cli.ts";
import { addTemplate, findTemplate, loadTemplate } from "../src/templates.ts";
import { project } from "./helpers.ts";

const manifest = [
  'id = "local-kit"', 'kind = "paper"', 'engine = "xelatex"', 'description = "Local fixture"',
  'files = ["main.tex", "sections/body.tex", "figures/"]', '[checks]', 'maxPages = 3',
].join("\n");
const starter = "\\documentclass{article}\n\\title{{{title}}}\n\\author{{{author}}}\n\\date{{{date}}}\n";
const files = { "template.toml": manifest, "main.tex": starter, "sections/body.tex": "Body\n" };

function cli(cwd: string) {
  const env = { XDG_CONFIG_HOME: join(cwd, "config") };
  const out: string[] = [];
  const err: string[] = [];
  const io: Io = {
    cwd, env, out: t => out.push(t), err: t => err.push(t),
    exec: async () => { throw new Error("templates do not run an executor"); },
  };
  return { io, out, err };
}

test("manifest loader checks id, kind, engine, files and checks", () => {
  const root = project(files);
  expect(loadTemplate(root).template).toMatchObject({ id: "local-kit", kind: "paper", engine: "xelatex", checks: { maxPages: 3 } });
  for (const text of [
    manifest.replace('id = "local-kit"\n', ""),
    manifest.replace('"paper"', '"book"'),
    manifest.replace('"xelatex"', '"unknown"'),
    manifest.replace('"sections/body.tex"', '"../outside.tex"'),
    manifest.replace('"sections/body.tex"', '"atex.toml"'),
    manifest.replace("maxPages = 3", "maxPages = 0"),
    manifest.replace('"figures/"', '"main.tex/deeper.tex"'),
  ]) {
    writeFileSync(join(root, "template.toml"), text);
    expect(() => loadTemplate(root)).toThrow();
  }
});

test("AC2: new writes only the target; force preserves unrelated files and refuses symlinks", async () => {
  const root = project({ "outside.tex": "unchanged" });
  const { io } = cli(root);
  expect(await main(["new", "paper", "missing/child"], io)).toBe(2);
  expect(readdirSync(root)).toEqual(["outside.tex"]);
  expect(await main(["new", "paper", "target", "--title", "A&B #1", "--author", "Example"], io)).toBe(0);
  expect(readdirSync(root).sort()).toEqual(["outside.tex", "target"]);
  const target = join(root, "target");
  expect(readFileSync(join(target, "paper.tex"), "utf8")).toContain("\\title{A\\&B \\#1}");
  expect(lstatSync(join(target, "figures")).isDirectory()).toBe(true);
  writeFileSync(join(target, "notes"), "keep");
  expect(await main(["new", "paper", "target"], io)).toBe(2);
  expect(await main(["new", "paper", "target", "--force"], io)).toBe(0);
  expect(readFileSync(join(target, "notes"), "utf8")).toBe("keep");

  const linked = join(root, "leaf");
  mkdirSync(linked);
  symlinkSync(join(root, "outside.tex"), join(linked, "paper.tex"));
  expect(await main(["new", "paper", "leaf", "--force"], io)).toBe(2);
  expect(readdirSync(linked)).toEqual(["paper.tex"]);
  expect(readFileSync(join(root, "outside.tex"), "utf8")).toBe("unchanged");
});

test("AC2: new accepts a symlinked parent but refuses a symlink at the target", async () => {
  const parent = project({});
  const root = project({});
  const { io, err } = cli(root);
  symlinkSync(parent, join(root, "alias"));
  expect(await main(["new", "paper", "alias/starter"], io)).toBe(0);
  expect(existsSync(join(parent, "starter", "paper.tex"))).toBe(true);
  expect(await main(["new", "paper", "alias", "--force"], io)).toBe(2);
  expect(err.at(-1)).toContain("choose a target directory");
  expect(readdirSync(parent)).toEqual(["starter"]);
});

test("AC3: add, list, show, new and remove are scoped to the user template", async () => {
  const source = project(files);
  const other = project({ ...files, "template.toml": manifest.replace("local-kit", "other-kit") });
  const root = project({});
  const { io, out } = cli(root);
  expect(await main(["template", "add", source], io)).toBe(0);
  expect(await main(["template", "add", other], io)).toBe(0);
  expect(await main(["template", "list", "--json"], io)).toBe(0);
  const ids = JSON.parse(out.at(-1)!).templates.map((t: { id: string }) => t.id);
  expect(ids).toEqual(["acmart", "article", "beamer", "ieeetran", "korean-article", "korean-beamer", "lncs", "local-kit", "moloch", "other-kit"]);
  expect(await main(["template", "show", "local-kit", "--json"], io)).toBe(0);
  expect(JSON.parse(out.at(-1)!).template.id).toBe("local-kit");
  expect(await main(["new", "slides", "wrong", "--template", "local-kit"], io)).toBe(2);
  expect(await main(["new", "paper", "out", "--template", "local-kit"], io)).toBe(0);
  const toml = Bun.TOML.parse(readFileSync(join(root, "out/atex.toml"), "utf8"));
  expect(toml).toMatchObject({ main: "main.tex", engine: "xelatex", check: { maxPages: 3 } });
  expect(await main(["template", "remove", "article"], io)).toBe(2);
  expect(await main(["template", "remove", "local-kit"], io)).toBe(0);
  expect(() => findTemplate("local-kit", io.env!)).toThrow("unknown template");
  expect(findTemplate("other-kit", io.env!).template.id).toBe("other-kit");
  expect(readFileSync(join(source, "main.tex"), "utf8")).toBe(starter);
});

test("local kits refuse declared source links before writing a user template", async () => {
  const outside = project({ "main.tex": starter });
  const root = project({ "template.toml": manifest, "sections/body.tex": "Body" });
  symlinkSync(join(outside, "main.tex"), join(root, "main.tex"));
  const { io } = cli(project({}));
  expect(await main(["template", "add", root], io)).toBe(2);
  expect(existsSync(io.env!.XDG_CONFIG_HOME!)).toBe(false);
});

test("HTTPS kits fetch only validated manifest paths and bound the response", async () => {
  const url = "https://example.test/kit/template.toml";
  const { io } = cli(project({}));
  const requests: string[] = [];
  const fake = async (input: URL, init?: RequestInit) => {
    requests.push(input.pathname);
    expect(init?.redirect).toBe("error");
    return new Response(files[input.pathname.slice("/kit/".length) as keyof typeof files] ?? "", { status: 200 });
  };
  expect((await addTemplate(url, io.env!, fake)).id).toBe("local-kit");
  expect(requests).toEqual(["/kit/template.toml", "/kit/main.tex", "/kit/sections/body.tex"]);
  const rejected = async () => new Response(manifest.replace('sections/body.tex', '../outside.tex'));
  await expect(addTemplate(url, io.env!, rejected)).rejects.toThrow("unsafe");
  const tooBig = async () => new Response(new Uint8Array(65537));
  await expect(addTemplate(url, io.env!, tooBig)).rejects.toThrow("byte limit");
});

test("HTTPS kits accept a complete compressed response and refuse a cut-off or oversized one", async () => {
  const encoders = { gzip: gzipSync, deflate: deflateSync, br: brotliCompressSync, zstd: zstdCompressSync };
  let respond = (body: string): Response => new Response(body);
  // Served over a socket: fetch, not the Response object, is what decodes a body.
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch: (req) => respond(files[new URL(req.url).pathname.slice("/kit/".length) as keyof typeof files]),
  });
  const add = (env: NodeJS.ProcessEnv) => addTemplate("https://example.test/kit/template.toml", env, (url, init) => fetch(new URL(url.pathname, server.url), init));
  try {
    for (const [name, encode] of Object.entries(encoders)) {
      const headers = { "content-encoding": name };
      const { io } = cli(project({}));
      respond = body => body === starter ? new Response(encode(body).subarray(0, -4), { headers }) : new Response(body);
      await expect(add(io.env!)).rejects.toThrow(`incomplete or damaged (${name})`);
      expect(() => findTemplate("local-kit", io.env!)).toThrow("unknown template");
      respond = () => new Response(encode(Buffer.alloc(65537)), { headers });
      await expect(add(io.env!)).rejects.toThrow("byte limit");
      respond = body => new Response(encode(body), { headers });
      await add(io.env!);
      expect(readFileSync(join(io.env!.XDG_CONFIG_HOME!, "atex/templates/local-kit/main.tex"), "utf8")).toBe(starter);
    }
    respond = body => new Response(body, { headers: { "content-encoding": "compress" } });
    await expect(add(cli(project({})).io.env!)).rejects.toThrow("unsupported content encoding: compress");
  } finally { await server.stop(true); }
});
