// atex setup console, atex console add|remove|list and atex notes list|show|resolve (issue #13).
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { lock } from "../build.ts";
import { compiledBuild } from "../compiled.ts";
import { ConfigError } from "../config.ts";
import { renderError, renderFields, type OutputStream } from "../output.ts";
import { cliProjectView, entryRoot, inspectProject, listProjects, loadNotes, NotesError, PROJECTS_MAX, readFileBounded, resolveNote, stale, updateProjects } from "./state.ts";

type Env = Record<string, string | undefined>;
interface CmdIo { out: (text: string) => void; err: (text: string) => void; cwd?: string; env?: Env; stdout?: OutputStream; stderr?: OutputStream }

function reporter(io: CmdIo, json: boolean, tool: string) {
  return {
    fail(code: number, what: string, next: string) {
      io.err(json ? `${tool}: ${what}\n  next: ${next}\n` : renderError(what, next, io.stderr, tool));
      return code;
    },
    print(value: unknown, fields: readonly (readonly [string, string])[]) {
      io.out(json ? `${JSON.stringify(value)}\n` : renderFields(tool.replace(/^atex /, ""), fields, io.stdout));
      return 0;
    },
  };
}

/** The registration the console reads: one file per tool under $AGENTHUB_HOME/console/plugins. */
export function registration(env: Env) {
  const home = env.AGENTHUB_HOME || join(env.HOME || homedir(), ".agenthub");
  const module = realpathSync(fileURLToPath(new URL("./plugin.ts", import.meta.url)));
  const sha256 = createHash("sha256").update(readFileSync(module)).digest("hex");
  return { path: join(home, "console", "plugins", "atex.json"), module, body: `${JSON.stringify({ api: 1, tool: "atex", module, sha256 }, null, 2)}\n` };
}

/** The console refuses a plugin folder that others can write or that belongs to someone else; so does atex. */
function unsafeFolder(dir: string): string | null {
  let st;
  try { st = lstatSync(dir); } catch { return null; }
  if (st.isSymbolicLink() || !st.isDirectory()) return `${dir} is not a plain folder`;
  if (process.getuid && st.uid !== process.getuid()) return `${dir} belongs to another user`;
  if (st.mode & 0o022) return `${dir} is writable by others`;
  return null;
}

/** What is at the registration path now: nothing, an atex registration (bytes and fields), or why it is something else. */
function inspectRegistration(path: string): { kind: "absent" } | { kind: "atex"; bytes: string; module: unknown } | { kind: "other"; why: string } {
  let st;
  try { st = lstatSync(path); } catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT" ? { kind: "absent" } : { kind: "other", why: "cannot be inspected" }; }
  if (!st.isFile()) return { kind: "other", why: "is not a plain file" };
  if ((process.getuid && st.uid !== process.getuid()) || (st.mode & 0o022)) return { kind: "other", why: "has unsafe ownership or permissions" };
  const bytes = readFileBounded(path, 64 << 10);
  if (!bytes) return { kind: "other", why: "cannot be read or is over 64 KiB" };
  const text = new TextDecoder().decode(bytes);
  try {
    const value = JSON.parse(text) as { tool?: unknown; module?: unknown };
    return value?.tool === "atex" ? { kind: "atex", bytes: text, module: value.module } : { kind: "other", why: "registers another tool" };
  } catch { return { kind: "other", why: "is not a JSON registration" }; }
}

export function setupConsole(mode: "preview" | "apply" | "undo", json: boolean, io: CmdIo): number {
  const r = reporter(io, json, "atex setup console");
  if (compiledBuild()) {
    return r.fail(2, "the compiled atex has no plugin file on disk, and agent-console imports the plugin as a file",
      `run atex setup console${mode === "preview" ? "" : ` --${mode}`} from the npm package, or let asuite register it`);
  }
  let config: ReturnType<typeof registration>;
  try { config = registration(io.env ?? process.env); }
  catch (error) {
    const cause = (error as NodeJS.ErrnoException).code ?? "module is unreadable";
    return r.fail(3, `could not inspect the installed console plugin (${cause})`, "check the atex installation, then run atex setup console again");
  }
  const { path, module, body } = config;
  const found = inspectRegistration(path);
  const current = found.kind === "atex" ? found.bytes : null;
  const registered = found.kind === "atex" ? { module: found.module } : null;
  const report = (change: string) => r.print({ v: 1, target: "console", mode, path, module, change, applied: mode !== "preview" && change !== "unchanged" && change !== "absent" },
    [["file", path], ["module", module], ["change", mode === "preview" && change !== "unchanged" ? `would ${change}` : change]]);
  if (found.kind === "other") return r.fail(2, `${path} ${found.why}, so atex leaves it alone`, "move that file away, then run atex setup console --apply");
  if (mode === "undo" && !current) return report("absent");
  if (mode === "undo" && registered?.module !== module) return r.fail(2, `${path} registers another atex install (${String(registered?.module)})`, "run atex setup console --undo with that install");
  const change = mode === "undo" ? "removed" : !current ? "add" : current === body ? "unchanged" : "replace";
  for (const dir of [dirname(dirname(path)), dirname(path)]) {
    const problem = unsafeFolder(dir);
    if (problem) return r.fail(2, problem, "fix the folder's owner and permissions (chmod 700), then run it again");
  }
  if (mode === "preview" || change === "unchanged") return report(change);
  let release: (() => void) | null = null;
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    release = lock(dirname(path));
    if (!release) return r.fail(3, `another program is changing ${dirname(path)}`, "run it again in a moment");
    // Under the lock, the file must still be the one inspected above.
    const now = inspectRegistration(path);
    if ((now.kind === "atex" ? now.bytes : now.kind) !== (current ?? found.kind)) return r.fail(3, `${path} changed while atex was setting it up`, "run atex setup console again");
    if (change === "removed") rmSync(path);
    else {
      const temp = `${path}.${randomUUID()}.tmp`;
      writeFileSync(temp, body, { flag: "wx", mode: 0o600 });
      renameSync(temp, path);
    }
  } catch (error) {
    return r.fail(3, `could not ${change === "removed" ? "remove" : "write"} ${path} (${(error as NodeJS.ErrnoException).code})`, `check that ${dirname(path)} is writable`);
  } finally { release?.(); }
  return report(change);
}

