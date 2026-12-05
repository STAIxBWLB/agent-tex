import type { AfterBuild } from "../build.ts";

const decoder = new TextDecoder();

export function floatArtifact(files: Map<string, Uint8Array>, path: string): string | null {
  const bytes = files.get(path);
  return bytes ? decoder.decode(bytes) : null;
}

/** Use only the snapshot's TeX sources and successful PDF-tool output. */
export function floatEvidence(files: Map<string, Uint8Array>, name: string, tools: AfterBuild["result"]["tools"]) {
  const artifact = (path: string) => tools?.find(tool => tool.path === path)?.exitCode === 0 ? floatArtifact(files, path) : null;
  return { aux: floatArtifact(files, `aux/${name}.aux`), bbox: artifact(`check/${name}.bbox.html`), links: artifact(`links/${name}.json`) };
}

export function* floatSources(files: () => string[], read: (path: string) => string | null): Iterable<[string, string]> {
  for (const file of files()) {
    const source = read(file);
    if (source !== null) yield [file, source];
  }
}
