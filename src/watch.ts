// atex watch (issue #11): build, then rebuild once per burst of changes to the snapshot file set until interrupted.
// After each quiet period the snapshot is rescanned and compared by name, size and modification time, so the PDFs a
// build writes (never in the snapshot) and changes to excluded files start no build.
import { watch as fsWatch } from "node:fs";
import { resolve } from "node:path";
import { build, fail, type BuildIo } from "./build.ts";
import { ConfigError, loadConfig, type Config } from "./config.ts";
import { renderFields } from "./output.ts";
import { scan, SnapshotError } from "./snapshot.ts";

export const DEBOUNCE_MS = 300;

/** The snapshot file set as one comparable string; a snapshot error is a change too, so the build reports it. */
function signature(cfg: Config): string {
  try { return scan(cfg).entries.map(e => `${e.name}\0${e.size}\0${e.mtimeMs}`).join("\n"); }
  catch (error) { if (error instanceof SnapshotError) return `error\0${error.message}`; throw error; }
}

export async function watchCommand(args: string[], json: boolean, io: BuildIo & { cwd: string; env?: Record<string, string | undefined> }, usage: (message: string) => number, signal: AbortSignal, debounce = DEBOUNCE_MS): Promise<number> {
  let dir: string | undefined;
  let main: string | undefined;
  let executor: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    const value = args[i + 1] !== undefined && !args[i + 1]!.startsWith("-") ? args[i + 1] : undefined;
    if (arg === "--main" && value) { main = value; i++; }
    else if (arg === "--executor" && value) { executor = value; i++; }
    else if (!arg.startsWith("-") && dir === undefined) dir = arg;
    else return usage(`unknown or incomplete argument: ${arg}`);
  }
  const tio: BuildIo = { ...io, tool: "atex watch", json };
  const cwd = resolve(io.cwd, dir ?? ".");
  let cfg: Config;
  try { cfg = loadConfig({ cwd, main, env: io.env }); }
  catch (error) {
    if (error instanceof ConfigError) return fail(tio, 2, error.message, error.next);
    throw error;
  }
  if (!json) io.out(renderFields("watch", [["root", cfg.root], ["stop", "Ctrl-C"]], io.stdout));
  // A failed build is reported by build itself; watch keeps going until interrupted.
  const once = () => build({ cwd, main, executor, json, env: io.env }, tio);
  let last = signature(cfg);
  let running: Promise<unknown> = once();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let queued = false;
  const tick = async () => {
    const now = signature(cfg);
    if (now === last) return;
    last = now;
    await once();
  };
  const schedule = () => {
    if (signal.aborted) return;
    clearTimeout(timer);
    timer = setTimeout(() => {
      if (queued) return;
      queued = true;
      // Serialized: a burst during a build waits for it, then its own quiet period.
      running = running.then(() => { queued = false; return signal.aborted ? undefined : tick(); });
    }, debounce);
  };
  // ponytail: [snapshot] extra folders are not watched; add a watcher per extra if people edit shared files while watching.
  const watcher = fsWatch(cfg.root, { recursive: true }, schedule);
  await new Promise<void>(done => {
    if (signal.aborted) done();
    else signal.addEventListener("abort", () => done(), { once: true });
  });
  watcher.close();
  clearTimeout(timer);
  await running;
  return 0;
}
