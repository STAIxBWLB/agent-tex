import type { Limits } from "../config.ts";

export function containerArgv(volume: string, limits: Limits, image: string): string[] {
  return [
    "container", "run", "--rm", "-i", "--network", "none", "--read-only", "--tmpfs", "/tmp",
    "--cap-drop", "ALL", "--user", "1000:1000", "--memory", limits.memory, "--cpus", String(limits.cpus),
    "--mount", `type=volume,source=${volume},target=/work`, image, "atex-run",
  ];
}
