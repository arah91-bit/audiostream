import { hash } from 'node:crypto';
import type { CatalogBook, EbookChapter, PlaybackSession } from '@audiostream/shared';
import { normalizeKey } from './grouping.js';

export interface AudioPart {
  title: string;
  number: number;
  artist?: string;
  start: number;
  end: number;
}

// Only named chapter boundaries can split a track. A filename ending in
// "Part 2" or "Chapter 2" normally continues the same book.
export function audioParts(session: PlaybackSession, paths: (string | undefined)[] = []): AudioPart[] {
  const { duration, chapters = [], tracks = [] } = session;
  if (!Number.isFinite(duration) || duration <= 0) return [];
  const parts: AudioPart[] = [];
  const add = (number: number, title: string, time: number) => {
    const prev = parts.at(-1);
    if (!Number.isFinite(time) || time < 0 || time >= duration || title.length < 2 || title.length > 200 ||
        !Number.isSafeInteger(number) || number < 1 || (prev && (number <= prev.number || time <= prev.start)))
      return false;
    if (prev) prev.end = time;
    parts.push({ number, title, start: time, end: duration });
    return true;
  };
  for (const ch of chapters) {
    const m = /^(?:book|volume|novel)\s+(\d{1,3})\s*[:–—-]\s*(.+)$/i.exec(ch.title);
    if (!m) continue;
    const n = Number(m[1]);
    const title = m[2].replace(/:\s*(?:chapter\b.*|prologue|epilogue|introduction)$/i,'').trim();
    const previous = parts.at(-1);
    if (previous?.number === n && (title === previous.title || title.startsWith(previous.title + ':'))) continue;
    if (!add(n, title, ch.start)) return [];
  }
  if (!parts.length && tracks.length >= 2 && paths.length === tracks.length &&
      /\b(?:collection|anthology|omnibus|box set|introductions|books \d+[-–]\d+)\b/i.test(session.title)) {
    for (const [i, path] of paths.entries()) {
      const track = /^(\d{1,3})[ ._-]+(.{2,200})\.(?:m4b|mp3|m4a)$/i.exec(path?.split(/[\\/]/).at(-1) ?? '');
      if (!track || /^(?:track|chapter|part|cd)\b/i.test(track[2]) ||
          !add(Number(track[1]), track[2], tracks[i].startOffset)) return [];
    }
  }
  if (parts.length < 2 || parts.some(p => p.end - p.start < 90) ||
      new Set(parts.map(p => normalizeKey(p.title))).size !== parts.length) return [];
  return parts;
}

export function partBook(book: CatalogBook, part: AudioPart): CatalogBook {
  const series = book.series?.[0]?.title ?? book.title.split(/\s+(?:collection|box set|books)\b/i)[0];
  const edition = { ...book.defaultEdition, minutes: (part.end - part.start) / 60, title: part.title };
  return { ...book, title: part.title, subtitle: null, series: [{ title: series, seq: String(part.number) }],
    defaultEdition: edition, editions: [edition] };
}

export function volumeId(parent: string, number: number) {
  return 'volume::' + hash('sha256', JSON.stringify([parent, number]));
}

// The speech sampler resolves the original audio track by inode and computes
// a seek relative to its start offset. A negative start is intentional when
// the book begins inside a single long track.
export function sliceRecording(session: PlaybackSession, part: AudioPart): PlaybackSession {
  return { ...session, title: part.title, duration: part.end - part.start, currentTime: 0,
    tracks: session.tracks.filter(t => t.startOffset < part.end && t.startOffset + t.duration > part.start)
      .map(t => ({ ...t, startOffset: t.startOffset - part.start })),
    chapters: session.chapters.filter(c => c.start >= part.start && c.start < part.end)
      .map(c => ({ ...c, start: c.start - part.start, end: Math.min(c.end, part.end) - part.start })) };
}

function namedPart(chapter: EbookChapter) {
  const label = chapter.epub?.label || chapter.title;
  if (!/^(?:part|book|volume)\s+(?:\d{1,3}|[ivxlcdm]+)$/i.test(label?.trim())) return;
  const headings = chapter.paragraphs.slice(0, 5);
  if (normalizeKey(headings[0] ?? '') === normalizeKey(label)) headings.shift();
  if (!headings.length || headings.some(h => h.length > 180)) return;
  return normalizeKey(headings.join(' '));
}

// An exact heading and explicit sibling boundary are required. Never slice
// the text on a passing reference to a story inside a prose paragraph.
export function partParagraphs(chapters: EbookChapter[], title: string) {
  const key = normalizeKey(title);
  if (key.length < 4) return;
  const headings = chapters.map(namedPart);
  const first = headings.indexOf(key);
  if (first < 0 || first !== headings.lastIndexOf(key)) return;
  const end = chapters.findIndex((c, i) => i > first &&
    /^(?:part|book|volume)\s+(?:\d{1,3}|[ivxlcdm]+)$/i.test((c.epub?.label || c.title)?.trim()));
  if (end < 0 && !headings.slice(0, first).some(Boolean)) return;
  return chapters.slice(first, end < 0 ? undefined : end).flatMap(c => c.paragraphs);
}
