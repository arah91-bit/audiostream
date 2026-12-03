import { useEffect, useMemo, useRef } from 'react';
import type { PlaybackPosition, PlaybackSession } from '@audiostream/shared';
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
  timestamp: number;
  closeSession?: boolean;
  isFinished?: boolean;
}

export function usePlaybackSessionSync(
  { sessionId, libraryItemId, currentTime, duration, positionUpdatedAt }: PlaybackSession,
  playing: boolean,
  refreshPosition: () => void,
  onOfflineProgress: ((progress: OfflinePlaybackProgress) => void) | undefined,
  shouldFinish: (time: number) => boolean,
  onFinished?: (libraryItemId: string) => void
) {
  const callbacks = useRef({ refreshPosition, onOfflineProgress, shouldFinish, onFinished });
  callbacks.current = { refreshPosition, onOfflineProgress, shouldFinish, onFinished };

  const progress = useMemo(() => {
    const isLocalSession = sessionId.startsWith('offline-');
    let closed = false;
    let attached = false;
    let position = currentTime;
    let lastUpdate = positionUpdatedAt ?? 0;
    let revision = 0;
    let lastSentPosition = currentTime;
    let timeListened = 0;
    let hasPlayed = false;
    let finishedAt: number | null = null;
    let finishConfirmed = false;
    let lastRequest = Promise.resolve();
    let sample: { position: number; at: number; rate: number } | null = null;

    function setPosition(nextPosition: number) {
      if (position === nextPosition) return;
      position = nextPosition;
      lastUpdate = Date.now();
      revision++;
    }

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
      setPosition(nextPosition);
    }

    function sendProgress(time: number, close: boolean, keepalive: boolean, finish = false) {
      if (closed || (!close && finishedAt !== null)) return lastRequest;
      closed = close;
      const newlyFinished = finish && finishedAt === null;
      if (newlyFinished) {
        finishedAt = time;
        callbacks.current.onFinished?.(libraryItemId);
      }
      setPosition(finishedAt ?? time);
      const timestamp = newlyFinished ? Date.now() : lastUpdate || Date.now();
      const update = { currentTime: position, timeListened, duration };
      timeListened = 0;

      if (close && isLocalSession && !newlyFinished && update.timeListened === 0 && position === lastSentPosition) {
        return lastRequest;
      }
      lastSentPosition = position;

      const isFinished = finishedAt !== null;
      const finishedLibraryItemId = isFinished && !finishConfirmed ? libraryItemId : undefined;
      const enqueue = () => {
        if (!isFinished && finishedAt !== null) return;
        callbacks.current.onOfflineProgress?.({
          ...update,
          libraryItemId,
          sessionId,
          timestamp,
          ...(close && !isLocalSession ? { closeSession: true } : {}),
          ...(isFinished ? { isFinished: true } : {}),
        });
      };
      if (!navigator.onLine || isLocalSession) {
        enqueue();
        return lastRequest;
      }

      const request = close
        ? api.closeSession(sessionId, { ...update, finishedLibraryItemId })
        : api.syncSession(sessionId, position, update.timeListened, duration, keepalive, finishedLibraryItemId);
      lastRequest = request.then(() => {
        if (finishedLibraryItemId) finishConfirmed = true;
      }, enqueue);
      return lastRequest;
    }

    function close() {
      return sendProgress(position, true, true, hasPlayed && callbacks.current.shouldFinish(position));
    }

    return {
      recordPosition,
      getPosition() {
        return { currentTime: position, lastUpdate, revision };
      },
      adoptPosition(remote: PlaybackPosition) {
        position = remote.currentTime;
        lastSentPosition = position;
        lastUpdate = remote.lastUpdate;
        sample = null;
        revision++;
      },
      start(position: number, rate: number) {
        hasPlayed = true;
        if (sample) recordPosition(position, rate);
        sample = { position, at: Date.now(), rate };
      },
      stop() {
        sample = null;
      },
      sync(time = position, keepalive = false) {
        sendProgress(time, false, keepalive);
      },
      pause() {
        return sendProgress(position, false, false, callbacks.current.shouldFinish(position));
      },
      finish() {
        return sendProgress(duration, false, false, true);
      },
      isFinished() {
        return finishedAt !== null;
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
  }, [sessionId, libraryItemId, currentTime, duration, positionUpdatedAt]);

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
    connection?.addEventListener?.('change', schedule);
    return () => {
      connection?.removeEventListener?.('change', schedule);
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
