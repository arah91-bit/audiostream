// EPUB offsets count whitespace-delimited words. PDF offsets count pages from zero.
export type Passage = { title: string; start: number; end: number };
export type ResumePoint = {
  offset: number;
  total: number;
  changedAt: number;
  chapter?: Passage;
  pageWord?: { index: number; count: number };
};
export type ReadingProgress = {
  reading: ResumePoint | null;
  audio?: ResumePoint & { itemId: string; lastUpdate: number };
  alignment?: PassageAlignment;
};

// Cues address half-open intervals in EPUB words and global playback seconds.
export type PassageCue = { word: number; endWord: number; start: number; end: number };
export type PassageAlignment = {
  revision: string;
  audioRevision: string;
  itemId: string;
  duration: number;
  words: number;
  cues: PassageCue[];
};

function findCue({ cues }: PassageAlignment, position: number, byTime: boolean) {
  let lo = 0;
  let hi = cues.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    const cue = cues[mid];
    if (position < (byTime ? cue.start : cue.word)) hi = mid;
    else if (position >= (byTime ? cue.end : cue.endWord)) lo = mid + 1;
    else return cue;
  }
}

export function cueAtTime(alignment: PassageAlignment, seconds: number) {
  if (Number.isFinite(seconds)) return findCue(alignment, seconds, true);
}

export function cueAtWord(alignment: PassageAlignment, word: number) {
  if (Number.isSafeInteger(word)) return findCue(alignment, word, false);
}

export function readingToAudio(source: ResumePoint, duration: number, chapters: Passage[], alignment?: PassageAlignment) {
  if (alignment?.words === source.total && alignment.duration === duration) {
    const cue = cueAtWord(alignment, source.offset);
    if (cue) return cue.start;
  }
  return projectPoint(source, duration, chapters);
}

function label(title: string) {
  return title.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()
    .replace(/^chapter 0+(?=\d)/, 'chapter ');
}

export function pointAt(offset: number, total: number, changedAt: number, chapters: Passage[]): ResumePoint {
  const chapter = chapters.find((c) => c.start <= offset && offset < c.end);
  return { offset, total, changedAt, ...(chapter ? { chapter } : {}) };
}

export function projectPoint(source: ResumePoint, duration: number, chapters: Passage[]): number | undefined {
  if (!(duration > 0 && source.total > 0 && source.offset >= 0 && source.offset <= source.total) ||
      !Number.isFinite(duration + source.total)) return;
  const from = source.chapter;
  if (from && from.start <= source.offset && source.offset < from.end && label(from.title)) {
    const matches = chapters.filter((c) => c.start >= 0 && c.end > c.start && c.end <= duration &&
      label(c.title) === label(from.title));
    if (matches.length === 1) {
      const to = matches[0];
      return to.start + (source.offset - from.start) / (from.end - from.start) * (to.end - to.start);
    }
  }
  const fraction = source.pageWord ? source.pageWord.index / source.pageWord.count : 0;
  return (source.offset + fraction) / source.total * duration;
}
