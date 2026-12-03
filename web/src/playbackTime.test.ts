import { describe, expect, it } from 'vitest';
import {
  formatChapterDuration,
  formatRemainingTimestamp,
  stepPlaybackSpeed,
} from './playbackTime';

describe('wall-clock time formatting and speed stepping helpers', () => {
  it('formats remaining time adjusted for playback speed when enabled', () => {
    expect(formatRemainingTimestamp(1800, 1.5, true)).toBe('-20:00');
    expect(formatRemainingTimestamp(7200, 2, true)).toBe('-1:00:00');
    expect(formatRemainingTimestamp(1200, 0.75, true)).toBe('-26:40');
    expect(formatRemainingTimestamp(0, 2, true)).toBe('-0:00');
    expect(formatRemainingTimestamp(-10, 2, true)).toBe('-0:00');
  });

  it('formats raw remaining time when speed adjustment is disabled', () => {
    expect(formatRemainingTimestamp(1800, 1.5, false)).toBe('-30:00');
    expect(formatRemainingTimestamp(7200, 2, false)).toBe('-2:00:00');
  });

  it('formats individual chapter durations including sub-minute chapters', () => {
    expect(formatChapterDuration(0)).toBe('0m');
    expect(formatChapterDuration(45)).toBe('45s');
    expect(formatChapterDuration(1200)).toBe('20m');
    expect(formatChapterDuration(3900)).toBe('1h 5m');
  });

  it('steps playback speed in 0.05x increments without floating-point drift and clamps to [0.5, 3]', () => {
    expect(stepPlaybackSpeed(1, 0.05)).toBe(1.05);
    expect(stepPlaybackSpeed(1.1, 0.05)).toBe(1.15);
    expect(stepPlaybackSpeed(1.15, -0.05)).toBe(1.1);
    expect(stepPlaybackSpeed(0.5, -0.05)).toBe(0.5);
    expect(stepPlaybackSpeed(3, 0.05)).toBe(3);
  });
});
