import type { BedtimeSchedule, SleepTimerPreferences } from '@audiostream/shared';

function object(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function integerBetween(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;
}

function clockTime(value: unknown): value is string {
  return typeof value === 'string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value);
}

export function parseSleepTimerPreferences(value: unknown): SleepTimerPreferences | undefined {
  const raw = object(value);
  if (!raw) return;
  const { presetsMinutes, rewindSeconds, shakeToReset } = raw;
  if (
    !Array.isArray(presetsMinutes) ||
    presetsMinutes.length < 1 || presetsMinutes.length > 6 ||
    !presetsMinutes.every((minutes) => integerBetween(minutes, 1, 180)) ||
    new Set(presetsMinutes).size !== presetsMinutes.length ||
    !integerBetween(rewindSeconds, 0, 120) ||
    typeof shakeToReset !== 'boolean'
  ) return;

  let bedtime: BedtimeSchedule | null = null;
  if (raw.bedtime !== null) {
    const schedule = object(raw.bedtime);
    if (!schedule) return;
    const { start, end, durationMinutes } = schedule;
    if (!clockTime(start) || !clockTime(end) || start === end ||
        !integerBetween(durationMinutes, 1, 180)) return;
    bedtime = { start, end, durationMinutes };
  }

  return { presetsMinutes, rewindSeconds, shakeToReset, bedtime };
}
