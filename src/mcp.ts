// atex mcp (issue #9): the tool table over MCP stdio. The loop, negotiation and argument validation live in
// @staix/mcp-stdio, which only this file imports.
import { ResultTooLarge, serve, withImages, type ServeOptions } from "@staix/mcp-stdio";
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { isAbsolute } from "node:path";
import type { Readable, Writable } from "node:stream";
import type { Io } from "./cli.ts";
import { callTool, TOOLS, type Cli, type ToolResult } from "./mcp-tools.ts";
import { version } from "../package.json";

const RESULT_BYTES = 1024 * 1024;
/** Room kept beside the JSON text for the truncated row that names omitted images. */
const IMAGE_SLACK = 1024;
const PNG = [0x89, 0x50, 0x4e, 0x47];
const base64Bytes = (n: number) => Math.ceil(n / 3) * 4;

/** A PNG the render report names, if it is a regular file whose Base64 fits in `room` bytes; otherwise null. */
function readPng(path: unknown, room: number): Uint8Array | null {
  if (typeof path !== "string" || !isAbsolute(path) || !path.endsWith(".png")) return null;
  let fd: number;
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); } catch { return null; }
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || base64Bytes(st.size) > room) return null;
    const data = Buffer.alloc(st.size);
    let off = 0;
    for (let n; off < data.length && (n = readSync(fd, data, off, data.length - off, off)) > 0;) off += n;
    return off === data.length && PNG.every((b, i) => data[i] === b) ? data : null;
  } finally { closeSync(fd); }
}

/**
 * Issue #9 AC2: an atex_render result with its PNGs as image content, pages in order and then the contact sheet, as many
 * as fit in the result budget beside the JSON text. Images left out are reported as a truncated row with path "images".
 */
export function renderImages(value: ToolResult, resultBytes = RESULT_BYTES): { value: ToolResult; images: { data: Uint8Array; mimeType: "image/png" }[] } {
  const report = value.result as { pages?: { path?: unknown }[]; sheet?: unknown } | null;
  if (value.exit !== 0 || !report || !Array.isArray(report.pages)) return { value, images: [] };
  const paths = [...report.pages.map(p => p?.path), ...(report.sheet ? [report.sheet] : [])];
  let room = resultBytes - Buffer.byteLength(JSON.stringify(value)) - IMAGE_SLACK;
  const images: { data: Uint8Array; mimeType: "image/png" }[] = [];
  for (const path of paths) {
    const data = readPng(path, room);
    if (!data) continue;
    images.push({ data, mimeType: "image/png" });
    room -= base64Bytes(data.length);
  }
  const shown = images.length < paths.length ? { ...value, truncated: [...value.truncated, { path: "images", kept: images.length, total: paths.length }] } : value;
  return { value: shown, images };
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
      const value = await callTool(tool, args, cli, io, io.cwd ?? context.cwd);
      if (tool.name !== "atex_render") return value;
      const shown = renderImages(value);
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
