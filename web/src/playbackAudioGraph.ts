import { DEFAULT_AUDIO_PROCESSING, type AudioProcessingSettings } from '@audiostream/shared';
import { audioProcessingEnabled, createAudioProcessingNodes } from './audioProcessing';

type AudioContextWindow = Window & { webkitAudioContext?: typeof AudioContext };

class PlaybackAudioGraph {
  private audioContext: AudioContext | null = null;
  private source: MediaElementAudioSourceNode | null = null;
  private sleepGain: GainNode | null = null;
  private processing: AudioNode[] = [];
  private desiredProcessing = DEFAULT_AUDIO_PROCESSING;
  private activeProcessing = DEFAULT_AUDIO_PROCESSING;
  private nativeVolume: number | null = null;
  private fadeEnd: number | null = null;
  private disposed = false;

  constructor(private readonly audio: HTMLAudioElement) {}

  get context() {
    return this.audioContext;
  }

  async activate(): Promise<boolean> {
    if (this.disposed) return false;
    const Context = window.AudioContext ?? (window as AudioContextWindow).webkitAudioContext;
    if (!Context) return false;
    try {
      const context = (this.audioContext ??= new Context());
      if (context.state !== 'running') await context.resume();
      if (this.disposed || context.state !== 'running') return false;

      // An element can be bound to a media source only once, across src changes.
      // Wait for a running context before rerouting any sound from the element.
      if (!this.source) {
        this.source = context.createMediaElementSource(this.audio);
        this.source.connect(context.destination);
      }
      this.updateProcessing(context);
      return true;
    } catch {
      return false;
    }
  }

  async applyAudioProcessing(settings: AudioProcessingSettings): Promise<boolean> {
    this.desiredProcessing = settings;
    if (audioProcessingEnabled(settings)) return this.activate();

    if (this.audioContext && this.source) this.updateProcessing(this.audioContext);
    return true;
  }

  private updateProcessing(context: AudioContext) {
    const desired = this.desiredProcessing;
    const active = this.activeProcessing;
    if (desired.volumeBoost === active.volumeBoost &&
        desired.loudnessLeveling === active.loudnessLeveling &&
        desired.voiceEq === active.voiceEq) return;

    const nodes = createAudioProcessingNodes(context, desired);
    this.setProcessingChain(nodes);
    this.activeProcessing = desired;
  }

  private setProcessingChain(nodes: AudioNode[]) {
    if (!this.source || !this.audioContext) return;
    this.source.disconnect();
    for (const node of this.processing) node.disconnect();
    let output: AudioNode = this.source;
    for (const node of nodes) {
      output.connect(node);
      output = node;
    }
    output.connect(this.sleepGain ?? this.audioContext.destination);
    this.processing = nodes;
  }

  fadeToSilence(deadline: number, fadeMs: number, now: number) {
    const remainingMs = Math.max(0, deadline - now);
    const level = Math.min(1, remainingMs / fadeMs);
    const context = this.audioContext;
    if (!this.source || context?.state !== 'running') {
      this.nativeVolume ??= this.audio.volume;
      this.audio.volume = this.nativeVolume * level;
      return;
    }
    if (this.fadeEnd === deadline) return;
    this.restoreNativeVolume();
    this.fadeEnd = deadline;
    const newFade = !this.sleepGain;
    const sleepGain = (this.sleepGain ??= context.createGain());
    sleepGain.gain.cancelScheduledValues(context.currentTime);
    sleepGain.gain.setValueAtTime(level, context.currentTime);
    sleepGain.gain.linearRampToValueAtTime(0, context.currentTime + remainingMs / 1000);
    if (newFade) {
      sleepGain.connect(context.destination);
      this.setProcessingChain(this.processing);
    }
  }

  restoreVolume() {
    this.restoreNativeVolume();
    if (this.fadeEnd === null || !this.audioContext || !this.sleepGain) return;
    this.fadeEnd = null;
    const now = this.audioContext.currentTime;
    this.sleepGain.gain.cancelScheduledValues(now);
    this.sleepGain.gain.setValueAtTime(1, now);
    this.sleepGain.disconnect();
    this.sleepGain = null;
    this.setProcessingChain(this.processing);
  }

  private restoreNativeVolume() {
    if (this.nativeVolume !== null) {
      this.audio.volume = this.nativeVolume;
      this.nativeVolume = null;
    }
  }

  dispose() {
    this.disposed = true;
    if (this.audioContext) void this.audioContext.close().catch(() => {});
  }
}

const graphs = new WeakMap<HTMLAudioElement, PlaybackAudioGraph>();

export function getPlaybackAudioGraph(audio: HTMLAudioElement): PlaybackAudioGraph {
  let graph = graphs.get(audio);
  if (!graph) {
    graph = new PlaybackAudioGraph(audio);
    graphs.set(audio, graph);
  }
  return graph;
}

export function releasePlaybackAudioGraph(audio: HTMLAudioElement) {
  graphs.get(audio)?.dispose();
}
