import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_AUDIO_PROCESSING } from '@audiostream/shared';
import { getPlaybackAudioGraph } from './playbackAudioGraph';

class AudioNodeStub {
  readonly outputs = new Set<AudioNodeStub>();

  connect(node: AudioNodeStub) {
    this.outputs.add(node);
    return node;
  }

  disconnect() {
    this.outputs.clear();
  }
}

class GainStub extends AudioNodeStub {
  readonly gain = {
    value: 1,
    cancelScheduledValues: vi.fn(),
    setValueAtTime: vi.fn(),
    linearRampToValueAtTime: vi.fn(),
  };
}

class BiquadFilterStub extends AudioNodeStub {
  type = '';
  readonly frequency = { value: 0 };
  readonly gain = { value: 0 };
  readonly Q = { value: 0 };
}

class CompressorStub extends AudioNodeStub {
  readonly threshold = { value: 0 };
  readonly knee = { value: 0 };
  readonly ratio = { value: 0 };
  readonly attack = { value: 0 };
  readonly release = { value: 0 };
}

function installAudioContext() {
  const source = new AudioNodeStub();
  const destination = new AudioNodeStub();
  const gains: GainStub[] = [];
  const createMediaElementSource = vi.fn(() => source);
  const createContext = vi.fn();
  class AudioContextStub {
    readonly state = 'running';
    readonly currentTime = 5;
    readonly destination = destination;
    readonly createMediaElementSource = createMediaElementSource;

    constructor() {
      createContext();
    }

    createGain() {
      const gain = new GainStub();
      gains.push(gain);
      return gain;
    }

    createBiquadFilter() {
      return new BiquadFilterStub();
    }

    createDynamicsCompressor() {
      return new CompressorStub();
    }
  }
  vi.stubGlobal('AudioContext', AudioContextStub);
  return { source, destination, gains, createContext, createMediaElementSource };
}

function signalPath(source: AudioNodeStub) {
  const nodes: AudioNodeStub[] = [];
  let current = source;
  while (current.outputs.size === 1) {
    current = [...current.outputs][0];
    if (nodes.includes(current)) throw new Error('Audio graph has a cycle');
    nodes.push(current);
  }
  expect(current.outputs.size).toBe(0);
  return nodes;
}

describe('Playback audio graph', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('routes only enabled effects and shares the media source with sleep fade across tracks', async () => {
    const { source, destination, gains, createContext, createMediaElementSource } = installAudioContext();
    const audio = document.createElement('audio');
    const graph = getPlaybackAudioGraph(audio);

    await graph.applyAudioProcessing(DEFAULT_AUDIO_PROCESSING);
    expect(createContext).not.toHaveBeenCalled();

    await graph.applyAudioProcessing({ volumeBoost: true, loudnessLeveling: true, voiceEq: 'voice-clarity' });
    expect(signalPath(source)).toEqual([
      expect.objectContaining({ type: 'highpass', frequency: { value: 90 } }),
      expect.objectContaining({ type: 'peaking', gain: { value: -3 } }),
      expect.objectContaining({ type: 'peaking', gain: { value: 4 } }),
      expect.objectContaining({ threshold: { value: -28 }, ratio: { value: 4 } }),
      expect.objectContaining({ gain: expect.objectContaining({ value: expect.closeTo(2, 1) }) }),
      destination,
    ]);

    audio.src = '/api/player/stream/item-1/track-2';
    graph.fadeToSilence(20_000, 15_000, 10_000);
    const fade = gains.at(-1);
    expect(signalPath(source).slice(-2)).toEqual([fade, destination]);
    expect(fade?.gain.linearRampToValueAtTime).toHaveBeenCalledWith(0, 15);

    await graph.applyAudioProcessing({ ...DEFAULT_AUDIO_PROCESSING, voiceEq: 'treble-boost' });
    expect(signalPath(source)).toEqual([
      expect.objectContaining({ type: 'highshelf', frequency: { value: 3200 }, gain: { value: 4 } }),
      fade,
      destination,
    ]);
    graph.restoreVolume();
    await graph.applyAudioProcessing(DEFAULT_AUDIO_PROCESSING);
    expect(signalPath(source)).toEqual([destination]);
    expect(createMediaElementSource).toHaveBeenCalledExactlyOnceWith(audio);
  });
});
