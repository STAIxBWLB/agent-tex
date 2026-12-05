// atex watch (issue #11): build, then rebuild once per burst of changes to the snapshot file set until interrupted.
// After each quiet period the configuration is reloaded and the snapshot rescanned and compared by name, size and
// modification time, so the PDFs a build writes (never in the snapshot) and changes to excluded files start no build,
// and an edit to atex.toml or .atexignore applies from the next rescan.
import { watch as fsWatch } from "node:fs";
import { relative, resolve, sep } from "node:path";
import { build, fail, type BuildIo } from "./build.ts";
import { ConfigError, loadConfig, type Config } from "./config.ts";
import { renderFields } from "./output.ts";
import { scan, SnapshotError } from "./snapshot.ts";

export const DEBOUNCE_MS = 300;

export const BUSY_RETRY_MS = 1000;

/**
 * The snapshot file set under the current configuration, without the PDFs watch itself writes (an ignore rule may
 * re-include them); an invalid config or snapshot is a state too, which the build reports.
 */
function signature(opts: { cwd: string; main?: string; env?: Record<string, string | undefined> }): string {
  try {
    const cfg = loadConfig(opts);
    const outputs = new Set(cfg.outputs.map(o => `src/${relative(cfg.root, o).split(sep).join("/")}`));
    return scan(cfg).entries.filter(e => !outputs.has(e.name)).map(e => `${e.name}\0${e.size}\0${e.mtimeMs}`).join("\n");
  }
  catch (error) { if (error instanceof SnapshotError || error instanceof ConfigError) return `error\0${error.message}`; throw error; }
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
  const where = { cwd, main, env: io.env };
  let last = signature(where);
  // Exit 75: another build holds the project lock. Forget the state so a retry builds it, whether or not files change.
  const once = async () => {
    if (await build({ cwd, main, executor, json, env: io.env }, tio) !== 75) return;
    last = "";
    arm(Math.max(debounce, BUSY_RETRY_MS));
  };
  let running: Promise<unknown> = Promise.resolve();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let queued = false;
  let changed = 0;
  const tick = async () => {
    // A burst that went on while the previous build ran is not over yet: wait out the rest of its quiet period.
    const wait = changed + debounce - Date.now();
    if (wait > 0) { arm(wait); return; }
    const now = signature(where);
    if (now === last) return;
    last = now;
    await once();
  };
  const fire = () => {
    if (queued) return;
    queued = true;
    // Serialized: a burst during a build waits for it, then its own quiet period.
    running = running.then(() => { queued = false; return signal.aborted ? undefined : tick(); });
  };
  const arm = (ms: number) => { clearTimeout(timer); if (!signal.aborted) timer = setTimeout(fire, ms); };
  const schedule = () => {
    changed = Date.now();
    arm(debounce);
  };
  // ponytail: [snapshot] extra folders are not watched; add a watcher per extra if people edit shared files while watching.
  running = once();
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
