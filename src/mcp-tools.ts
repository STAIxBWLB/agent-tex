// MCP tool table (issue #9). A tool is its CLI command: `argv` turns validated arguments into that command's argument
// list, the CLI entry runs it with --json in the project folder, and the result is the exit code, the parsed output
// and the error text. One rule is added here: atex_adopt applies only with the fingerprint of a preview.
import { resolve } from "node:path";
import type { Io } from "./cli.ts";

type Args = Record<string, unknown>;

export interface McpTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: { readOnlyHint: boolean; destructiveHint?: boolean };
  /** The CLI argument list, or the reason the call is refused before the CLI runs. */
  argv: (args: Args) => string[] | string;
}

export interface ToolResult {
  /** The CLI exit code: 0 ok, 1 document problem, 2 usage or config error, 3 environment problem, 75 build in progress. */
  exit: number;
  /** What the command prints with --json, or null when it printed nothing. */
  result: unknown;
  /** What the command wrote to stderr: what failed and the next step, or a warning beside exit 0. `exit` alone tells success. */
  message: string;
  /** Every cut made to fit: a path into result for a list (items) or a string (characters), `message` for the error
   *  text (UTF-8 bytes), or an empty path when the whole result was dropped for its size (UTF-8 bytes). */
  truncated: { path: string; kept: number; total: number }[];
}

export type Cli = (argv: string[], io: Io) => Promise<number>;

const LIST_MAX = 200;
const TEXT_MAX = 32 * 1024;
/** UTF-8 bytes: the error text kept, a command's output kept for parsing, and a whole tool result (the server refuses 1 MiB). */
const MESSAGE_MAX = 4 * 1024;
const CAPTURE_MAX = 8 * 1024 * 1024;
const RESULT_MAX = 768 * 1024;

// The CLI parser reads a leading "-" as a flag, so no path or name may start with one.
const text = (description: string, maxLength = 4096) => ({ type: "string", minLength: 1, maxLength, pattern: "^[^-]", description });
const flag = (description: string) => ({ type: "boolean", description });
const DIR = text("Project folder. A relative path starts at the folder the server was started in, which is also the default");
const MAIN = text("Main .tex file, relative to the project folder (default: atex.toml, else detected)");
const EXECUTOR = text("Executor: a name from the user config, or docker, podman, nerdctl or container", 64);
const FINGERPRINT = { type: "string", pattern: "^[0-9a-f]{16}$", description: "The fingerprint a preview call returned" };
const LINE = (description: string) => ({ type: "string", minLength: 1, maxLength: 300, pattern: "^(?!--)[^\\r\\n]+$", description });

const input = (properties: Record<string, unknown> = {}, required: string[] = []) =>
  ({ type: "object", properties: { dir: DIR, ...properties }, required, additionalProperties: false });
const NO_INPUT = { type: "object", properties: {}, additionalProperties: false };

const pos = (value: unknown): string[] => (value === undefined ? [] : [String(value)]);
const opt = (name: string, value: unknown): string[] => (value === undefined || value === false ? [] : value === true ? [name] : [name, String(value)]);

