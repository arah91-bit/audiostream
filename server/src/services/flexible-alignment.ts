import { passageSections, type PlaybackSession } from '@audiostream/shared';
import type { AbsClient } from '../clients/abs.js';
import type { EbookFile } from './ebook-files.js';
import { refinePassage } from './passage-inference.js';
import type { PassageAnchor } from './passage-map.js';

interface Window { start: number; end: number }
interface Probe { time: number; hit?: PassageAnchor }

// Chapter boundaries constrain audio sampling, never identify the text.
// Very long or unchaptered files are inspected in smaller independent windows.
function audioWindows(session: PlaybackSession): Window[] {
  const { duration, chapters, tracks } = session;
  const sections = chapters?.length ? chapters : tracks?.length
    ? tracks.map(t => ({ start: t.startOffset, end: t.startOffset + t.duration }))
    : [{ start: 0, end: duration }];
  const windows: Window[] = [];
  let previousEnd = 0;
  for (const section of sections) {
    const start = Math.max(previousEnd, section.start);
    const end = Math.min(duration, section.end);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end - start < 80) continue;
    previousEnd = end;
    const count = Math.ceil((end - start) / 1800);
    const span = (end - start) / count;
    for (let i = 0; i < count; i++) windows.push({ start: start + i * span, end: start + (i + 1) * span });
  }
  // Keep work bounded even for compilations with hundreds of short tracks.
  if (windows.length <= 60) return windows;
  return Array.from({ length: 60 }, (_, i) => windows[Math.round(i * (windows.length - 1) / 59)]);
}

function continuous(run: PassageAnchor[], hit: PassageAnchor) {
  const previous = run.at(-1);
  if (!previous) return true;
  const seconds = hit.time - previous.time;
  const rate = (hit.word - previous.word) / seconds;
  if (seconds < 18 || seconds > 300 || rate < 1 || rate > 4) return false;
  if (run.length === 1) return true;
  const average = (previous.word - run[0].word) / (previous.time - run[0].time);
  return rate >= average * .65 && rate <= average * 1.4;
}

function spokenRanges(probes: Probe[]) {
  const ranges: PassageAnchor[][] = [];
  let run: PassageAnchor[] = [];
  const finish = () => {
    if (run.length >= 3 && run.at(-1)!.time - run[0].time >= 45 && run.at(-1)!.word - run[0].word >= 60) {
      ranges.push(run);
    }
    run = [];
  };
  for (const { hit } of probes) {
    // Silence, an ambiguous transcript or an unexpected jump breaks the
    // interval. Never skip a failed probe to connect the surrounding hits.
    if (!hit || !continuous(run, hit)) finish();
    if (hit) run.push(hit);
  }
  finish();
  return ranges;
}

export async function verifyFlexibleAlignment(
  abs: AbsClient,
  settings: Readonly<Record<string, string>>,
  manifest: Awaited<ReturnType<AbsClient['getAudioManifest']>>,
  file: Pick<EbookFile, 'format' | 'chapters'>,
  signal?: AbortSignal,
): Promise<PassageAnchor[]> {
  signal?.throwIfAborted();
  const { session } = manifest;
  const { duration } = session;
  if (file.format !== 'epub' || !Number.isFinite(duration) || duration < 90 || duration > 7 * 86400) return [];
  if (!settings.absApiKey || !settings.speechUrl) throw new Error('Audio and speech connections are required for alignment.');
  let count = 0;
  for (const chapter of file.chapters) {
    for (const paragraph of chapter.paragraphs) {
      count += paragraph.match(/\S+/gu)?.length ?? 0;
      if (count > Math.min(500_000, 12 * duration)) return [];
    }
  }
  if (count < 101) return [];
  const words = passageSections(file.chapters).flatMap(s => s.paragraphs.flatMap(p => p.words));
  const ranges: PassageAnchor[][] = [];
  const plans = audioWindows(session).map(({ start, end }) => {
    const left = start + Math.min(30, (end - start) * .08);
    const right = end - Math.max(18, Math.min(30, (end - start) * .08));
    const slots = Math.max(3, Math.ceil((right - left) / 175) + 1);
    return Array.from({ length: slots }, (_, i) => left + (right - left) * i / (slots - 1));
  });
  const cache = new Map<number, Probe>();
  const limit = 160;
  let failures = 0;
  async function probe(time: number): Promise<Probe> {
    signal?.throwIfAborted();
    const previous = cache.get(time);
    if (previous) return previous;
    const result: Probe = { time };
    if (cache.size >= limit) return result;
    cache.set(time, result);
    try {
      const hit = await refinePassage(abs, settings.absApiKey, session, time, words, settings, signal);
      signal?.throwIfAborted();
      failures = 0;
      if (hit?.accuracy === 'speech' && Number.isFinite(hit.time) && Math.abs(hit.time - time) <= 2 &&
          Number.isSafeInteger(hit.word) && hit.word > 0 && hit.word < words.length - 1) {
        result.hit = { time: hit.time, word: hit.word };
      }
    } catch {
      signal?.throwIfAborted();
      if (++failures >= 5) throw new Error('Repeated audio or speech service failures during alignment.');
    }
    return result;
  }

  // Sample across the whole recording before spending time on a release
  // that may be unrelated. Reuse both hits and misses in the final ranges.
  const times = plans.flat();
  const pilots = Math.min(11, times.length);
  const matched = (time: number) => Boolean(cache.get(time)?.hit);
  for (let i = 0; i < pilots; i++) await probe(times[Math.floor((i + .5) * times.length / pilots)]);
  if (!times.some(matched)) return [];

  // Screen remaining windows before filling them in. This lets a late story
  // in a collection compete for the same budget as the opening chapters.
  for (const plan of plans) {
    if (!plan.some(matched)) await probe(plan[Math.floor(plan.length / 2)]);
  }
  const candidates = plans.filter(plan => plan.some(matched));
  const missing = candidates.flat().filter(time => !cache.has(time)).length;
  const keep = missing <= limit - cache.size ? candidates.length :
    Math.max(1, Math.floor(candidates.length * (limit - cache.size) / missing));
  const selected = Array.from({ length: keep }, (_, i) => candidates[Math.floor((i + .5) * candidates.length / keep)]);
  const sampled: Probe[][] = [];
  for (const plan of selected) {
    const probes: Probe[] = [];
    for (const time of plan) probes.push(await probe(time));
    sampled.push(probes);
  }
  for (const probes of sampled) {
    // Recover short excerpts next to an opening credit or a missed clip.
    // Interleave probes without erasing the original break in evidence.
    const extra: Probe[] = [];
    for (let i = 1; i < probes.length && cache.size < limit; i++) {
      const a = probes[i - 1], b = probes[i];
      if (b.time - a.time >= 50 && Boolean(a.hit) !== Boolean(b.hit)) extra.push(await probe((a.time + b.time) / 2));
    }
    ranges.push(...spokenRanges([...probes, ...extra].sort((a, b) => a.time - b.time)));
  }
  // A repeated passage could refer to either occurrence on the return trip.
  // Omit both conflicting intervals so either axis selects a unique range.
  return ranges.filter((run, i) => !ranges.some((other, j) => i !== j &&
    run[0].word <= other.at(-1)!.word && other[0].word <= run.at(-1)!.word))
    .flatMap((run, i) => run.map(point => ({ ...point, segment: i + 1 })));
}
