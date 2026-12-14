import { hash } from 'node:crypto';
import { passageSections, type EbookChapter, type PlaybackSession } from '@audiostream/shared';
import { normalizeKey } from './grouping.js';

export interface PassageAnchor { time: number; word: number; segment?: number }
type Axis = 'word' | 'time';

export function recordingRevision(session: PlaybackSession, sizes: (number | undefined)[]) {
  return hash('sha256', JSON.stringify([session.duration, session.tracks.map((track, i) =>
    [track.ino, track.startOffset, track.duration, sizes[i]])]));
}

export function coarseAnchors(chapters: EbookChapter[], session: PlaybackSession, lastWord: number) {
  const points: PassageAnchor[] = [{ time: 0, word: 0 }];
  const titleKey = (title: string) => normalizeKey(title.replace(/^\s*(?:chapter\s+)?\d+[.\s:—-]+/i, ''));
  const sections = passageSections(chapters);
  for (const chapter of session.chapters) {
    const key = titleKey(chapter.title);
    const matches = key.length >= 3 ? sections.filter((section) => titleKey(section.title) === key) : [];
    const previous = points.at(-1)!;
    if (matches.length === 1 && matches[0].start > previous.word && chapter.start > previous.time &&
        chapter.start < session.duration && matches[0].start < lastWord) {
      points.push({ time: chapter.start, word: matches[0].start });
    }
  }
  points.push({ time: session.duration, word: lastWord });
  return points;
}

// Segment IDs partition an absolute recording timeline. Text may appear in a
// different order across segments but must increase inside each one.
export function passageRange(points: PassageAnchor[], value: number, from: Axis): PassageAnchor[] | undefined {
  if (!Number.isFinite(value) || !points.length) return;
  const segmented = points[0].segment !== undefined;
  const ranges: PassageAnchor[][] = [];
  const seen = new Set<number>();
  let previous: PassageAnchor | undefined;
  for (const point of points) {
    if (!Number.isFinite(point.time) || point.time < 0 || !Number.isSafeInteger(point.word) || point.word < 0 ||
        (previous && point.time <= previous.time) || (point.segment !== undefined) !== segmented) return;
    if (!previous || point.segment !== previous.segment) {
      if (point.segment !== undefined) {
        if (!Number.isSafeInteger(point.segment) || point.segment < 1 || seen.has(point.segment)) return;
        seen.add(point.segment);
      }
      ranges.push([]);
    } else if (point.word <= previous.word) return;
    ranges.at(-1)!.push(point);
    previous = point;
  }
  const range = ranges.find(r => r[0][from] <= value && value <= r.at(-1)![from]);
  if (!range || range.length < (segmented ? 3 : 2)) return;
  if (ranges.some(r => r !== range && r[0].word <= range.at(-1)!.word && range[0].word <= r.at(-1)!.word)) return;
  return range;
}

export function projectPassage(points: PassageAnchor[], value: number, from: Axis): number | null {
  const range = passageRange(points, value, from);
  if (!range) return null;
  const to = from === 'time' ? 'word' : 'time';
  const upper = range.findIndex((point) => point[from] > value);
  if (upper < 0) return range.at(-1)![to];
  const a = range[upper - 1], b = range[upper];
  return a[to] + (value - a[from]) / (b[from] - a[from]) * (b[to] - a[to]);
}

export const project = projectPassage;

function tokens(text: string) {
  return text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
}

