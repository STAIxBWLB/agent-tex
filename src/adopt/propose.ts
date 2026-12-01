// atex adopt (issue #8), proposal: the atex.toml an existing folder needs. Adoption writes this file and nothing else.
import type { Engine } from "../config.ts";
import type { ScanReport } from "./scan.ts";

export interface Proposal { main: string; engine: Engine; latexmkrc: boolean; toml: string }

const quote = (s: string) => JSON.stringify(s);

export function propose(scan: ScanReport): Proposal | null {
  if (!scan.main) return null;
  const lines = [
    "# Written by atex adopt. Every key is optional; see the README.",
    `main = ${quote(scan.main)}`,
    `engine = ${quote(scan.engine)}  # ${scan.engineEvidence.join(", ")}`,
  ];
  if (scan.latexmkrc.length) {
    lines.push(`latexmkrc = false  # ${scan.latexmkrc.map(r => r.path).join(", ")} found and not run; true lets latexmk read it in the container`);
  }
  return { main: scan.main, engine: scan.engine, latexmkrc: false, toml: `${lines.join("\n")}\n` };
}
