import { useEffect, useRef, type RefObject } from 'react';

export interface OfflinePlaybackProgress {
  libraryItemId: string;
  sessionId: string;
  currentTime: number;
  timeListened: number;
  duration: number;
  timestamp: number;
  isFinished?: boolean;
}

/** The current media element may change after a download takes over from HLS. */
export function usePlaybackSessionSync(
  sessionId: string,
  playing: boolean,
  syncLatestRef: RefObject<(keepalive?: boolean) => void>,
  audioRef: RefObject<HTMLAudioElement | null>,
  close: (audio: HTMLAudioElement | null) => Promise<void>,
) {
  const closeLatest = useRef(() => close(audioRef.current));
  const mounted = useRef(false);
  useEffect(() => {
    // React detaches the ref before cleanup. Capture the last active element
    // while mounted so a final close includes movement since the last timeupdate.
    const audio = audioRef.current;
    closeLatest.current = () => close(audio);
  });
  useEffect(() => {
    mounted.current = true;
    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') syncLatestRef.current(true);
    };
    function onPageHide(event: PageTransitionEvent) {
      if (event.persisted === false) void closeLatest.current();
      else syncLatestRef.current(true);
    }
    document.addEventListener('visibilitychange', onVisibilityChange);
    window.addEventListener('pagehide', onPageHide);
    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('pagehide', onPageHide);
      mounted.current = false;
      // StrictMode and the in-place HLS handoff reattach before this task runs.
      queueMicrotask(() => {
        if (!mounted.current) void closeLatest.current();
      });
    };
  }, [sessionId, syncLatestRef]);

  useEffect(() => {
    if (!playing) return;
    const { connection } = navigator as Navigator & {
      connection?: EventTarget & { type?: string; effectiveType?: string; saveData?: boolean };
    };
    let timer: ReturnType<typeof setInterval>;
    let interval: number;
    function scheduleCheckpoint() {
      const metered = connection?.saveData || connection?.type === 'cellular' ||
        ['slow-2g', '2g', '3g'].includes(connection?.effectiveType ?? '');
      const nextInterval = metered ? 30_000 : 15_000;
      if (nextInterval === interval) return;
      clearInterval(timer);
      interval = nextInterval;
      timer = setInterval(() => syncLatestRef.current(), interval);
    }
    scheduleCheckpoint();
    connection?.addEventListener?.('change', scheduleCheckpoint);
    return () => {
      clearInterval(timer);
      connection?.removeEventListener?.('change', scheduleCheckpoint);
    };
  }, [playing, sessionId, syncLatestRef]);
}
