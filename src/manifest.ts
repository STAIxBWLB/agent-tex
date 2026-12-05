// atex manifest (issue #9): what this install is, for discovery. Reads no project and starts no runtime.
import { IMAGE, imageRef } from "./image.ts";
import { TOOLS } from "./mcp-tools.ts";
import { commandList } from "./output.ts";
import { SKILL_NAME } from "./setup.ts";
import { version } from "../package.json";

/** Versions of the formats other tools read: atex.toml, the container stream protocol and the build receipt. */
export const FORMATS = { atexConfig: 1, atexProtocol: 1, atexReceipt: 1 } as const;

export interface Manifest {
  v: 1;
  name: "atex";
  version: string;
  commands: { name: string; usage: string }[];
  formats: typeof FORMATS;
  image: { ref: string; repo: string; tag: string; digest: string };
  mcp: { server: "atex"; tools: { name: string; readOnly: boolean }[] };
  /** Issues #12, #49: package-relative skill folders, the agent-suite tool manifest shape; their version is `version`. */
  skills: string[];
}

export function manifest(): Manifest {
  return {
    v: 1, name: "atex", version, commands: commandList(), formats: { ...FORMATS },
    image: { ref: imageRef(), ...IMAGE },
    mcp: { server: "atex", tools: TOOLS.map(tool => ({ name: tool.name, readOnly: tool.annotations.readOnlyHint })) },
    skills: [`skills/${SKILL_NAME}`],
  };
}
