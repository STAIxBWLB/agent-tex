// The arXiv target of atex pack (issue #11). Read on 2026-12-05 from https://info.arxiv.org/help/submit_tex.html and
// https://info.arxiv.org/help/faq/texlive.html; the service may change them before this table does.
export const ARXIV = {
  name: "arxiv",
  read: "2026-12-05",
  /** TeX Live years arXiv offers, the default first. */
  texLive: [2025, 2023],
  /** biblatex .bbl format versions each year accepts. */
  bblFormats: { 2025: ["3.3"], 2023: ["3.2", "3.3"] } as Record<number, string[]>,
  /** arXiv runs no shell escape: these packages need it, or a cache made with the same TeX Live year. */
  shellEscapePackages: ["minted", "pythontex", "svg", "gnuplottex", "auto-pst-pdf", "pstool"],
} as const;

export type Target = typeof ARXIV;
export const TARGETS: ReadonlyMap<string, Target> = new Map([[ARXIV.name, ARXIV]]);
