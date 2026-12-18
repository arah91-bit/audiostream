import {
  DEFAULT_AUDIO_PROCESSING,
  type AudioProcessingPreferences,
  type AudioProcessingSettings,
  type VoiceEqPreset,
} from '@audiostream/shared';

export const DEFAULT_AUDIO_PROCESSING_PREFERENCES: AudioProcessingPreferences = {
  defaults: DEFAULT_AUDIO_PROCESSING,
  overrides: {},
};

export function bookAudioOverride(preferences: AudioProcessingPreferences, libraryItemId: string) {
  return Object.hasOwn(preferences.overrides, libraryItemId)
    ? preferences.overrides[libraryItemId]
    : undefined;
}

interface EqBand {
  type: BiquadFilterType;
  frequency: number;
  gain?: number;
  q?: number;
}

const EQ_BANDS: Record<VoiceEqPreset, readonly EqBand[]> = {
  off: [],
  'voice-clarity': [
    { type: 'highpass', frequency: 90, q: 0.71 },
    { type: 'peaking', frequency: 250, gain: -3, q: 0.9 },
    { type: 'peaking', frequency: 2600, gain: 4, q: 0.8 },
  ],
  'reduce-bass': [{ type: 'lowshelf', frequency: 180, gain: -6 }],
  'treble-boost': [{ type: 'highshelf', frequency: 3200, gain: 4 }],
};

const VOLUME_BOOST_DB = 6;

export function audioProcessingEnabled(settings: AudioProcessingSettings) {
  return settings.volumeBoost || settings.loudnessLeveling || settings.voiceEq !== 'off';
}

export function createAudioProcessingNodes(context: AudioContext, settings: AudioProcessingSettings): AudioNode[] {
  const nodes: AudioNode[] = EQ_BANDS[settings.voiceEq].map((band) => {
    const filter = context.createBiquadFilter();
    filter.type = band.type;
    filter.frequency.value = band.frequency;
    if (band.gain !== undefined) filter.gain.value = band.gain;
    if (band.q !== undefined) filter.Q.value = band.q;
    return filter;
  });

  if (settings.loudnessLeveling) {
    const compressor = context.createDynamicsCompressor();
    compressor.threshold.value = -28;
    compressor.knee.value = 24;
    compressor.ratio.value = 4;
    compressor.attack.value = 0.015;
    compressor.release.value = 0.25;
    nodes.push(compressor);
  }

  if (settings.volumeBoost) {
    const boost = context.createGain();
    boost.gain.value = 10 ** (VOLUME_BOOST_DB / 20);
    nodes.push(boost);
  }

  return nodes;
}
