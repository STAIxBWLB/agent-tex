import type { Exec } from "./env.ts";
import { ExecutorError, type Executor } from "./executor/select.ts";

const LABEL = "dev.atex.cache";
const NAME = /^atex-[A-Za-z0-9][A-Za-z0-9_.-]*$/;

export async function runtimeCommand(executor: Executor, run: Exec, args: string[]) {
  return run(executor.command(args), { timeoutMs: 20_000 });
}

export async function createCache(executor: Executor, run: Exec, name: string): Promise<boolean> {
  const result = await runtimeCommand(executor, run, ["volume", "create", "--label", `${LABEL}=1`, name]);
  if (result.code !== 0) {
    // Apple reports an existing volume as an error. Inspect it before reusing it.
    if (executor.kind === "container" && (await cacheVolumes(executor, run)).includes(name)) return false;
    throw new ExecutorError(`could not create cache on ${executor.name}`);
  }
  return true;
}

async function cacheVolumes(executor: Executor, run: Exec): Promise<string[]> {
  const apple = executor.kind === "container";
  const result = await runtimeCommand(executor, run, apple
    ? ["volume", "ls", "--format", "json"]
    : ["volume", "ls", "--filter", `label=${LABEL}=1`, "--quiet"]);
  if (result.code !== 0) throw new ExecutorError(`could not list caches on ${executor.name}`);
  let names: unknown[];
  try {
    names = apple
      ? (JSON.parse(result.stdout) as { configuration?: { labels?: Record<string, string>; name?: string } }[])
          .filter(volume => volume.configuration?.labels?.[LABEL] === "1")
          .map(volume => volume.configuration?.name)
      : result.stdout.trim().split(/\s+/);
  } catch { throw new ExecutorError(`could not read caches on ${executor.name}`); }
  return names.filter((name): name is string => typeof name === "string" && NAME.test(name)).sort();
}

export async function cache(executor: Executor, action: "list" | "prune", run: Exec) {
  const volumes = await cacheVolumes(executor, run);
  const removed: string[] = [];
  const retained: string[] = [];
  if (action === "prune") {
    for (const name of volumes) {
      // Use the runtime's ordinary removal, which refuses volumes in use.
      const result = await runtimeCommand(executor, run, ["volume", "rm", name]);
      (result.code === 0 ? removed : retained).push(name);
    }
  }
  return { v: 1, executor: executor.name, volumes, removed, retained };
}
