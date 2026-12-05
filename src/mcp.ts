// atex mcp (issue #9): the tool table over MCP stdio. The loop, negotiation and argument validation live in
// @staix/mcp-stdio, which only this file imports.
import { ResultTooLarge, serve, type ServeOptions } from "@staix/mcp-stdio";
import type { Readable, Writable } from "node:stream";
import type { Io } from "./cli.ts";
import { callTool, TOOLS, type Cli } from "./mcp-tools.ts";
import { version } from "../package.json";

const RESULT_BYTES = 1024 * 1024;

const INSTRUCTIONS = [
  "atex builds LaTeX and Beamer projects in a container. TeX is never installed or run on the host.",
  "Each tool runs the atex command of the same name and returns {exit, result, message, truncated}.",
  "exit: 0 ok, 1 document problem, 2 usage or config error, 3 environment problem, 75 a build of this project is running.",
  "After an edit: atex_check, fix the findings by file and line, then atex_render and look at the pages.",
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
    handlers: Object.fromEntries(TOOLS.map(tool => [tool.name, (args: Record<string, unknown>, context: { cwd: string }) => callTool(tool, args, cli, io, io.cwd ?? context.cwd)])),
    limits: { resultBytes: RESULT_BYTES },
    failureText,
    ...streams,
  };
}

/** Serve until the input ends. Standard output carries protocol messages only. */
export function serveMcp(cli: Cli, io: Io, streams?: { input?: Readable; output?: Writable }): Promise<void> {
  return serve(mcpOptions(cli, io, streams));
}
