import { expect, test } from "bun:test";
import { frameForPage, parseFrameMap } from "../src/beamer/framemap.ts";
import { slideFindings } from "../src/check/slides.ts";
import { loadConfig } from "../src/config.ts";
import { ProtocolError, readOutput, sha256, tar, type Job } from "../src/protocol.ts";
import { env, project } from "./helpers.ts";

const nav = String.raw`\headcommand {\beamer@framepages {1}{2}}
\headcommand {\beamer@framepages {3}{3}}
`;
const ranges = [{ frame: 1, first: 1, last: 2 }, { frame: 2, first: 3, last: 3 }];
const enc = new TextEncoder();

test("Beamer nav maps overlay ranges and rejects overlapping or out-of-PDF ranges", () => {
  expect(parseFrameMap(nav, 3)).toEqual(ranges);
  expect(parseFrameMap(nav, 2)).toEqual([]);
  expect(parseFrameMap(nav.replace("{3}{3}", "{2}{3}"), 3)).toEqual([]);
  expect(frameForPage(ranges, 2)).toBe(1);
  expect(frameForPage(ranges, 3)).toBe(2);
  expect(frameForPage(ranges, 4)).toBeNull();
});

test("Beamer preset names augment class options without changing paper variants", () => {
  const toml = ['[[variants]]', 'name = "handout"', 'classOptions = ["professionalfonts"]',
    '[[variants]]', 'name = "notes"', '[[variants]]', 'name = "notes-only"', '[[variants]]', 'name = "custom"'].join("\n");
  for (const cls of ["beamer", "article"]) {
    const cwd = project({ "deck.tex": `\\documentclass{${cls}}\n`, "atex.toml": toml });
    const cfg = loadConfig({ cwd, env: env(cwd) });
    expect(cfg.variants.map(v => v.name)).toEqual(["handout", "notes", "notes-only", "custom"]);
    expect(cfg.variants[0]?.classOptions).toEqual(cls === "beamer" ? ["handout", "professionalfonts"] : ["professionalfonts"]);
    expect(cfg.variants[1]?.beamerNotes).toBe(cls === "beamer" ? "second-screen" : undefined);
    expect(cfg.variants[2]?.beamerNotes).toBe(cls === "beamer" ? "only" : undefined);
  }
});

test("slide checks use frame count and non-whitespace characters per page", () => {
  expect(slideFindings(ranges, "a\fb c\fde f\f", { maxFrames: 1, denseChars: 2 })).toEqual([
    expect.objectContaining({ code: "frame-count", page: null }),
    expect.objectContaining({ code: "dense-frame", page: 3 }),
  ]);
});

test("sparse render tar validates its PNG pages against the requested frame's nav range", async () => {
  const job: Job = {
    v: 1, main: "deck.tex", engine: "pdflatex", variants: [], dateEpoch: 0, shellEscape: "restricted",
    latexmkrc: false, fresh: false, beamer: true, render: { first: 1, last: 3, dpi: 200, sheet: false, frames: [2] },
  };
  const pdf = enc.encode("%PDF-1.4 fixture");
  const result = enc.encode(JSON.stringify({
    v: 1, status: "ok", steps: [{ name: "latexmk", seconds: 1, exitCode: 0, upToDate: false }],
    outputs: [{ variant: "default", path: "out/deck.pdf", sha256: await sha256(pdf), pages: 3 }], omitted: [],
  }));
  const reply = (page: number) => tar([
    ["result.json", result], ["out/deck.pdf", pdf], ["nav/deck.nav", enc.encode(nav)], [`render/deck-${page}.png`, enc.encode("png")],
  ]);
  expect((await readOutput(reply(3), job)).files.has("render/deck-3.png")).toBe(true);
  await expect(readOutput(reply(1), job)).rejects.toBeInstanceOf(ProtocolError);
});
