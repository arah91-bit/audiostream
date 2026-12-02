type AudioContextWindow = Window & { webkitAudioContext?: typeof AudioContext };

class PlaybackAudioGraph {
  private audioContext: AudioContext | null = null;
  private source: MediaElementAudioSourceNode | null = null;
  private sleepGain: GainNode | null = null;
  private processing: AudioNode[] = [];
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
        const gain = context.createGain();
        gain.connect(context.destination);
        const source = context.createMediaElementSource(this.audio);
        source.connect(gain);
        this.sleepGain = gain;
        this.source = source;
      }
      return true;
    } catch {
      return false;
    }
  }

  setProcessingChain(nodes: AudioNode[]) {
    if (!this.source || !this.sleepGain) return;
    this.source.disconnect();
    for (const node of this.processing) node.disconnect();
    const chain = [this.source, ...nodes, this.sleepGain];
    chain.slice(0, -1).forEach((node, index) => node.connect(chain[index + 1]));
    this.processing = [...nodes];
  }

  fadeToSilence(deadline: number, fadeMs: number, now: number) {
    const remainingMs = Math.max(0, deadline - now);
    const level = Math.min(1, remainingMs / fadeMs);
    const context = this.audioContext;
    const gain = this.sleepGain?.gain;
    if (gain && context?.state === 'running') {
      if (this.fadeEnd === deadline) return;
      this.restoreNativeVolume();
      this.fadeEnd = deadline;
      gain.cancelScheduledValues(context.currentTime);
      gain.setValueAtTime(level, context.currentTime);
      gain.linearRampToValueAtTime(0, context.currentTime + remainingMs / 1000);
    } else {
      this.nativeVolume ??= this.audio.volume;
      this.audio.volume = this.nativeVolume * level;
    }
  }

  restoreVolume() {
    this.restoreNativeVolume();
    if (this.fadeEnd === null || !this.audioContext || !this.sleepGain) return;
    this.fadeEnd = null;
    const now = this.audioContext.currentTime;
    this.sleepGain.gain.cancelScheduledValues(now);
    this.sleepGain.gain.setValueAtTime(1, now);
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
