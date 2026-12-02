import {
  isVoiceEqPreset,
  type AudioProcessingPreferences,
  type AudioProcessingSettings,
} from '@audiostream/shared';

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function parseSettings(value: unknown): AudioProcessingSettings | undefined {
  if (!isRecord(value)) return;
  const { volumeBoost, loudnessLeveling, voiceEq } = value;
  if (
    typeof volumeBoost === 'boolean' &&
    typeof loudnessLeveling === 'boolean' &&
    isVoiceEqPreset(voiceEq)
  ) {
    return { volumeBoost, loudnessLeveling, voiceEq };
  }
}

export function parseAudioProcessingPreferences(value: unknown): AudioProcessingPreferences | undefined {
  if (!isRecord(value) || !isRecord(value.overrides)) return;
  const defaults = parseSettings(value.defaults);
  if (!defaults) return;

  const overrides: [string, AudioProcessingSettings][] = [];
  for (const [libraryItemId, entry] of Object.entries(value.overrides)) {
    const settings = parseSettings(entry);
    if (!libraryItemId || !settings) return;
    overrides.push([libraryItemId, settings]);
  }

  return { defaults, overrides: Object.fromEntries(overrides) };
}
