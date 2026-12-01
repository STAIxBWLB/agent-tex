import { ConfigError, type SshConfig } from "../config.ts";
import { RUNTIMES, type Exec } from "../env.ts";
import { sshArgv } from "./ssh.ts";

interface ExecutorBase {
  name: string;
  cli: string;
  command: (args: string[]) => string[];
}

export type Executor = ExecutorBase & ({ kind: "docker" | "container" } | { kind: "ssh"; host: string });

export class ExecutorError extends Error {}
const probeOptions = { timeoutMs: 20_000 };

export function localExecutor(cli: string): Executor {
  return { name: cli, cli, kind: cli === "container" ? "container" : "docker", command: args => [cli, ...args] };
}

function appleVersion(status: string): string | null {
  return /^server\.version\s+(\S+)/m.exec(status)?.[1] ?? null;
}

// Apple container v0.6.0 added --network none. https://github.com/apple/container/discussions/743
function appleSupportsIsolation(version: string | null): boolean {
  const [major, minor] = (version ?? "").split(".").map(Number);
  return (major ?? 0) > 0 || major === 0 && (minor ?? 0) >= 6;
}

export async function selectExecutor(
  flag: string | undefined, config: { defaultExecutor?: string; executors: Map<string, SshConfig> },
  env: Record<string, string | undefined>, run: Exec,
): Promise<Executor> {
  const name = flag ?? env.ATEX_EXECUTOR ?? config.defaultExecutor;
  if (name !== undefined) {
    const remote = config.executors.get(name);
    if (remote) return {
      name, cli: remote.cli, kind: "ssh", host: remote.host, command: args => sshArgv(remote.host, [remote.cli, ...args]),
    };
    if (name === "container" || (RUNTIMES as readonly string[]).includes(name)) return localExecutor(name);
    throw new ConfigError(`unknown executor ${name}`, "choose docker, podman, nerdctl, container or an executor from the user config");
  }
  for (const cli of RUNTIMES) {
    if ((await run([cli, "info"], probeOptions)).code === 0) return localExecutor(cli);
  }
  const apple = await run(["container", "system", "status"], probeOptions);
  if (apple.code === 0 && appleSupportsIsolation(appleVersion(apple.stdout))) return localExecutor("container");
  throw new ExecutorError("no running local container runtime found");
}

interface ExecutorReport {
  v: 1;
  executor: string;
  status: "ready" | "unreachable" | "runtime-missing" | "image-missing";
  networkIsolated: boolean;
  runtimeVersion: string | null;
  volumeDriver: string | null;
  image: string;
  imagePresent: boolean;
  detail?: string;
}

export async function checkExecutor(executor: Executor, image: string, run: Exec): Promise<ExecutorReport> {
  const call = (args: string[]) => run(executor.command(args), probeOptions);
  const apple = executor.kind === "container";
  const runtime = await call(apple ? ["system", "status"] : ["info", "--format", "{{json .}}"]);
  const base: Omit<ExecutorReport, "status"> = { v: 1, executor: executor.name, networkIsolated: !apple, runtimeVersion: null, volumeDriver: null, image, imagePresent: false };
  const failure = (code: number) => executor.kind === "ssh" && code === 255 ? "unreachable" : "runtime-missing";
  if (runtime.code !== 0) return { ...base, status: failure(runtime.code) };
  if (apple) {
    base.runtimeVersion = appleVersion(runtime.stdout);
    base.networkIsolated = appleSupportsIsolation(base.runtimeVersion);
    if (!base.networkIsolated) return {
      ...base, status: "runtime-missing", detail: "network isolation is unsupported; upgrade Apple container to v0.6.0 or later",
    };
    base.volumeDriver = "local";
  } else {
    try {
      const info = JSON.parse(runtime.stdout);
      base.runtimeVersion = info.ServerVersion ?? info.version?.Version ?? null;
      base.volumeDriver = info.Plugins?.Volume?.join(", ") ?? info.plugins?.volume?.join(", ") ?? "local";
    } catch { return { ...base, status: "runtime-missing" }; }
  }
  const inspect = await call(["image", "inspect", image]);
  if (inspect.code === 0) return { ...base, imagePresent: true, status: "ready" };
  const missing = /no such image|image not known|image.*not found|image.*does not exist|notFound/i.test(inspect.stderr);
  return { ...base, status: missing && inspect.code !== 255 ? "image-missing" : failure(inspect.code) };
}
