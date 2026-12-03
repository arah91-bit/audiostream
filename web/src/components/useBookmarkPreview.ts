import { useEffect, useRef, useState } from 'react';
import type { AudioTrack } from '@audiostream/shared';

const PREVIEW_SECONDS = 8;

interface Clip {
  audio: HTMLAudioElement;
  trackIndex: number;
  end: number;
}

function releaseClip(clip: Clip | null) {
  if (!clip) return;
  clip.audio.pause();
  clip.audio.removeAttribute('src');
  clip.audio.load();
}

export function useBookmarkPreview(tracks: AudioTrack[], visible: boolean) {
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const clipRef = useRef<Clip | null>(null);
  const [time, setTime] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setTime(null);
    setError(null);
    return () => {
      const clip = clipRef.current;
      clipRef.current = null;
      releaseClip(clip);
    };
  }, [tracks, visible]);

  function stop() {
    const clip = clipRef.current;
    clipRef.current = null;
    releaseClip(clip);
    setTime(null);
  }

  function fail() {
    if (!clipRef.current) return;
    stop();
    setError('Could not play bookmark preview');
  }

  function playSegment(clip: Clip, localTime: number) {
    const { audio, trackIndex } = clip;
    audio.src = tracks[trackIndex].streamUrl;
    audio.currentTime = localTime;
    void audio.play().catch(() => {
      if (clipRef.current === clip && clip.trackIndex === trackIndex) fail();
    });
  }

  function toggle(start: number) {
    if (clipRef.current) stop();
    setError(null);
    if (start === time) return;
    const audio = audioRef.current;
    const trackIndex = tracks.findIndex((track) => start >= track.startOffset && start < track.startOffset + track.duration);
    if (!audio || trackIndex === -1) {
      setError('No audio at this bookmark');
      return;
    }
    const clip = { audio, trackIndex, end: start + PREVIEW_SECONDS };
    clipRef.current = clip;
    setTime(start);
    playSegment(clip, start - tracks[trackIndex].startOffset);
  }

  function onTimeUpdate() {
    const clip = clipRef.current;
    if (clip && tracks[clip.trackIndex].startOffset + clip.audio.currentTime >= clip.end) stop();
  }

  function onEnded() {
    const clip = clipRef.current;
    if (!clip) return;
    const next = tracks[clip.trackIndex + 1];
    if (!next || next.startOffset >= clip.end) {
      stop();
      return;
    }
    clip.trackIndex += 1;
    playSegment(clip, 0);
  }

  return { audioRef, error, time, toggle, stop, onTimeUpdate, onEnded, onError: fail };
}
