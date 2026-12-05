// The closed list of atex check codes (issue #5). atex.toml [check] blocking picks the blocking ones; unknown codes are refused.
export const CHECK_CODES = [
  "undefined-reference", "undefined-citation", "duplicate-label", "page-limit", "font-not-embedded", "type3-font",
  "outside-page-box", "unknown-cite-key", "unused-bib-entry", "missing-input", "overfull-hbox", "chktex", "frame-count", "dense-frame",
  // Venue rules (issue #14): they run only when atex.toml has a [venue] table.
  "identity-string", "identity-unset", "pdf-author-metadata", "acknowledgments-present", "identifying-link", "page-size",
  "layout-override", "locked-file-modified",
  // atex ares build (issue #10): a Markdown sentence that is not in the PDF text.
  "dropped-sentence",
  "float-unreferenced", "float-far-from-reference", "float-after-body", "float-only-page", "expected-float-missing",
] as const;
export type CheckCode = (typeof CHECK_CODES)[number];

export const DEFAULT_BLOCKING: readonly CheckCode[] = [
  "undefined-reference", "undefined-citation", "duplicate-label", "page-limit", "unknown-cite-key", "missing-input", "frame-count", "expected-float-missing",
];

export interface CheckConfig {
  blocking: CheckCode[];
  /** page-limit runs only when maxPages is set. */
  maxPages?: number;
  /** Count pages up to the page of this label (read from the .aux) instead of the whole PDF. */
  bodyEndLabel?: string;
  /** overfull-hbox reports boxes wider than this many points. */
  overfullPt: number;
  venue?: VenueConfig;
}

export interface VenueConfig {
  anonymous: boolean;
  /** Strings that identify the authors; project only, never printed. */
  identity: string[];
  allowHosts: string[];
  pageSize?: "letter" | "a4";
  layoutLock: boolean;
  lockedFiles: string[];
  /** SHA-256 (hex) of each locked file as the template shipped it, recorded by atex new. */
  lockedSha256: Record<string, string>;
}

/** Blocking defaults that a [venue] table adds when [check] blocking is not set (issue #14). */
export function venueBlocking(venue: VenueConfig): CheckCode[] {
  const out: CheckCode[] = [];
  if (venue.anonymous) out.push("identity-string", "pdf-author-metadata");
  if (venue.pageSize) out.push("page-size");
  if (venue.layoutLock) out.push("layout-override", "locked-file-modified");
  return out;
}

export const DEFAULT_CHECK: CheckConfig = { blocking: [...DEFAULT_BLOCKING], overfullPt: 5 };

export const isCheckCode = (value: unknown): value is CheckCode => (CHECK_CODES as readonly unknown[]).includes(value);
