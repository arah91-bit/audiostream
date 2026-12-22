import { useCallback, useRef, useState } from 'react';
import type { HomeFeed, LibraryItem, PlaybackSession } from '@audiostream/shared';
import { api } from './api';
import { readOfflineMutations, readOfflineSnapshot, writeOfflineSnapshot } from './offline/offlineStore';

function orderedHome(feed: HomeFeed) {
  return {
    ...feed,
    continueListening: [...feed.continueListening].sort((a, b) =>
      (b.progress?.lastUpdate ?? 0) - (a.progress?.lastUpdate ?? 0)),
  };
}

function withPlayback(feed: HomeFeed, item: LibraryItem): HomeFeed {
  const others = feed.continueListening.filter((book) => book.id !== item.id);
  const history = feed.listeningHistory.filter((book) => book.id !== item.id);
  return item.progress?.isFinished
    ? { ...feed, continueListening: others, listeningHistory: [item, ...history] }
    : { ...feed, continueListening: [item, ...others], listeningHistory: history };
}

function findBook(feed: HomeFeed, id: string) {
  return feed.continueListening.find(item => item.id === id) ?? feed.listeningHistory.find(item => item.id === id);
}

export function queuedResumeTime(listenerId: string, item: LibraryItem) {
  const progress = item.progress;
  if (!progress) return;
  const queued = readOfflineMutations(listenerId).some(change =>
    (change.type === 'playback_progress' || (change.type === 'playback_close' && change.checkpoint)) &&
    change.libraryItemId === item.id && change.timestamp === progress.lastUpdate
  );
  return queued ? progress.currentTime : undefined;
}

export function useHomeFeed(listenerId: string, needsSignIn: boolean) {
  const [home, setHome] = useState(() => {
    const cached = readOfflineSnapshot(listenerId).home;
    return cached && orderedHome(cached);
  });
  const current = useRef(home);
  const local = useRef<LibraryItem | null>(null);
  const pendingRefresh = useRef<Promise<void> | null>(null);

  const publish = useCallback((feed: HomeFeed) => {
    const ordered = orderedHome(feed);
    current.current = ordered;
    setHome(ordered);
    void writeOfflineSnapshot(listenerId, { home: ordered });
  }, [listenerId]);

  const refreshHome = useCallback((resetItemId?: string) => {
    if (resetItemId && local.current?.id === resetItemId) local.current = null;
    if (needsSignIn || navigator.onLine === false) return;
    const request = api.home().then((feed) => {
      if (pendingRefresh.current !== request) return;
      // A pause or seek can race the upload of its checkpoint to Audiobookshelf.
      const cached = current.current?.continueListening[0];
      const pending = local.current ?? (cached && queuedResumeTime(listenerId, cached) !== undefined ? cached : null);
      if (pending?.progress) {
        const remote = findBook(feed, pending.id)?.progress;
        if (remote && remote.lastUpdate >= pending.progress.lastUpdate) local.current = null;
        else feed = withPlayback(feed, pending);
      }
      publish(feed);
    }).catch(() => {
      // Keep the most recent usable Home when disconnected.
    }).finally(() => {
      if (pendingRefresh.current === request) pendingRefresh.current = null;
    });
    pendingRefresh.current = request;
    return request;
  }, [listenerId, needsSignIn, publish]);

  async function latestResumeItem() {
    // A tap can land on the cached card while Home is refreshing. Give the
    // server a chance to catch up without blocking offline playback indefinitely.
    if (!needsSignIn && navigator.onLine !== false) {
      let timeout: ReturnType<typeof setTimeout>;
      await Promise.race([
        pendingRefresh.current ?? refreshHome(),
        new Promise<void>(resolve => { timeout = setTimeout(resolve, 2000); }),
      ]).finally(() => clearTimeout(timeout));
    }
    return current.current?.continueListening[0];
  }

  const recordPlayback = useCallback((session: PlaybackSession, currentTime: number, lastUpdate: number) => {
    const feed = current.current ?? { continueListening: [], listeningHistory: [], discoverRows: [] };
    const { libraryItemId: id, title, authorName, narratorName, seriesName, coverUrl, duration } = session;
    const existing = findBook(feed, id);
    if ((existing?.progress?.lastUpdate ?? 0) > lastUpdate) return;
    const item = {
      ...existing, id, title, authorName, narratorName, duration, coverUrl,
      subtitle: existing?.subtitle ?? null, seriesName: seriesName ?? existing?.seriesName ?? null,
      progress: {
        currentTime, duration, lastUpdate,
        progress: duration > 0 ? currentTime / duration : 0,
        isFinished: duration > 0 && currentTime >= duration,
      },
    };
    local.current = item;
    publish(withPlayback(feed, item));
  }, [publish]);

  const removeFromHome = useCallback((itemId: string) => {
    if (local.current?.id === itemId) local.current = null;
    const feed = current.current;
    if (feed) publish({ ...feed, continueListening: feed.continueListening.filter(item => item.id !== itemId) });
  }, [publish]);
  return { home, refreshHome, recordPlayback, latestResumeItem, removeFromHome };
}
