import { createCache, runtimeCommand } from "../cache.ts";
import type { Exec } from "../env.ts";
import { ExecutorError, type Executor } from "./select.ts";
import type { Limits } from "../config.ts";

export function containerArgv(volume: string, limits: Limits, image: string): string[] {
  return [
    "container", "run", "--rm", "-i", "--network", "none", "--read-only", "--tmpfs", "/tmp",
    "--cap-drop", "ALL", "--user", "1000:1000", "--memory", limits.memory, "--cpus", String(limits.cpus),
    "--mount", `type=volume,source=${volume},target=/work`, image, "atex-run",
  ];
}

export async function prepareAppleCache(executor: Executor, run: Exec, volume: string, limits: Limits, image: string): Promise<void> {
  const imageCheck = await runtimeCommand(executor, run, ["image", "inspect", image]);
  if (imageCheck.code !== 0) throw new ExecutorError(`pinned image is unavailable on ${executor.name}`);
  if (!await createCache(executor, run, volume)) return;

  // Apple does not copy /work's ownership into a new ext4 volume. This one-shot command receives no snapshot.
  const prepared = await runtimeCommand(executor, run, [
    "run", "--rm", "--network", "none", "--read-only", "--cap-drop", "ALL", "--cap-add", "CHOWN",
    "--user", "0:0", "--cpus", String(limits.cpus), "--memory", limits.memory,
    "--mount", `type=volume,source=${volume},target=/work`, "--entrypoint", "/bin/chown", image, "1000:1000", "/work",
  ]);
  if (prepared.code !== 0) {
    const removal = await runtimeCommand(executor, run, ["volume", "rm", volume]);
    const detail = removal.code !== 0 ? "; prune the volume before retrying" : "";
    throw new ExecutorError(`could not initialize the Apple container cache${detail}`);
  }
}