export const TOOLS: readonly McpTool[] = [
  {
    name: "atex_build",
    description: "Build the project's PDF in the pinned container. Only the PDF is written to the project; a failed build leaves the existing PDF untouched. On exit 1 call atex_log.",
    inputSchema: input({ main: MAIN, out: text("PDF file or directory, relative to the project folder"), fresh: flag("Reset the build cache first"), executor: EXECUTOR }),
    annotations: { readOnlyHint: false, destructiveHint: false },
    argv: a => ["build", ...pos(a.main), ...opt("--out", a.out), ...opt("--fresh", a.fresh), ...opt("--executor", a.executor)],
  },
  {
    name: "atex_check",
    description: "Build, then check references, citations, page limit, fonts, page boxes and inputs. Exit 1 means a blocking finding or a failed build; every finding has a code, a severity and a file and line or a page.",
    inputSchema: input({ main: MAIN, executor: EXECUTOR }),
    annotations: { readOnlyHint: false, destructiveHint: false },
    argv: a => ["check", ...pos(a.main), ...opt("--executor", a.executor)],
  },
  {
    name: "atex_render",
    description: "Build, then render pages to PNG files. Returns the report with their paths, followed by the pages as image content, as many as fit in the 1 MiB result (truncated row \"images\" lists the rest: ask for fewer pages or a lower dpi). Use pages for a range or frames for Beamer frames, not both.",
    inputSchema: input({
      main: MAIN,
      pages: { type: "string", pattern: "^[1-9][0-9]{0,4}(-[1-9][0-9]{0,4})?$", description: "N or N-M, at most 20 pages (default 1-3)" },
      frames: { type: "array", items: { type: "integer", minimum: 1, maximum: 99999 }, minItems: 1, maxItems: 20, uniqueItems: true, description: "Beamer frame numbers, with all their overlays" },
      dpi: { type: "integer", minimum: 30, maximum: 300, description: "Resolution (default 110)" },
      sheet: flag("Add a contact sheet"),
      out: text("Directory for the PNGs, relative to the project folder (default: the atex state directory)"),
      executor: EXECUTOR,
    }),
    annotations: { readOnlyHint: false, destructiveHint: false },
    argv: a => ["render", ...pos(a.main), ...opt("--pages", a.pages), ...opt("--frames", Array.isArray(a.frames) ? a.frames.join(",") : undefined),
      ...opt("--dpi", a.dpi), ...opt("--sheet", a.sheet), ...opt("--out", a.out), ...opt("--executor", a.executor)],
  },
  {
    name: "atex_log",
    description: "Diagnostics (file, line, kind, code, message) and the raw log of the project's last build. Runs no build.",
    inputSchema: input(),
    annotations: { readOnlyHint: true },
    argv: () => ["log"],
  },
  {
    name: "atex_compare",
    description: "Compare the page counts and per-page text of two PDFs. With threshold, exit 1 when a page falls below it or the page counts differ.",
    inputSchema: input({ a: text("First PDF, relative to the project folder"), b: text("Second PDF, relative to the project folder"), threshold: { type: "number", minimum: 0, maximum: 1, description: "Lowest accepted per-page similarity" }, executor: EXECUTOR }, ["a", "b"]),
    annotations: { readOnlyHint: true },
    argv: a => ["compare", String(a.a), String(a.b), ...opt("--threshold", a.threshold), ...opt("--executor", a.executor)],
  },
  {
    name: "atex_pack",
    description: "Build, bundle the project files the build read plus the generated .bbl, check that the bundle builds alone (no BibTeX, no shell escape) to the same pages and text, then write it to out as .tar.gz; an existing file there is refused, never replaced. Warnings name what the target may reject. On exit 1 no archive was written (the build may have placed the PDF, as atex_build does).",
    inputSchema: input({ out: text("New archive path ending in .tar.gz or .tgz, relative to the project folder"), target: { type: "string", enum: ["arxiv"], description: "Submission target (default arxiv)" }, main: MAIN, executor: EXECUTOR }, ["out"]),
    annotations: { readOnlyHint: false, destructiveHint: false },
    argv: a => ["pack", "--out", String(a.out), ...opt("--target", a.target), ...opt("--main", a.main), ...opt("--executor", a.executor)],
  },
  {
    name: "atex_new",
    description: "Create a TeX project from a template. The target must be empty or absent; a non-empty one is refused.",
    inputSchema: input({
      kind: { type: "string", enum: ["paper", "slides"] },
      target: text("Folder to create, relative to dir"),
      template: text("Template id (default: article for paper, beamer for slides)", 64),
      title: LINE("Document title"),
      author: LINE("Author line"),
    }, ["kind", "target"]),
    annotations: { readOnlyHint: false, destructiveHint: false },
    // No force here: replacing files has no preview to fingerprint, so it stays a CLI action (issue #9).
    argv: a => ["new", String(a.kind), String(a.target), ...opt("--template", a.template), ...opt("--title", a.title), ...opt("--author", a.author)],
  },
  {
    name: "atex_adopt",
    description: "Survey an existing LaTeX folder and propose its atex.toml, with a fingerprint. With apply and that fingerprint in confirm, write atex.toml (and nothing else; an existing one is kept).",
    inputSchema: input({ apply: flag("Write the proposed atex.toml; needs confirm"), confirm: FINGERPRINT }),
    annotations: { readOnlyHint: false, destructiveHint: false },
    argv: a => (a.apply === true && a.confirm === undefined
      ? "apply needs confirm\n  next: call atex_adopt without apply, check the proposal, then pass the fingerprint it returns"
      : ["adopt", ...opt("--apply", a.apply), ...opt("--confirm", a.confirm)]),
  },
  {
    name: "atex_clean",
    description: "List the LaTeX intermediates in the project folder, with a fingerprint. With that fingerprint in confirm, delete exactly the listed files. PDFs are never deleted.",
    inputSchema: input({ confirm: FINGERPRINT }),
    annotations: { readOnlyHint: false, destructiveHint: true },
    argv: a => ["clean", ...opt("--confirm", a.confirm)],
  },
  {
    name: "atex_notes",
    description: "The page notes a person made on rendered pages in agent-console: list them, show one, or resolve one. Each note has the page, the rectangle, the text under it and stale when it was written against an earlier build.",
    inputSchema: input({ action: { type: "string", enum: ["list", "show", "resolve"], description: "list, show or resolve" }, id: { type: "string", pattern: "^[0-9a-f]{8}$", description: "Note id, for show and resolve" } }, ["action"]),
    annotations: { readOnlyHint: false, destructiveHint: false },
    argv: a => (a.action === "list") === (a.id === undefined) ? ["notes", String(a.action), ...pos(a.id)] : "id goes with show and resolve only",
  },
  {
    name: "atex_env_check",
    description: "Check the container runtime and whether the pinned image is present. Exit 3 names what is missing; never install TeX on the host.",
    inputSchema: NO_INPUT,
    annotations: { readOnlyHint: true },
    argv: () => ["env", "check"],
  },
  {
    name: "atex_manifest",
    description: "The atex version, commands, tools, format versions and pinned image. Needs no project and no container runtime.",
    inputSchema: NO_INPUT,
    annotations: { readOnlyHint: true },
    argv: () => ["manifest"],
  },
];

