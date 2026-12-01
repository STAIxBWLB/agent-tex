// The synthetic ares study (issue #10) copied to a throwaway directory, optionally edited and "rebuilt" by rewriting the ledger hashes the way ares paper build would.
import { cpSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { sha256 } from "../src/ares/inputs.ts";

export const STUDY = join(import.meta.dir, "fixtures", "ares", "study");

export function aresStudy(built?: (manuscript: string) => string): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "atex-ares-")));
  cpSync(STUDY, root, { recursive: true });
  if (built) {
    const file = join(root, "paper", "build", "manuscript.md");
    writeFileSync(file, built(readFileSync(file, "utf8")));
    const ledger = join(root, "ledger.jsonl");
    const lines = readFileSync(ledger, "utf8").trimEnd().split("\n").map(l => JSON.parse(l));
    lines.at(-1).data.manuscriptSha256 = sha256(readFileSync(file));
    writeFileSync(ledger, lines.map(l => JSON.stringify(l)).join("\n") + "\n");
  }
  return root;
}

/** Every file under dir with its SHA-256, to prove a command wrote nothing there. */
export function tree(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p); else out[relative(dir, p)] = sha256(readFileSync(p));
    }
  };
  walk(dir);
  return out;
}
