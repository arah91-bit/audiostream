import { useEffect, useEffectEvent, useRef, useState, type RefObject } from 'react';
import type { BedtimeSchedule, PlaybackSession } from '@audiostream/shared';
import { getPlaybackAudioGraph, releasePlaybackAudioGraph } from '../playbackAudioGraph';
import { listenForSleepShake } from '../sleepMotion';

const FADE_MS = 15_000;
const MINUTE_MS = 60_000;

function bedtimeIncludes(schedule: BedtimeSchedule, time: Date) {
  const localTime = `${String(time.getHours()).padStart(2, '0')}:${String(time.getMinutes()).padStart(2, '0')}`;
  return schedule.start > schedule.end
    ? localTime >= schedule.start || localTime < schedule.end
    : localTime >= schedule.start && localTime < schedule.end;
}

type Timer =
  | { mode: 'timed'; deadline: number; duration: number }
  | { mode: 'chapters'; count: number; start: number; end: number };

interface Options {
  audioRef: RefObject<HTMLAudioElement | null>;
  session: PlaybackSession;
  position: number;
  chapterIndex: number;
  speed: number;
  playing: boolean;
  bedtime: BedtimeSchedule | null;
  shakeToReset: boolean;
  allowAudioGraph: boolean;
  onExpire: () => void;
}

export function useSleepTimer({
  audioRef, session, position, chapterIndex, speed, playing, bedtime, shakeToReset, allowAudioGraph, onExpire,
}: Options) {
  const [timer, setTimer] = useState<Timer | null>(null);
  const [remainingMs, setRemainingMs] = useState(0);
  const timerRef = useRef<Timer | null>(null);

  function updateTimer(next: Timer | null) {
    if (audioRef.current && allowAudioGraph) getPlaybackAudioGraph(audioRef.current).restoreVolume();
    timerRef.current = next;
    setTimer(next);
  }

  function armTimed(duration: number, now = Date.now()) {
    if (audioRef.current && allowAudioGraph) void getPlaybackAudioGraph(audioRef.current).activate();
    setRemainingMs(duration);
    updateTimer({ mode: 'timed', deadline: now + duration, duration });
  }

  function armChapters(count: number) {
    const target = session.chapters[Math.min(chapterIndex + count - 1, session.chapters.length - 1)];
    if (chapterIndex < 0 || !target) return;
    updateTimer({ mode: 'chapters', count, start: position, end: target.end });
  }

  function expire() {
    if (!timerRef.current) return false;
    timerRef.current = null;
    onExpire();
    updateTimer(null);
    return true;
  }

  function effectiveChapterEnd(timer: Extract<Timer, { mode: 'chapters' }>) {
    // Keep the original target through skips. If a seek lands past it, stop
    // on the first chapter end playback can reach from the new position.
    return Math.max(timer.end, session.chapters[chapterIndex]?.end ?? 0);
  }

  function checkChapter(currentPosition: number) {
    const active = timerRef.current;
    return active?.mode === 'chapters' && currentPosition >= effectiveChapterEnd(active) - 0.5
      ? expire()
      : false;
  }

  function extend(minutes: number) {
    const active = timerRef.current;
    if (!active) return;
    const now = Date.now();
    const addedMs = minutes * MINUTE_MS;
    if (active.mode === 'timed') {
      const deadline = Math.max(now, active.deadline) + addedMs;
      setRemainingMs(deadline - now);
      updateTimer({ ...active, deadline, duration: active.duration + addedMs });
    } else {
      const chapterMs = Math.max(0, effectiveChapterEnd(active) - position) * 1000 / speed;
      armTimed(chapterMs + addedMs, now);
    }
  }

  function preparePlayback() {
    const audio = audioRef.current;
    if (!audio || !allowAudioGraph) return;
    const graph = getPlaybackAudioGraph(audio);
    if (graph.context || timerRef.current?.mode === 'timed' ||
      (bedtime && !timerRef.current && bedtimeIncludes(bedtime, new Date()))) {
      void graph.activate();
    }
  }

  function beginPlayback() {
    const now = new Date();
    if (!timerRef.current && bedtime && bedtimeIncludes(bedtime, now)) {
      armTimed(bedtime.durationMinutes * MINUTE_MS, now.getTime());
    }
  }

  const resetOnShake = useEffectEvent(() => {
    const active = timerRef.current;
    if (active?.mode === 'timed') armTimed(active.duration);
    else if (active?.mode === 'chapters') armChapters(active.count);
  });
  const hasTimer = timer !== null;
  useEffect(() => {
    if (shakeToReset && hasTimer) return listenForSleepShake(() => resetOnShake());
  }, [shakeToReset, hasTimer]);

  const expireTimed = useEffectEvent(() => playing ? expire() : updateTimer(null));

  useEffect(() => {
    const audio = audioRef.current;
    return () => {
      // Strict Mode replays effect cleanup while the element stays mounted.
      if (audio) queueMicrotask(() => {
        if (!audio.isConnected) releasePlaybackAudioGraph(audio);
      });
    };
  }, [audioRef, allowAudioGraph, session.sessionId, session.playbackMethod]);

  useEffect(() => {
    updateTimer(null);
  }, [session.sessionId]);

  useEffect(() => {
    const audio = audioRef.current;
    if (timer?.mode !== 'timed') return;
    const graph = audio && allowAudioGraph ? getPlaybackAudioGraph(audio) : null;
    const { deadline } = timer;
    function tick() {
      if (timerRef.current !== timer) return;
      const now = Date.now();
      const remaining = Math.max(0, deadline - now);
      setRemainingMs(Math.ceil(remaining / 1000) * 1000);
      if (remaining === 0) {
        expireTimed();
      } else if (remaining <= FADE_MS && playing) {
        graph?.fadeToSilence(deadline, FADE_MS, now);
      }
    }
    tick();
    const id = window.setInterval(tick, 250);
    // Media events can still arrive when the browser throttles background timers.
    audio?.addEventListener('timeupdate', tick);
    return () => {
      audio?.removeEventListener('timeupdate', tick);
      window.clearInterval(id);
      graph?.restoreVolume();
    };
  }, [audioRef, timer, playing, allowAudioGraph, session.sessionId, session.playbackMethod]);

  return {
    timer,
    remainingMs,
    chapterEnd: timer?.mode === 'chapters' ? effectiveChapterEnd(timer) : null,
    armMinutes: (minutes: number) => armTimed(minutes * MINUTE_MS),
    armChapters,
    checkChapter,
    beginPlayback,
    preparePlayback,
    extend,
    cancel: () => updateTimer(null),
  };
}
