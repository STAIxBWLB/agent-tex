// atex mcp (issue #9): the tool table over MCP stdio. The loop, negotiation and argument validation live in
// @staix/mcp-stdio, which only this file imports.
import { ResultTooLarge, serve, withImages, type ServeOptions } from "@staix/mcp-stdio";
import type { Readable, Writable } from "node:stream";
import type { Io } from "./cli.ts";
import { callTool, TOOLS, type Cli, type ToolResult } from "./mcp-tools.ts";
import { version } from "../package.json";

const RESULT_BYTES = 1024 * 1024;
/** Room kept beside the JSON text for the truncated row that names omitted images. */
const IMAGE_SLACK = 1024;
/** The eight-byte PNG signature. */
const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const base64Bytes = (n: number) => Math.ceil(n / 3) * 4;

/**
 * Issue #9 AC2: an atex_render result with its PNGs as image content, pages in order and then the contact sheet, as many
 * as fit in the result budget beside the JSON text. `rendered` holds the bytes the render wrote, by path, so nothing is
 * reread from disk. Truncated rows: "images" for those the budget left out (ask for fewer pages or a lower dpi), and
 * "images.unavailable" for those with no valid PNG bytes.
 */
export function renderImages(value: ToolResult, rendered: ReadonlyMap<string, Uint8Array>, resultBytes = RESULT_BYTES): { value: ToolResult; images: { data: Uint8Array; mimeType: "image/png" }[] } {
  const report = value.result as { pages?: { path?: unknown }[]; sheet?: unknown } | null;
  if (value.exit !== 0 || !report || !Array.isArray(report.pages)) return { value, images: [] };
  const paths = [...report.pages.map(p => p?.path), ...(report.sheet ? [report.sheet] : [])];
  const valid = paths.map(path => (typeof path === "string" ? rendered.get(path) : undefined)).filter((data): data is Uint8Array => !!data && PNG.every((b, i) => data[i] === b));
  let room = resultBytes - Buffer.byteLength(JSON.stringify(value)) - IMAGE_SLACK;
  const images: { data: Uint8Array; mimeType: "image/png" }[] = [];
  for (const data of valid) {
    if (base64Bytes(data.length) > room) break; // in order: a later page never appears without the ones before it
    images.push({ data, mimeType: "image/png" });
    room -= base64Bytes(data.length);
  }
  const rows: ToolResult["truncated"] = [];
  if (images.length < valid.length) rows.push({ path: "images", kept: images.length, total: valid.length });
  if (valid.length < paths.length) rows.push({ path: "images.unavailable", kept: 0, total: paths.length - valid.length });
  return { value: rows.length ? { ...value, truncated: [...value.truncated, ...rows] } : value, images };
}

const INSTRUCTIONS = [
  "atex builds LaTeX and Beamer projects in a container. TeX is never installed or run on the host.",
  "Each tool runs the atex command of the same name and returns {exit, result, message, truncated}.",
  "exit: 0 ok, 1 document problem, 2 usage or config error, 3 environment problem, 75 a build of this project is running.",
  "After an edit: atex_check, fix the findings by file and line, then atex_render and look at the pages it returns as images.",
  "atex_clean and applying atex_adopt need the fingerprint a preview call returned.",
].join(" ");

function failureText(error: unknown): string {
  if (error instanceof ResultTooLarge) {
    return "atex: the result is over 1 MiB\n  next: ask for less (fewer pages, one main file), or run the atex command with --json in a terminal";
  }
  const detail = error instanceof Error ? error.message.slice(0, 300) : "unknown error";
  return `atex: the tool failed unexpectedly (${detail})\n  next: run the same atex command in a terminal; if it fails there too, report it with atex --version`;
}

export function mcpOptions(cli: Cli, io: Io, streams: { input?: Readable; output?: Writable } = {}): ServeOptions {
  return {
    name: "atex", version, instructions: INSTRUCTIONS,
    tools: TOOLS.map(({ argv: _argv, ...tool }) => tool),
    handlers: Object.fromEntries(TOOLS.map(tool => [tool.name, async (args: Record<string, unknown>, context: { cwd: string }) => {
      const rendered = new Map<string, Uint8Array>();
      const value = await callTool(tool, args, cli, { ...io, images: (path, data) => rendered.set(path, data) }, io.cwd ?? context.cwd);
      if (tool.name !== "atex_render") return value;
      const shown = renderImages(value, rendered);
      return shown.images.length ? withImages(shown.value, shown.images) : shown.value;
    }])),
    limits: { resultBytes: RESULT_BYTES },
    failureText,
    ...streams,
  };
}

/** Serve until the input ends. Standard output carries protocol messages only. */
export function serveMcp(cli: Cli, io: Io, streams?: { input?: Readable; output?: Writable }): Promise<void> {
  return serve(mcpOptions(cli, io, streams));
}
