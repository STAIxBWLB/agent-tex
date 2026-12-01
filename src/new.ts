import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { ConfigError, findRoot, readBounded } from "./config.ts";
import { renderError, renderFields, renderGuidelines, type OutputStream } from "./output.ts";
import { addTemplate, findTemplate, listTemplates, lockedHashes, removeTemplate, safePath } from "./templates.ts";

interface TemplateIo {
  cwd: string;
  env?: NodeJS.ProcessEnv;
  out: (text: string) => void;
  err: (text: string) => void;
  stdout?: OutputStream;
  stderr?: OutputStream;
}

const TEX_ESCAPE: Record<string, string> = {
  "\\": "\\textbackslash{}", "{": "\\{", "}": "\\}", "#": "\\#", "$": "\\$", "%": "\\%",
  "&": "\\&", "_": "\\_", "~": "\\textasciitilde{}", "^": "\\textasciicircum{}",
};
const tex = (s: string) => s.replace(/[\\{}#$%&_~^]/g, char => TEX_ESCAPE[char]!);

function report(io: TemplateIo, command: string, json: boolean, value: unknown, fields: [string, string][]): number {
  io.out(json ? `${JSON.stringify(value)}\n` : renderFields(command, fields, io.stdout));
  return 0;
}

function refused(io: TemplateIo, command: string, json: boolean, error: unknown): number {
  const expected = error instanceof ConfigError;
  const message = expected ? error.message : `template operation failed (${(error as NodeJS.ErrnoException).code ?? "I/O error"})`;
  const next = expected ? error.next : "check the source, destination permissions or network, then retry";
  io.err(json ? `atex ${command}: ${message}\n  next: ${next}\n` : renderError(message, next, io.stderr, `atex ${command}`));
  return expected ? 2 : 3;
}

function createProject(target: string, bundle: ReturnType<typeof findTemplate>, values: Record<string, string>, force: boolean): void {
  const { template, files } = bundle;
  // Ancestors above the chosen target may be aliases (for example /tmp on macOS).
  const safeOutput = (name: string) => safePath(target, name, !name || name.endsWith("/"),
    "choose a target directory and generated paths without symlinks or conflicting file types");
  safeOutput("");
  const existing = lstatSync(target, { throwIfNoEntry: false });
  if (existing && !force && readdirSync(target).length > 0) {
    throw new ConfigError("target directory is not empty", "choose an empty directory or pass --force");
  }
  const names = [...template.files, "atex.toml"];
  for (const name of names) {
    const path = safeOutput(name);
    if (!force && !name.endsWith("/") && lstatSync(path, { throwIfNoEntry: false })) {
      throw new ConfigError(`target file already exists: ${name}`, "choose an empty directory or pass --force");
    }
  }

  const main = template.files.find(name => !name.includes("/") && name.endsWith(".tex"))!;
  const config = [`main = ${JSON.stringify(main)}`, `engine = "${template.engine}"`, `date = "${values.date}"`, `template = "${template.id}"`];
  if (template.checks?.maxPages) config.push("", "[check]", `maxPages = ${template.checks.maxPages}`);
  // The project owns its [venue] table from here on (issue #14); identity strings are the author's to add.
  if (template.venue) config.push(...venueToml(template.venue, lockedHashes(bundle)));
  if (!existing) {
    if (!statSync(dirname(target), { throwIfNoEntry: false })?.isDirectory()) {
      throw new ConfigError("target parent directory does not exist", "create the parent directory or choose an existing parent");
    }
    mkdirSync(target);
  }
  const stage = mkdtempSync(join(target, ".atex-new-"));
  try {
    writeFileSync(join(stage, "atex.toml"), config.join("\n") + "\n", { flag: "wx" });
    for (const [name, bytes] of files) {
      const staged = join(stage, name);
      mkdirSync(dirname(staged), { recursive: true });
      const content = /\.(tex|bib|sty|cls|bst|txt|md)$/i.test(name)
        ? Buffer.from(new TextDecoder("utf-8", { fatal: true }).decode(bytes).replace(/\{\{(title|author|date)\}\}/g, (_, key: string) => values[key]!))
        : bytes;
      writeFileSync(staged, content, { flag: "wx" });
    }
    for (const name of names) {
      const path = safeOutput(name);
      if (name.endsWith("/")) mkdirSync(path, { recursive: true });
      else {
        mkdirSync(dirname(path), { recursive: true });
        renameSync(join(stage, name), path);
      }
    }
  } finally { rmSync(stage, { recursive: true, force: true }); }
}

function venueToml(venue: NonNullable<ReturnType<typeof findTemplate>["template"]["venue"]>, hashes: Record<string, string>): string[] {
  const list = (xs: string[]) => `[${xs.map(x => JSON.stringify(x)).join(", ")}]`;
  const out = ["", "[venue]", `anonymous = ${venue.anonymous}`];
  if (venue.anonymous) out.push("identity = []  # add author names, affiliations and mail domains; atex never prints them");
  if (venue.allowHosts.length) out.push(`allowHosts = ${list(venue.allowHosts)}`);
  if (venue.pageSize) out.push(`pageSize = "${venue.pageSize}"`);
  out.push(`layoutLock = ${venue.layoutLock}`);
  if (venue.lockedFiles.length) {
    out.push(`lockedFiles = ${list(venue.lockedFiles)}`, `lockedSha256 = { ${Object.entries(hashes).map(([k, v]) => `${JSON.stringify(k)} = "${v}"`).join(", ")} }`);
  }
  return out;
}

export async function newCommand(args: string[], json: boolean, io: TemplateIo, usage: (message: string) => number): Promise<number> {
  const [kind, dir, ...flags] = args;
  if ((kind !== "paper" && kind !== "slides") || !dir || dir.startsWith("-")) return usage("expected paper or slides and a target directory");
  const opts = new Map<string, string>();
  let force = false;
  for (let i = 0; i < flags.length; i++) {
    const flag = flags[i]!;
    const value = flags[i + 1];
    if (flag === "--force") force = true;
    else if (["--template", "--title", "--author"].includes(flag) && value && !value.startsWith("--") && !/[\r\n]/.test(value)) {
      opts.set(flag, value);
      i++;
    } else return usage(`unknown or incomplete argument: ${flag}`);
  }
  const id = opts.get("--template") ?? (kind === "paper" ? "article" : "beamer");
  const target = resolve(io.cwd, dir);
  try {
    const bundle = findTemplate(id, io.env ?? process.env);
    if (bundle.template.kind !== kind) return usage(`template ${id} is for ${bundle.template.kind}`);
    createProject(target, bundle, {
      title: tex(opts.get("--title") ?? "Untitled"),
      author: tex(opts.get("--author") ?? "Author"),
      date: new Date().toISOString().slice(0, 10),
    }, force);
    return report(io, "new", json, { v: 1, template: id, dir: target }, [["template", id], ["directory", target]]);
  } catch (error) { return refused(io, "new", json, error); }
}

export async function templateCommand(args: string[], json: boolean, io: TemplateIo, usage: (message: string) => number): Promise<number> {
  const [action, operand, ...rest] = args;
  const guidelines = action === "show" && rest[0] === "--guidelines";
  const extra = guidelines ? rest.slice(1) : rest;
  if (extra.length || (action === "list" ? operand !== undefined : !operand || operand.startsWith("-")) ||
      !["list", "show", "add", "remove"].includes(action ?? "")) {
    return usage("expected list, show ID, add DIR_OR_URL, or remove ID");
  }
  const env = io.env ?? process.env;
  const command = `template ${action}`;
  try {
    if (action === "list") {
      const templates = listTemplates(env);
      return report(io, command, json, { v: 1, templates }, templates.map(t => [t.id, `${t.kind} (${t.engine}) - ${t.description}`]));
    }
    if (action === "remove") {
      removeTemplate(operand!, env);
      return report(io, command, json, { v: 1, removed: operand }, [["removed", operand!]]);
    }
    if (guidelines) return printGuidelines(io, command, json, findTemplate(operand!, env));
    const template = action === "show" ? findTemplate(operand!, env).template :
      await addTemplate(/^[a-z][a-z\d+.-]*:\/\//i.test(operand!) ? operand! : resolve(io.cwd, operand!), env);
    return report(io, command, json, { v: 1, template }, [
      ["id", template.id], ["kind", template.kind], ["engine", template.engine], ["description", template.description],
      ["files", template.files.join(", ")], ...(template.checks?.maxPages ? [["max pages", String(template.checks.maxPages)] as [string, string]] : []),
    ]);
  } catch (error) { return refused(io, command, json, error); }
}

function printGuidelines(io: TemplateIo, command: string, json: boolean, bundle: ReturnType<typeof findTemplate>): number {
  if (!bundle.guidelines) throw new ConfigError(`template ${bundle.template.id} has no guidelines file`, `atex template show ${bundle.template.id}`);
  const text = new TextDecoder("utf-8", { ignoreBOM: true }).decode(bundle.guidelines);
  // Byte for byte: the human form is the file itself, with no framing.
  io.out(json ? `${JSON.stringify({ v: 1, template: bundle.template.id, file: bundle.template.guidelines, guidelines: text })}\n` : renderGuidelines(text));
  return 0;
}

/** atex guidelines [DIR]: the guidelines of the template recorded in the project's atex.toml (issue #14). */
export async function guidelinesCommand(args: string[], json: boolean, io: TemplateIo, usage: (message: string) => number): Promise<number> {
  if (args.length > 1 || args[0]?.startsWith("-")) return usage("expected at most one project directory");
  try {
    const dir = resolve(io.cwd, args[0] ?? ".");
    if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) throw new ConfigError(`not a directory: ${args[0] ?? "."}`, "pass a project directory");
    // Only the template key is needed, so a project whose main file cannot be resolved still gets its guidelines.
    const file = join(findRoot(dir), "atex.toml");
    let id: unknown;
    if (existsSync(file)) {
      try { id = (Bun.TOML.parse(readBounded(file, 64 << 10, "atex.toml")) as Record<string, unknown>).template; }
      catch (error) { if (error instanceof ConfigError) throw error; throw new ConfigError("atex.toml is not valid TOML", "fix the syntax of atex.toml"); }
    }
    if (typeof id !== "string" || !id) throw new ConfigError("atex.toml records no template", "set template = \"<id>\" in atex.toml, or use atex template show ID --guidelines");
    return printGuidelines(io, "guidelines", json, findTemplate(id, io.env ?? process.env));
  } catch (error) { return refused(io, "guidelines", json, error); }
}
