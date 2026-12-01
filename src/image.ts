// The image each atex release pins (issue #2). `digest` is the published multi-arch index digest of
// `${repo}:${tag}`; the image workflow fails when it differs from the registry.
export const IMAGE = {
  repo: "ghcr.io/staixbwlb/agent-tex",
  tag: "2026.4",
  digest: "sha256:6e0be49558de1d9107a0c08eb0a2eeded6efd9204f18cad7da9fc67d6af45147",
} as const;

export type ImagePin = { repo: string; tag: string; digest: string };

// The digest is the pin; an unpinned build only names the tag it would publish.
export function imageRef(image: ImagePin = IMAGE): string {
  return image.digest ? `${image.repo}@${image.digest}` : `${image.repo}:${image.tag}`;
}
