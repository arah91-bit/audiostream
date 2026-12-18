import type { AudioTrack, Chapter } from '@audiostream/shared';

export interface ChapterEntry {
  chapter: Chapter;
  duration: number;
}

export interface ChapterPartGroup {
  partNumber: number | null;
  partLabel: string | null;
  chapters: ChapterEntry[];
}

export interface GroupChaptersOptions {
  tracks?: Pick<AudioTrack, 'startOffset' | 'duration'>[];
  partCount?: number;
}

const ROMAN_VALUES: Record<string, number> = {
  i: 1,
  ii: 2,
  iii: 3,
  iv: 4,
  v: 5,
  vi: 6,
  vii: 7,
  viii: 8,
  ix: 9,
  x: 10,
};

function parsePartToken(raw: string): number | null {
  const num = Number.parseInt(raw, 10);
  if (Number.isFinite(num) && String(num) === raw) return num;
  return ROMAN_VALUES[raw.toLowerCase()] ?? null;
}

function extractChapterPartNumber(title: string): number | null {
  const leading = title
    .trim()
    .match(/^(?:book\s+\d+\s*,\s*)?(?:part|pt\.?)\s+(\d+|[ivx]+)\b/i);
  if (leading) {
    return parsePartToken(leading[1]);
  }
  const paren = title.match(/\(\s*part\s+(\d+|[ivx]+)(?:\s+of\s+\d+)?\s*\)/i);
  if (paren) {
    return parsePartToken(paren[1]);
  }
  return null;
}

function extractSequenceNumber(title: string): number | null {
  const trimmed = title.trim();
  if (/^prologue\b/i.test(trimmed)) return 0;
  const match = trimmed.match(/^(?:chapter|ch\.?)\s+(\d+)\b/i);
  if (!match) return null;
  const num = Number.parseInt(match[1], 10);
  return Number.isFinite(num) ? num : null;
}

function toEntries(chapters: Chapter[]): ChapterEntry[] {
  return chapters.map((chapter) => ({
    chapter,
    duration: Math.max(0, chapter.end - chapter.start),
  }));
}

function buildContiguousGroups(
  entries: ChapterEntry[],
  partNumbers: Array<number | null>
): ChapterPartGroup[] {
  const groups: ChapterPartGroup[] = [];
  for (let i = 0; i < entries.length; i += 1) {
    const partNumber = partNumbers[i];
    const current = groups.at(-1);
    if (current && current.partNumber === partNumber) {
      current.chapters.push(entries[i]);
    } else {
      groups.push({
        partNumber,
        partLabel: partNumber !== null ? `Part ${partNumber}` : null,
        chapters: [entries[i]],
      });
    }
  }
  return groups;
}

/**
 * Groups audiobook chapters into Part sections when multi-part boundaries exist
 * via explicit chapter Part markers, multi-part audio tracks, or chapter numbering resets.
 */
export function groupChaptersByPart(
  chapters: Chapter[],
  options: GroupChaptersOptions = {}
): ChapterPartGroup[] {
  if (chapters.length === 0) return [];
  const entries = toEntries(chapters);

  // 1. Explicit Part markers in chapter titles (sticky across subsequent chapters)
  const explicitParts: Array<number | null> = [];
  const distinctExplicit = new Set<number>();
  let currentExplicitPart: number | null = null;
  for (const chapter of chapters) {
    const detected = extractChapterPartNumber(chapter.title);
    if (detected !== null) {
      currentExplicitPart = detected;
      distinctExplicit.add(detected);
    }
    explicitParts.push(currentExplicitPart);
  }
  if (distinctExplicit.size >= 2) {
    return buildContiguousGroups(entries, explicitParts);
  }

  const partCount = options.partCount ?? 1;

  // 2. Multi-part audio tracks (e.g., 1 file per GraphicAudio part)
  if (partCount > 1 && options.tracks && options.tracks.length === partCount) {
    const sortedTracks = [...options.tracks].sort(
      (a, b) => a.startOffset - b.startOffset
    );
    const trackParts = chapters.map((chapter) => {
      let matchedIndex = 0;
      for (let i = 0; i < sortedTracks.length; i += 1) {
        if (chapter.start >= sortedTracks[i].startOffset - 0.5) {
          matchedIndex = i;
        }
      }
      return matchedIndex + 1;
    });
    if (new Set(trackParts).size >= 2) {
      return buildContiguousGroups(entries, trackParts);
    }
  }

  // 3. Chapter numbering resets across multi-part editions (e.g. Chapter 1..N, Chapter 1..M)
  if (partCount > 1) {
    let partNum = 1;
    let lastSeq: number | null = null;
    const resetParts: number[] = [];
    for (const chapter of chapters) {
      const seq = extractSequenceNumber(chapter.title);
      if (seq !== null) {
        if (lastSeq !== null && seq <= lastSeq) {
          partNum += 1;
        }
        lastSeq = seq;
      }
      resetParts.push(partNum);
    }
    if (partNum >= 2) {
      return buildContiguousGroups(entries, resetParts);
    }
  }

  return [{ partNumber: null, partLabel: null, chapters: entries }];
}