/** Requires several agreeing uncommon phrases in a short, correctly ordered transcript. */
export function passageCandidates(words: string[], transcript: string) {
  const spoken = tokens(transcript).slice(0, 120);
  if (spoken.length < 10) return [];
  const phrases = new Map<string, number[]>();
  for (let i = 0; i + 4 < spoken.length; i++) {
    const phrase = spoken.slice(i, i + 5).join(' ');
    const offsets = phrases.get(phrase) ?? [];
    offsets.push(i);
    phrases.set(phrase, offsets);
  }
  const ebook: string[] = [];
  const offsets: number[] = [];
  for (let i = 0; i < words.length; i++) {
    for (const token of tokens(words[i])) {
      ebook.push(token);
      offsets.push(i);
    }
  }
  const matches = new Map<string, number[]>();
  for (let i = 0; i + 4 < ebook.length; i++) {
    const phrase = ebook.slice(i, i + 5).join(' ');
    if (!phrases.has(phrase)) continue;
    const found = matches.get(phrase) ?? [];
    if (found.length <= 8) found.push(i);
    matches.set(phrase, found);
  }
  const votes = new Map<number, number>();
  for (const [phrase, found] of matches) {
    if (found.length > 8) continue;
    for (const hit of found) {
      for (const i of phrases.get(phrase)!) {
        const start = Math.max(0, hit - i);
        votes.set(start, (votes.get(start) ?? 0) + 1);
      }
    }
  }
  const best: { word: number; votes: number; text: string; start: number }[] = [];
  for (const [start, count] of [...votes.entries()].sort((a, b) => b[1] - a[1])) {
    if (best.some((match) => Math.abs(match.start - start) < 30)) continue;
    const nearby = [...votes].filter(([pos]) => Math.abs(pos - start) <= 3).reduce((sum, [, score]) => sum + score, 0);
    if (count < 2 || nearby < Math.max(4, spoken.length * .12)) continue;
    best.push({ word: offsets[start], votes: nearby, text: ebook.slice(start, start + spoken.length).join(' '), start });
    if (best.length === 2) break;
  }
  return best.sort((a, b) => b.votes - a.votes);
}

// On a partial recording the first or last words in the EPUB need not be
// narrated. Keep projection within the spoken range instead of jumping to
// the end of the ebook after the final confirmed passage.
export function withAudioEndpoints(anchors: PassageAnchor[], duration: number, lastWord: number) {
  if (anchors.some(a => a.segment !== undefined)) {
    return anchors.some(a => a.time > duration || a.word > lastWord) ? [] : anchors;
  }
  const first = anchors[0], last = anchors.at(-1);
  let start = 0, end = lastWord;
  if (first && last && anchors.length >= 5 && last.time > first.time) {
    const rate = (last.word - first.word) / (last.time - first.time);
    if (rate > 0 && rate * duration < lastWord * .8) {
      start = Math.max(0, Math.round(first.word - rate * first.time));
      end = Math.min(lastWord, Math.round(last.word + rate * (duration - last.time)));
    }
  }
  return [{ time: 0, word: start }, ...anchors, { time: duration, word: end }];
}

// A long chapter can drift several minutes between verified speech points.
// Keep the usual two-minute guard unless a second clip, inside the same
// pair of spoken anchors, independently locates the requested passage.
export async function refineAudioTime(
  anchors: PassageAnchor[], word: number, match: PassageAnchor,
  confirm?: (time: number) => Promise<PassageAnchor | null>,
) {
  const range = passageRange(anchors, word, 'word');
  if (!range) return;
  const projected = project(range, word, 'word');
  if (projected === null) return;
  const estimate = (hit: PassageAnchor) => {
    const mapped = project(range, hit.word, 'word');
    if (mapped === null || project(range, hit.time, 'time') === null) return;
    const time = hit.time + projected - mapped;
    if (project(range, time, 'time') !== null) return time;
  };
  const first = estimate(match);
  if (first === undefined) return;
  const drift = Math.abs(first - projected);
  if (drift <= 120) return first;
  if (!confirm || drift > 900) return;
  const upper = range.findIndex(a => a.word > word);
  const margin = range[0].segment === undefined ? 1 : 0;
  if (upper < 1 + margin || upper >= range.length - margin) return;
  const left = range[upper - 1], right = range[upper];
  const inside = (hit: PassageAnchor) => hit.word > left.word && hit.word < right.word &&
    hit.time > left.time && hit.time < right.time;
  if (!inside(match) || first < left.time + 2 || first > right.time - 15) return;
  const check = await confirm(first);
  if (!check || !inside(check) || Math.abs(first - check.time) > 2) return;
  const rate = (match.word - check.word) / (match.time - check.time);
  const second = estimate(check);
  if (second !== undefined && rate >= 1 && rate <= 4 && Math.abs(second - first) <= 60 &&
      second > left.time && second < right.time) return second;
}
