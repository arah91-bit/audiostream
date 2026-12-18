import { describe, expect, it } from 'vitest';
import { shouldAdoptServerAtCachedStart, shouldPullServer } from '@audiostream/shared';

describe('offline progress reconciliation', () => {
  it.each([
    { time: 80, updatedAt: 200, expected: false },
    { time: 90, updatedAt: 200, expected: true },
    { time: 150, updatedAt: 200, expected: true },
    { time: 150, updatedAt: 100, expected: false },
    { time: 150, updatedAt: 99, expected: false },
  ])('compares local progress at 120s with remote progress $time at $updatedAt', ({ time, updatedAt, expected }) => {
    expect(shouldPullServer({ currentTime: 120, lastUpdate: 100 }, {
      currentTime: time, lastUpdate: updatedAt,
    })).toBe(expected);
  });

  it('keeps the local position when the server has no progress', () => {
    expect(shouldPullServer({ currentTime: 120, lastUpdate: 100 }, null)).toBe(false);
  });
});

describe('paused or cached playback resume', () => {
  it.each([
    { time: 126, updatedAt: 200, finished: false, expected: true },
    { time: 125, updatedAt: 200, finished: false, expected: false },
    { time: 100, updatedAt: 200, finished: false, expected: false },
    { time: 150, updatedAt: 100, finished: false, expected: false },
    { time: 150, updatedAt: 99, finished: false, expected: false },
    { time: 150, updatedAt: 200, finished: true, expected: false },
  ])('compares a saved position of 120s with remote progress $time at $updatedAt ($finished finished)', ({
    time, updatedAt, finished, expected,
  }) => {
    expect(shouldAdoptServerAtCachedStart({ currentTime: 120, lastUpdate: 100 }, {
      currentTime: time, lastUpdate: updatedAt, isFinished: finished,
    })).toBe(expected);
  });

  it('keeps the local position with no remote progress', () => {
    expect(shouldAdoptServerAtCachedStart({ currentTime: 120, lastUpdate: 100 }, null)).toBe(false);
  });
});