export function consoleCommand(args: string[], json: boolean, io: CmdIo, usage: (message: string) => number): number {
  const env = io.env ?? process.env;
  const r = reporter(io, json, "atex console");
  const [sub, dir, ...rest] = args;
  if (rest.length || (sub === "list" && dir !== undefined) || !["add", "remove", "list"].includes(sub ?? "")) return usage("use atex console add [DIR], atex console remove [DIR] or atex console list");
  const root = resolve(io.cwd ?? process.cwd(), dir ?? ".");
  let declared: ReturnType<typeof inspectProject> | undefined;
  if (sub === "add") {
    try { declared = inspectProject(root, env); }
    catch (error) { return r.fail(2, error instanceof Error ? error.message : "cannot read the project", "run it in a folder atex can build"); }
  }
  try {
    const projects = sub === "list" ? listProjects(env) : updateProjects(env, previous => {
      const project = declared;
      if (project) {
        const matches = previous.map(entry => {
          const stored = entryRoot(entry);
          if (stored === project.root) return true;
          try { return realpathSync(stored) === project.root; } catch { return false; }
        });
        const first = matches.indexOf(true);
        if (first >= 0) return previous.flatMap((entry, i) => i === first ? [project] : matches[i] ? [] : [entry]);
        if (previous.length >= PROJECTS_MAX) throw new ConfigError(`the console lists at most ${PROJECTS_MAX} projects`, "remove one with atex console remove DIR");
        return [...previous, project];
      }
      let canonical = root;
      try { canonical = inspectProject(root, env).root; }
      catch {
        try { canonical = realpathSync(root); } catch { /* a moved project can still be removed by its saved root */ }
      }
      return previous.filter(p => entryRoot(p) !== root && entryRoot(p) !== canonical);
    });
    const roots = projects.map(entryRoot);
    return r.print({ v: 1, projects: roots }, [["projects", roots.join(", ") || "none"]]);
  } catch (error) {
    if (error instanceof ConfigError) return r.fail(2, error.message, error.next);
    return r.fail(3, error instanceof Error ? error.message : "could not read or update the project list", "check console.json and the atex config folder");
  }
}

export function notesCommand(args: string[], json: boolean, io: CmdIo, usage: (message: string) => number): number {
  const r = reporter(io, json, "atex notes");
  const [sub, id, ...rest] = args;
  if (rest.length || !["list", "show", "resolve"].includes(sub ?? "") || (sub === "list") !== (id === undefined)) return usage("use atex notes list, atex notes show ID or atex notes resolve ID");
  const view = cliProjectView(resolve(io.cwd ?? process.cwd()), io.env ?? process.env);
  if (view.error) return r.fail(2, view.error, "run it in the project folder");
  try { return notesIn(view, sub!, id, r); }
  catch (error) {
    if (error instanceof NotesError) return r.fail(3, error.message, error.next);
    return r.fail(3, `could not read or write the notes (${(error as NodeJS.ErrnoException).code ?? String(error)})`, "check that the atex state directory is writable");
  }
}

function notesIn(view: ReturnType<typeof cliProjectView>, sub: string, id: string | undefined, r: ReturnType<typeof reporter>): number {
  const shown = (n: ReturnType<typeof loadNotes>[number]) => ({ ...n, stale: stale(view, n) });
  if (sub === "list") {
    const notes = loadNotes(view).map(shown);
    return r.print({ v: 1, notes }, notes.length ? notes.map(n => [n.id, `p. ${n.page} ${n.state}${n.stale ? " (written against an earlier build)" : ""}: ${n.text.slice(0, 80)}`] as const) : [["notes", "none"]]);
  }
  const note = sub === "resolve" ? resolveNote(view, id!) : loadNotes(view).find(n => n.id === id);
  if (!note) return r.fail(2, `no note ${id}`, "atex notes list shows the ids");
  const value = shown(note);
  return r.print({ v: 1, note: value }, [["id", value.id], ["page", String(value.page)], ["state", value.state], ["stale", String(value.stale)], ["text", value.text], ["under", value.under ?? ""]]);
}
