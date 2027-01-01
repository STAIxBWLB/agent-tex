/** Whether this process is the executable `bun compile` builds, whose modules live under the embedded root (issue #60). */
export function compiledBuild(): boolean {
  return import.meta.dir.startsWith("/$bunfs/");
}

/** The skill link a compiled build refuses: its skill tree is inside the executable, where no link can point.
 *  Unlike every other refusal it neither blocks nor stops an apply, so the MCP entry is still written. */
export const COMPILED_REFUSAL = "compiled-build";
