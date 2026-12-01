/** Frame is an ordinal in this PDF, independent of Beamer’s printed counter. */
export interface FrameRange { frame: number; first: number; last: number }

const entry = /^\\headcommand\s*\{\s*\\beamer@framepages\s*\{([0-9]{1,15})\}\s*\{([0-9]{1,15})\}\s*\}\s*$/gm;

/** Accept an ordered, non-overlapping map only. Page gaps are possible with explicit non-frame pages. */
export function parseFrameMap(nav: string, pageCount?: number): FrameRange[] {
  const ranges: FrameRange[] = [];
  for (const match of nav.matchAll(entry)) {
    const first = Number(match[1]);
    const last = Number(match[2]);
    if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last) ||
        first <= (ranges.at(-1)?.last ?? 0) || last < first || (pageCount !== undefined && last > pageCount)) return [];
    ranges.push({ frame: ranges.length + 1, first, last });
  }
  return ranges;
}

export function frameForPage(frames: readonly FrameRange[], page: number): number | null {
  let low = 0;
  let high = frames.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    const frame = frames[middle]!;
    if (page < frame.first) high = middle;
    else if (page > frame.last) low = middle + 1;
    else return frame.frame;
  }
  return null;
}

export function readFrameMap(files: Map<string, Uint8Array>, jobname: string, pageCount?: number): FrameRange[] {
  const nav = files.get(`nav/${jobname}.nav`);
  return nav ? parseFrameMap(new TextDecoder().decode(nav), pageCount) : [];
}
