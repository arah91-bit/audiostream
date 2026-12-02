import { useEffect, useMemo, useRef } from 'react';
import type { PlaybackSession } from '@audiostream/shared';
import { api } from '../api';

interface NetworkConnection extends EventTarget {
  type?: string;
  effectiveType?: string;
  saveData?: boolean;
}

const STANDARD_SYNC_INTERVAL_MS = 15000;
const METERED_SYNC_INTERVAL_MS = 30000;

function syncInterval(connection?: NetworkConnection) {
  const metered = connection?.saveData || connection?.type === 'cellular' ||
    ['slow-2g', '2g', '3g'].includes(connection?.effectiveType ?? '');
  return metered ? METERED_SYNC_INTERVAL_MS : STANDARD_SYNC_INTERVAL_MS;
}

export interface OfflinePlaybackProgress {
  libraryItemId: string;
  sessionId: string;
  currentTime: number;
  timeListened: number;
  duration: number;
  closeSession?: boolean;
}

export function usePlaybackSessionSync(
  { sessionId, libraryItemId, currentTime, duration }: PlaybackSession,
  playing: boolean,
  refreshPosition: () => void,
  onOfflineProgress?: (progress: OfflinePlaybackProgress) => void
) {
  const callbacks = useRef({ refreshPosition, onOfflineProgress });
  callbacks.current = { refreshPosition, onOfflineProgress };

  const progress = useMemo(() => {
    const isLocalSession = sessionId.startsWith('offline-');
    let closed = false;
    let attached = false;
    let position = currentTime;
    let lastSentPosition = currentTime;
    let timeListened = 0;
    let sample: { position: number; at: number; rate: number } | null = null;

    function recordPosition(nextPosition: number, rate: number) {
      const now = Date.now();
      if (sample) {
        const elapsed = Math.max(0, (now - sample.at) / 1000);
        const played = (nextPosition - sample.position) / sample.rate;
        // A jump larger than plausible playback is a seek, even if its event is late.
        if (played > 0 && played <= elapsed + 0.25) {
          timeListened += Math.min(played, elapsed);
        }
        sample = { position: nextPosition, at: now, rate };
      }
      position = nextPosition;
    }

    function sendProgress(time: number, close: boolean, keepalive: boolean) {
      if (closed) return;
      closed = close;
      position = time;
      const update = { currentTime: time, timeListened, duration };
      timeListened = 0;

      if (close && isLocalSession && update.timeListened === 0 && time === lastSentPosition) return;
      lastSentPosition = time;

      const enqueue = () => callbacks.current.onOfflineProgress?.({
        ...update,
        libraryItemId,
        sessionId,
        ...(close && !isLocalSession ? { closeSession: true } : {}),
      });
      if (!navigator.onLine || isLocalSession) {
        enqueue();
        return;
      }

      const request = close
        ? api.closeSession(sessionId, update)
        : api.syncSession(sessionId, time, update.timeListened, duration, keepalive);
      void request.catch(enqueue);
    }

    function close() {
      sendProgress(position, true, true);
    }

    return {
      recordPosition,
      start(position: number, rate: number) {
        if (sample) recordPosition(position, rate);
        sample = { position, at: Date.now(), rate };
      },
      stop() {
        sample = null;
      },
      sync(time = position, keepalive = false) {
        sendProgress(time, false, keepalive);
      },
      close,
      attach() {
        attached = true;
      },
      detach() {
        attached = false;
        // Strict Mode reattaches the same session during its effect check.
        queueMicrotask(() => {
          if (!attached) close();
        });
      },
    };
  }, [sessionId, libraryItemId, currentTime, duration]);

  useEffect(() => {
    if (!playing) return;
    const { connection } = navigator as Navigator & { connection?: NetworkConnection };
    let timer: number;
    let interval = 0;
    const schedule = () => {
      const next = syncInterval(connection);
      if (next === interval) return;
      window.clearInterval(timer);
      interval = next;
      timer = window.setInterval(() => {
        callbacks.current.refreshPosition();
        progress.sync();
      }, interval);
    };
    schedule();
    connection?.addEventListener('change', schedule);
    return () => {
      connection?.removeEventListener('change', schedule);
      window.clearInterval(timer);
    };
  }, [playing, progress]);

  useEffect(() => {
    progress.attach();
    const flush = () => {
      callbacks.current.refreshPosition();
      progress.sync(undefined, true);
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') flush();
    };
    const onPageHide = (event: PageTransitionEvent) => {
      if (event.persisted) {
        flush();
      } else {
        callbacks.current.refreshPosition();
        progress.close();
      }
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    window.addEventListener('pagehide', onPageHide);
    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('pagehide', onPageHide);
      progress.detach();
    };
  }, [progress]);

  return progress;
}
