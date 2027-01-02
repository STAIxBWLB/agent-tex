// The image each atex release pins (issue #2). `digest` is the published multi-arch index digest of
// `${repo}:${tag}`; the image workflow fails when it differs from the registry.
export const IMAGE = {
  repo: "ghcr.io/staixbwlb/agent-tex",
  tag: "2026.8",
  digest: "sha256:37ca385ba2a24dbb92a2e7feed01e4cfde5b89c90a42be6d2e04a70262f45fc2",
} as const;

export type ImagePin = { repo: string; tag: string; digest: string };

// The digest is the pin; an unpinned build only names the tag it would publish.
export function imageRef(image: ImagePin = IMAGE): string {
  return image.digest ? `${image.repo}@${image.digest}` : `${image.repo}:${image.tag}`;
}
