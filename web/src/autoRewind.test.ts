import { describe, expect, it } from 'vitest';
import {
  computeAutoRewind,
  DEFAULT_AUTO_REWIND_PREFERENCES,
  type AutoRewindPreferences,
} from '@audiostream/shared';

function prefs(overrides?: Partial<AutoRewindPreferences>): AutoRewindPreferences {
  return { ...DEFAULT_AUTO_REWIND_PREFERENCES, ...overrides };
}

describe('computeAutoRewind', () => {
  it('returns zero rewind when disabled, manually sought while paused, or below activation delay', () => {
    expect(
      computeAutoRewind({
        currentTime: 1500,
        pauseDurationMs: 60_000,
        preferences: prefs({ enabled: false }),
      })
    ).toEqual({ rewindSeconds: 0, targetTime: 1500 });

    expect(
      computeAutoRewind({
        currentTime: 1500,
        pauseDurationMs: 60_000,
        preferences: prefs(),
        manualSeekWhilePaused: true,
      })
    ).toEqual({ rewindSeconds: 0, targetTime: 1500 });

    expect(
      computeAutoRewind({
        currentTime: 1500,
        pauseDurationMs: 4_999,
        preferences: prefs({ activationDelaySeconds: 5 }),
      })
    ).toEqual({ rewindSeconds: 0, targetTime: 1500 });
  });

  it('scales rewind monotonically from minRewindSeconds at activation delay to maxRewindSeconds on long pauses', () => {
    const settings = prefs({
      minRewindSeconds: 2,
      maxRewindSeconds: 30,
      activationDelaySeconds: 5,
      chapterBarrier: false,
    });

    const atActivation = computeAutoRewind({
      currentTime: 1500,
      pauseDurationMs: 5_000,
      preferences: settings,
    });
    const afterShortPause = computeAutoRewind({
      currentTime: 1500,
      pauseDurationMs: 30_000,
      preferences: settings,
    });
    const afterMediumPause = computeAutoRewind({
      currentTime: 1500,
      pauseDurationMs: 5 * 60_000,
      preferences: settings,
    });
    const afterLongPause = computeAutoRewind({
      currentTime: 1500,
      pauseDurationMs: 2 * 60 * 60_000,
      preferences: settings,
    });

    expect(atActivation.rewindSeconds).toBe(2);
    expect(atActivation.targetTime).toBe(1498);

    expect(afterShortPause.rewindSeconds).toBeGreaterThan(2);
    expect(afterShortPause.rewindSeconds).toBeLessThan(afterMediumPause.rewindSeconds);
    expect(afterMediumPause.rewindSeconds).toBeLessThan(30);

    expect(afterLongPause.rewindSeconds).toBe(30);
    expect(afterLongPause.targetTime).toBe(1470);
  });

  it('clamps at the active chapter start when chapterBarrier is enabled and allows crossing when disabled', () => {
    const blocked = computeAutoRewind({
      currentTime: 1205,
      pauseDurationMs: 60 * 60_000,
      preferences: prefs({
        minRewindSeconds: 2,
        maxRewindSeconds: 30,
        activationDelaySeconds: 5,
        chapterBarrier: true,
      }),
      chapterStart: 1200,
    });
    expect(blocked).toEqual({ rewindSeconds: 5, targetTime: 1200 });

    const crossed = computeAutoRewind({
      currentTime: 1205,
      pauseDurationMs: 60 * 60_000,
      preferences: prefs({
        minRewindSeconds: 2,
        maxRewindSeconds: 30,
        activationDelaySeconds: 5,
        chapterBarrier: false,
      }),
      chapterStart: 1200,
    });
    expect(crossed).toEqual({ rewindSeconds: 30, targetTime: 1175 });

    const atStartOfBook = computeAutoRewind({
      currentTime: 4,
      pauseDurationMs: 60 * 60_000,
      preferences: prefs({ maxRewindSeconds: 30, chapterBarrier: false }),
      chapterStart: 0,
    });
    expect(atStartOfBook).toEqual({ rewindSeconds: 4, targetTime: 0 });
  });
});
