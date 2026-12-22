import {
  isPlayerToolbarAction,
  isVoiceEqPreset,
  PLAYER_TOOLBAR_ACTIONS,
  type AudioProcessingPreferences,
  type AudioProcessingSettings,
  type AutoRewindPreferences,
  type BedtimeSchedule,
  type PlayerToolbarAction,
  type SleepTimerPreferences,
} from './index.js';

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function isIntInRange(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;
}

function isFiniteInRange(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max;
}

function isClockTime(value: unknown): value is string {
  return typeof value === 'string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value);
}

function parseAudioProcessingSettings(value: unknown): AudioProcessingSettings | undefined {
  if (!isPlainObject(value)) return undefined;
  const { volumeBoost, loudnessLeveling, voiceEq } = value;
  if (
    typeof volumeBoost === 'boolean' &&
    typeof loudnessLeveling === 'boolean' &&
    isVoiceEqPreset(voiceEq)
  ) {
    return { volumeBoost, loudnessLeveling, voiceEq };
  }
  return undefined;
}

export function parseSleepTimerPreferences(value: unknown): SleepTimerPreferences | undefined {
  if (!isPlainObject(value)) return undefined;
  const { presetsMinutes, rewindSeconds, shakeToReset } = value;
  if (
    !Array.isArray(presetsMinutes) ||
    presetsMinutes.length < 1 ||
    presetsMinutes.length > 6 ||
    !presetsMinutes.every((m) => isIntInRange(m, 1, 180)) ||
    new Set(presetsMinutes).size !== presetsMinutes.length ||
    !isIntInRange(rewindSeconds, 0, 120) ||
    typeof shakeToReset !== 'boolean'
  ) {
    return undefined;
  }

  let bedtime: BedtimeSchedule | null = null;
  if (value.bedtime !== null) {
    if (!isPlainObject(value.bedtime)) return undefined;
    const { start, end, durationMinutes } = value.bedtime;
    if (!isClockTime(start) || !isClockTime(end) || start === end || !isIntInRange(durationMinutes, 1, 180)) {
      return undefined;
    }
    bedtime = { start, end, durationMinutes };
  }

  return { presetsMinutes, rewindSeconds, shakeToReset, bedtime };
}

export function parseAudioProcessingPreferences(
  value: unknown
): AudioProcessingPreferences | undefined {
  if (!isPlainObject(value) || !isPlainObject(value.overrides)) return undefined;
  const defaults = parseAudioProcessingSettings(value.defaults);
  if (!defaults) return undefined;
  const overrides: [string, AudioProcessingSettings][] = [];
  for (const [id, entry] of Object.entries(value.overrides)) {
    const parsed = parseAudioProcessingSettings(entry);
    if (!id || !parsed) return undefined;
    overrides.push([id, parsed]);
  }
  return { defaults, overrides: Object.fromEntries(overrides) };
}

export function parsePlayerToolbarActions(value: unknown): PlayerToolbarAction[] | undefined {
  if (!Array.isArray(value)) return undefined;
  if (value.length < 1 || value.length > PLAYER_TOOLBAR_ACTIONS.length) return undefined;
  const seen = new Set<PlayerToolbarAction>();
  const result: PlayerToolbarAction[] = [];
  for (const item of value) {
    if (!isPlayerToolbarAction(item) || seen.has(item)) return undefined;
    seen.add(item);
    result.push(item);
  }
  return result;
}

export function parseAutoRewindPreferences(value: unknown): AutoRewindPreferences | undefined {
  if (!isPlainObject(value)) return undefined;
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
    !isFiniteInRange(minRewindSeconds, 0, 300) ||
    !isFiniteInRange(maxRewindSeconds, minRewindSeconds, 300) ||
    !isFiniteInRange(activationDelaySeconds, 0, 300)
  ) {
    return undefined;
  }
  return { enabled, minRewindSeconds, maxRewindSeconds, activationDelaySeconds, chapterBarrier };
}
