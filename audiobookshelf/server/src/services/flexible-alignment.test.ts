import { beforeEach, expect, it, vi } from 'vitest';
import type { AbsClient } from '../clients/abs.js';
import { verifyFlexibleAlignment } from './ebook-alignment.js';
import { refinePassage } from './passage-inference.js';
import { projectPassage, withAudioEndpoints } from './passage-map.js';

vi.mock('./passage-inference.js', () => ({ refinePassage: vi.fn() }));

const abs = {} as AbsClient;
const settings = { absApiKey: 'listener', speechUrl: 'http://speech.test' };
const file = { format: 'epub' as const, chapters: [{ title: 'Book', paragraphs: ['word '.repeat(3600)] }] };
const refine = vi.mocked(refinePassage);
const manifest = (duration: number, sections: number) => ({ session: {
  duration,
  tracks: [{ startOffset: 0, duration }],
  chapters: Array.from({ length: sections }, (_, i) => ({
    title: 'Book', start: i * duration / sections, end: (i + 1) * duration / sections,
  })),
} }) as Awaited<ReturnType<AbsClient['getAudioManifest']>>;
const run = (duration = 1200, sections = 3) =>
  verifyFlexibleAlignment(abs, settings, manifest(duration, sections), file);
const point = (time: number, word: number) => ({ time, word: Math.round(word), accuracy: 'speech' as const });
beforeEach(() => { refine.mockReset(); });

it('locates disjoint reordered chapters by speech, retaining absolute recording times and EPUB offsets', async () => {
  refine.mockImplementation(async (_abs, _token, _session, time) =>
    time < 400 ? point(time, 2000 + 2 * time) : time >= 800 ? point(time, 2 * (time - 800)) : null);
  const anchors = await run();
  const points = withAudioEndpoints(anchors, 1200, 3599);
  expect(points).toEqual(anchors);
  expect(new Set(anchors.map(a => a.segment))).toEqual(new Set([1, 2]));
  expect(projectPassage(points, 200, 'time')).toBe(2400);
  expect(projectPassage(points, 400, 'word')).toBe(1000);
  expect(projectPassage(points, 500, 'time')).toBeNull();
  expect(projectPassage(points, 1000, 'word')).toBeNull();
  for (const { word, time } of anchors) {
    expect(projectPassage(points, word, 'word')).toBe(time);
    expect(projectPassage(points, time, 'time')).toBe(word);
  }
});

it('keeps uncovered gaps within an unchaptered recording even when both ends use the same word rate', async () => {
  refine.mockImplementation(async (_a, _t, _s, time) => time > 560 && time < 980 ? null : point(time, 2 * time));
  const anchors = await run(1500, 0);
  expect(projectPassage(anchors, 200, 'time')).toBeCloseTo(400, 0);
  expect(projectPassage(anchors, 800, 'time')).toBeNull();
  expect(projectPassage(anchors, 2700, 'word')).toBeCloseTo(1350, 0);
  expect(projectPassage(anchors, 1, 'time')).toBeNull();
  expect(projectPassage(anchors, 3300, 'word')).toBeNull();
});

it('retains a single verified spoken range without stretching it over a larger recording', async () => {
  refine.mockImplementation(async (_a, _t, _s, time) => time >= 400 && time < 800 ? point(time, 2 * time) : null);
  const anchors = await run();
  expect(anchors.length).toBeGreaterThanOrEqual(3);
  expect(anchors.every(a => a.segment === 1 && a.time >= 400 && a.time < 800)).toBe(true);
  expect(projectPassage(anchors, 400, 'time')).toBeNull();
  expect(projectPassage(anchors, 1200, 'word')).toBe(600);
});

it('rejects repeated text ranges, model-only guesses and implausible narration', async () => {
  refine.mockImplementation(async (_a, _t, _s, time) => point(time, (time % 400) * 2));
  expect(await run()).toEqual([]);
  refine.mockImplementation(async (_a, _t, _s, time) => ({ ...point(time, time * 2), accuracy: 'model' }));
  expect(await run()).toEqual([]);
  refine.mockImplementation(async (_a, _t, _s, time) => point(time, time * .2));
  expect(await run()).toEqual([]);
  refine.mockImplementation(async (_a, _t, _s, time) => point(time, 3000 - time));
  expect(await run()).toEqual([]);
});

it('quickly rejects an unrelated release after checking widely distributed windows', async () => {
  refine.mockResolvedValue(null);
  expect(await run(80_000, 300)).toEqual([]);
  const probes = refine.mock.calls.map(call => call[3]);
  expect(probes).toHaveLength(11);
  expect(Math.max(...probes) - Math.min(...probes)).toBeGreaterThan(65_000);
});

it('detects a late partial reading and never retranscribes a pilot', async () => {
  refine.mockImplementation(async (_a, _t, _s, time) => time > 36_000 ? point(time, (time - 36_000) * 1.5) : null);
  const anchors = await run(38_000, 50);
  expect(anchors.length).toBeGreaterThanOrEqual(3);
  expect(anchors.every(a => a.time > 36_000)).toBe(true);
  const probes = refine.mock.calls.map(call => call[3]);
  expect(new Set(probes).size).toBe(probes.length);
  expect(probes.length).toBeLessThan(100);
});

it('bounds work on long chaptered readings, honors cancellation and reports unavailable inference', async () => {
  refine.mockImplementation(async (_a, _t, _s, time) => point(time, 2 * (time % 1000)));
  await run(60_000, 60);
  expect(refine.mock.calls.length).toBeLessThanOrEqual(160);
  refine.mockClear();
  await expect(verifyFlexibleAlignment(abs, settings, manifest(1200, 3), file, AbortSignal.abort())).rejects.toThrow();
  expect(refine).not.toHaveBeenCalled();
  refine.mockRejectedValue(new Error('offline'));
  await expect(run()).rejects.toThrow('Repeated audio or speech service failures');
  expect(refine).toHaveBeenCalledTimes(5);
});