/** Cut long lists to their first items and long strings to their head and tail, recording each cut. */
function bound(value: unknown, path: string, cuts: ToolResult["truncated"]): unknown {
  if (typeof value === "string") {
    if (value.length <= TEXT_MAX) return value;
    cuts.push({ path, kept: TEXT_MAX, total: value.length });
    return `${value.slice(0, TEXT_MAX / 2)}\n[... ${value.length - TEXT_MAX} characters omitted ...]\n${value.slice(-TEXT_MAX / 2)}`;
  }
  if (Array.isArray(value)) {
    if (value.length > LIST_MAX) cuts.push({ path, kept: LIST_MAX, total: value.length });
    return value.slice(0, LIST_MAX).map((item, index) => bound(item, `${path}/${index}`, cuts));
  }
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, bound(item, `${path}/${key}`, cuts)]));
  }
  return value;
}

/** Keeps the first `max` UTF-8 bytes written, cut at a character boundary, and counts all of them. */
function capture(max: number) {
  const kept = { text: "", bytes: 0, total: 0, write: (chunk: string) => {
    const bytes = Buffer.from(chunk);
    const full = kept.total > kept.bytes;
    kept.total += bytes.length;
    if (full) return;
    let cut = Math.min(bytes.length, max - kept.bytes);
    // A byte of the form 10xxxxxx continues a character, so the cut moves back to where one starts.
    while (cut < bytes.length && cut > 0 && (bytes[cut]! & 0xc0) === 0x80) cut--;
    kept.text += bytes.subarray(0, cut).toString();
    kept.bytes += cut;
  } };
  return kept;
}

export async function callTool(tool: McpTool, args: Args, cli: Cli, io: Io, cwd: string): Promise<ToolResult> {
  const argv = tool.argv(args);
  if (typeof argv === "string") return { exit: 2, result: null, message: `${tool.name}: ${argv}`, truncated: [] };
  // Output is counted as it arrives and kept only up to its budget, so a runaway command cannot grow the server.
  const out = capture(CAPTURE_MAX);
  const err = capture(MESSAGE_MAX);
  const exit = await cli([...argv, "--json"], { ...io, out: out.write, err: err.write, cwd: resolve(cwd, typeof args.dir === "string" ? args.dir : ".") });
  const truncated: ToolResult["truncated"] = [];
  const message = err.text.trim();
  if (err.total > err.bytes) truncated.push({ path: "message", kept: err.bytes, total: err.total });
  const dropped = (total: number): ToolResult => ({ exit, result: null, message, truncated: [...truncated.filter(cut => cut.path === "message"), { path: "", kept: 0, total }] });
  if (out.total > out.bytes) return dropped(out.total);
  let result: unknown = null;
  // --json prints one JSON document; anything else is passed on as text instead of being dropped.
  if (out.text.trim()) { try { result = JSON.parse(out.text); } catch { result = out.text; } }
  const value: ToolResult = { exit, result: bound(result, "", truncated), message, truncated };
  const bytes = Buffer.byteLength(JSON.stringify(value));
  return bytes > RESULT_MAX ? dropped(bytes) : value;
}
