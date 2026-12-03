import type { AutoRewindPreferences } from '@audiostream/shared';

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function finiteBetween(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max;
}

export function parseAutoRewindPreferences(value: unknown): AutoRewindPreferences | undefined {
  if (!isRecord(value)) return;
  const {
    enabled,
    minRewindSeconds,
    maxRewindSeconds,
    activationDelaySeconds,
    chapterBarrier,
  } = value;
  if (
    typeof enabled !== 'boolean' ||
    typeof chapterBarrier !== 'boolean' ||
    !finiteBetween(minRewindSeconds, 0, 300) ||
    !finiteBetween(maxRewindSeconds, minRewindSeconds, 300) ||
    !finiteBetween(activationDelaySeconds, 0, 300)
  ) {
    return;
  }

  return {
    enabled,
    minRewindSeconds,
    maxRewindSeconds,
    activationDelaySeconds,
    chapterBarrier,
  };
}
