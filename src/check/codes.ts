// The closed list of atex check codes (issue #5). atex.toml [check] blocking picks the blocking ones; unknown codes are refused.
export const CHECK_CODES = [
  "undefined-reference", "undefined-citation", "duplicate-label", "page-limit", "font-not-embedded", "type3-font",
  "outside-page-box", "unknown-cite-key", "unused-bib-entry", "missing-input", "overfull-hbox", "chktex",
  // atex ares build (issue #10): a Markdown sentence that is not in the PDF text.
  "dropped-sentence",
] as const;
export type CheckCode = (typeof CHECK_CODES)[number];

export const DEFAULT_BLOCKING: readonly CheckCode[] = [
  "undefined-reference", "undefined-citation", "duplicate-label", "page-limit", "unknown-cite-key", "missing-input",
];

export interface CheckConfig {
  blocking: CheckCode[];
  /** page-limit runs only when maxPages is set. */
  maxPages?: number;
  /** Count pages up to the page of this label (read from the .aux) instead of the whole PDF. */
  bodyEndLabel?: string;
  /** overfull-hbox reports boxes wider than this many points. */
  overfullPt: number;
}

export const DEFAULT_CHECK: CheckConfig = { blocking: [...DEFAULT_BLOCKING], overfullPt: 5 };

export const isCheckCode = (value: unknown): value is CheckCode => (CHECK_CODES as readonly unknown[]).includes(value);
