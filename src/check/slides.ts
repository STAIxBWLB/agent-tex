import type { FrameRange } from "../beamer/framemap.ts";
import type { CheckCode } from "./codes.ts";

export interface SlideChecks { maxFrames?: number; denseChars: number }
export const DEFAULT_DENSE_CHARS = 600;

export function slideFindings(frames: readonly FrameRange[], pageText: string | null, limits: SlideChecks) {
  const findings: { code: CheckCode; page: number | null; message: string }[] = [];
  if (limits.maxFrames !== undefined && frames.length > limits.maxFrames) {
    findings.push({ code: "frame-count", page: null, message: `deck has ${frames.length} frames, over maxFrames ${limits.maxFrames}` });
  }
  if (pageText !== null) {
    const pages = pageText.split("\f");
    for (const [index, text] of pages.entries()) {
      let count = 0;
      for (const char of text) if (!/\s/u.test(char)) count++;
      if (count > limits.denseChars) {
        findings.push({ code: "dense-frame", page: index + 1, message: `page has ${count} extracted characters, over denseChars ${limits.denseChars}` });
      }
    }
  }
  return findings;
}
