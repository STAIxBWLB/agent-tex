// The image each atex release pins (issue #2). `digest` is the published multi-arch index digest of
// `${repo}:${tag}`; the image workflow fails when it differs from the registry.
export const IMAGE = {
  repo: "ghcr.io/staixbwlb/agent-tex",
  tag: "2026.7",
  digest: "sha256:e5a282858f858da61ef526792bcd21c5ec2e9e94b935c363692e592f451ea072",
} as const;

export type ImagePin = { repo: string; tag: string; digest: string };

// The digest is the pin; an unpinned build only names the tag it would publish.
export function imageRef(image: ImagePin = IMAGE): string {
  return image.digest ? `${image.repo}@${image.digest}` : `${image.repo}:${image.tag}`;
}
