import { afterEach, expect, it, vi } from 'vitest';
import { matchesThroughFinalChapter } from './audnexus.js';

afterEach(() => vi.unstubAllGlobals());

it('allows shortened end credits only when the full narrative chapter sequence agrees', async () => {
  const asin = 'B012345678';
  vi.stubGlobal('fetch', async () => Response.json({
    asin, isAccurate: true, runtimeLengthMs: 500000,
    chapters: ['Opening Credits', 'First chapter', 'Final chapter', 'End Credits'].map((title, index) =>
      ({ title, startOffsetMs: index * 100000, lengthMs: index < 3 ? 100000 : 200000 })),
  }));
  const verify = (ends: number[]) => matchesThroughFinalChapter(
    { audnexusUrl: 'https://catalog.test', audnexusEnabled: 'true' }, asin, ends.at(-1)!,
    ends.map((end, i) => ({ start: ends[i - 1] ?? 0, end })), new AbortController().signal);
  expect(await verify([100, 200, 310])).toBe(true);
  expect(await verify([100, 200, 285])).toBe(false);
  expect(await verify([100, 240, 310])).toBe(false);
  expect(await verify([100, 310])).toBe(false);
});

it('supports opening credits folded into the first story chapter', async () => {
  const asin = 'B012345678';
  vi.stubGlobal('fetch', async () => Response.json({ asin, isAccurate: true, runtimeLengthMs: 500000,
    chapters: ['Opening Credits', 'One', 'Two', 'Three', 'Closing Credits'].map((title, index) =>
      ({ title, startOffsetMs: 100000 * index, lengthMs: 100000 })),
  }));
  expect(await matchesThroughFinalChapter({ audnexusUrl: 'https://catalog.test', audnexusEnabled: 'true' },
    asin, 425, [{ start: 0, end: 200 }, { start: 200, end: 300 }, { start: 300, end: 425 }],
    new AbortController().signal)).toBe(true);
});
