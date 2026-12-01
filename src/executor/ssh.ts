import type { Exec } from "../env.ts";

// OpenSSH passes its remote command through the login shell.
const quote = (arg: string) => "'" + arg.replaceAll("'", "'\\''") + "'";

export function sshArgv(alias: string, command: string[]): string[] {
  return ["ssh", "-o", "BatchMode=yes", "-o", "ClearAllForwardings=yes", "-T", "--", alias, command.map(quote).join(" ")];
}

export async function sshAccount(alias: string, run: Exec): Promise<string | null> {
  const result = await run(sshArgv(alias, ["id", "-un"]), { timeoutMs: 20_000 });
  const account = result.stdout.trim();
  return result.code === 0 && account && !account.includes("\n") ? account : null;
}
