import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Bookmark,
  CheckCircle2,
  Headphones,
  Loader2,
  Play,
  Search,
  X,
} from 'lucide-react';
import {
  parseSeriesLabel,
  type AuthUser,
  BrowseCategory,
  BrowseFeed,
  CatalogBook,
  Edition,
  GrabJob,
  HomeFeed,
  LibraryItem,
  OfflineDownloadRecord,
  PlaybackSession,
  PlayQueueItem,
  SavedBook,
  UserPreferences,
  UserPreferencesPatch,
} from '@audiostream/shared';
import { api, ApiError, AUTH_EXPIRED_EVENT, formatDuration } from './api';
import { AudioPlayer } from './components/AudioPlayer';
import { BookDetailModal } from './components/BookDetailModal';
import { CatalogCollectionView } from './components/CatalogCollectionView';
import {
  BottomNav,
  type ActivePlaybackState,
  type NavTab,
} from './components/BottomNav';
import { BrowseView } from './components/BrowseView';
import { CatalogCard } from './components/CatalogCard';
import { LoginView } from './components/LoginView';
import { SavedView } from './components/SavedView';
import { SettingsView } from './components/SettingsView';
import {
  downloadLibraryItem,
  getOfflinePlaybackSession,
  getOfflineStorageEstimate,
  removeDownloadedItem,
} from './offline/downloadManager';
import {
  enqueueOfflineMutation,
  getLastKnownUser,
  isOfflineOrNetworkError,
  readOfflineMutations,
  readOfflineSnapshot,
  setLastKnownUser,
  writeOfflineSnapshot,
} from './offline/offlineStore';
import { flushOfflineSync } from './offline/syncManager';
import { applyTheme, getStoredTheme } from './theme';

function makeDefaultPreferences(): UserPreferences {
  return {
    theme: getStoredTheme(),
    defaultSpeed: 1,
    skipForwardSeconds: 30,
    skipBackSeconds: 15,
    updatedAt: 0,
  };
}

export function App() {
  const [user, setUser] = useState<AuthUser | null>(null);
  const [authChecked, setAuthChecked] = useState(false);
  const [authUnavailable, setAuthUnavailable] = useState(false);

  const [activeTab, setActiveTab] = useState<NavTab>('home');
  const [preferences, setPreferences] = useState<UserPreferences>(
    makeDefaultPreferences
  );
  const [syncingPrefs, setSyncingPrefs] = useState(false);

  const [home, setHome] = useState<HomeFeed | null>(null);
  const [loadingHome, setLoadingHome] = useState(false);

  const [browseFeed, setBrowseFeed] = useState<BrowseFeed | null>(null);
  const [loadingBrowse, setLoadingBrowse] = useState(false);
  const [activeCategory, setActiveCategory] = useState<BrowseCategory | null>(
    null
  );
  const [categoryResults, setCategoryResults] = useState<CatalogBook[] | null>(
    null
  );
  const [loadingCategory, setLoadingCategory] = useState(false);

  const [query, setQuery] = useState('');
  const [searchResults, setSearchResults] = useState<CatalogBook[] | null>(
    null
  );
  const [searching, setSearching] = useState(false);

  const [selectedBook, setSelectedBook] = useState<CatalogBook | null>(null);
  const [savedItems, setSavedItems] = useState<SavedBook[]>([]);
  const [queue, setQueue] = useState<PlayQueueItem[]>([]);
  const [queueOverridden, setQueueOverridden] = useState(false);
  const [queueUpdatedAt, setQueueUpdatedAt] = useState(0);
  const [downloads, setDownloads] = useState<OfflineDownloadRecord[]>([]);
  const [downloadingItemId, setDownloadingItemId] = useState<string | null>(
    null
  );
  const [downloadProgress, setDownloadProgress] = useState(0);
  const [storageUsage, setStorageUsage] = useState<{
    totalBytes: number;
    downloadCount: number;
    quotaBytes: number | null;
  }>({ totalBytes: 0, downloadCount: 0, quotaBytes: null });
  const [isOnline, setIsOnline] = useState(() =>
    typeof navigator !== 'undefined' ? navigator.onLine : true
  );
  const [pendingSyncCount, setPendingSyncCount] = useState(0);
  const [catalogView, setCatalogView] = useState<{
    type: 'author' | 'series';
    name: string;
  } | null>(null);
  const [catalogItems, setCatalogItems] = useState<CatalogBook[]>([]);
  const [catalogLoading, setCatalogLoading] = useState(false);
  const [catalogError, setCatalogError] = useState<string | null>(null);
  const [activeGrab, setActiveGrab] = useState<GrabJob | null>(null);
  const [session, setSession] = useState<PlaybackSession | null>(null);
  const [playerExpanded, setPlayerExpanded] = useState(false);
  const [playbackState, setPlaybackState] = useState<ActivePlaybackState>({
    playing: false,
    globalTime: 0,
    duration: 0,
  });
  const [notice, setNotice] = useState<string | null>(null);

  const eventSourceRef = useRef<EventSource | null>(null);
  const preGrabEsRef = useRef<EventSource | null>(null);
  const selectedBookRef = useRef<CatalogBook | null>(null);
  selectedBookRef.current = selectedBook;
  const queueRef = useRef<PlayQueueItem[]>(queue);
  queueRef.current = queue;
  const savedItemsRef = useRef<SavedBook[]>(savedItems);
  savedItemsRef.current = savedItems;
  const queueOverriddenRef = useRef<boolean>(queueOverridden);
  queueOverriddenRef.current = queueOverridden;
  const preGrabbedBookIdsRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    applyTheme(preferences.theme);
  }, [preferences.theme]);

  const loadPreferencesFromServer = useCallback(async () => {
    setSyncingPrefs(true);
    try {
      const res = await api.getPreferences();
      setPreferences(res.preferences);
      applyTheme(res.preferences.theme);
    } catch {
      // Keep local preferences if offline/unavailable
    } finally {
      setSyncingPrefs(false);
    }
  }, []);

  const refreshStorageUsage = useCallback(
    async (nextDownloads: OfflineDownloadRecord[]) => {
      const est = await getOfflineStorageEstimate(nextDownloads);
      setStorageUsage(est);
    },
    []
  );

  const performReconnectSync = useCallback(async () => {
    if (!user) return;
    setSyncingPrefs(true);
    try {
      const reconciled = await flushOfflineSync({
        userId: user.id,
        preferences,
        queue: {
          items: queueRef.current,
          overridden: queueOverriddenRef.current,
          updatedAt: queueUpdatedAt,
        },
        saved: savedItems,
      });
      setPreferences(reconciled.preferences);
      applyTheme(reconciled.preferences.theme);
      setQueue(reconciled.queue.items);
      setQueueOverridden(reconciled.queue.overridden);
      setQueueUpdatedAt(reconciled.queue.updatedAt);
      setSavedItems(reconciled.saved);
      setPendingSyncCount(readOfflineMutations(user.id).length);
    } catch {
      // Will retry on next reconnect or manual sync
    } finally {
      setSyncingPrefs(false);
    }
  }, [user, preferences, queueUpdatedAt, savedItems]);

  useEffect(() => {
    const handleOnline = () => {
      setIsOnline(true);
      void performReconnectSync();
    };
    const handleOffline = () => {
      setIsOnline(false);
    };
    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
    };
  }, [performReconnectSync]);

  const checkAuth = useCallback(async () => {
    setAuthChecked(false);
    setAuthUnavailable(false);
    try {
      const { user } = await api.me();
      setUser(user);
      setLastKnownUser(user);
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) {
        setLastKnownUser(null);
        setUser(null);
      } else {
        const cachedUser = getLastKnownUser();
        setUser(cachedUser);
        setAuthUnavailable(!cachedUser);
      }
    } finally {
      setAuthChecked(true);
    }
  }, []);

  useEffect(() => {
    void checkAuth();
  }, [checkAuth]);

  useEffect(() => {
    if (!user) return;
    const snap = readOfflineSnapshot(user.id);
    if (snap.preferences) {
      setPreferences(snap.preferences);
      applyTheme(snap.preferences.theme);
    }
    if (snap.home) setHome(snap.home);
    if (snap.saved.length > 0) setSavedItems(snap.saved);
    if (snap.queue.items.length > 0 || snap.queue.updatedAt > 0) {
      setQueue(snap.queue.items);
      setQueueOverridden(snap.queue.overridden);
      setQueueUpdatedAt(snap.queue.updatedAt);
    }
    setDownloads(snap.downloads);
    void refreshStorageUsage(snap.downloads);

    const pending = readOfflineMutations(user.id);
    setPendingSyncCount(pending.length);

    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      setLoadingHome(false);
      return;
    }

    setLoadingHome(true);
    if (pending.length > 0) {
      void flushOfflineSync({
        userId: user.id,
        preferences: snap.preferences ?? preferences,
        queue: snap.queue,
        saved: snap.saved,
      })
        .then((reconciled) => {
          setPreferences(reconciled.preferences);
          applyTheme(reconciled.preferences.theme);
          setQueue(reconciled.queue.items);
          setQueueOverridden(reconciled.queue.overridden);
          setQueueUpdatedAt(reconciled.queue.updatedAt);
          setSavedItems(reconciled.saved);
          setPendingSyncCount(readOfflineMutations(user.id).length);
        })
        .catch(() => {});
    } else {
      void loadPreferencesFromServer();
      api
        .getSaved()
        .then((res) => setSavedItems(res.items ?? []))
        .catch(() => {});
      api
        .getQueue()
        .then((res) => {
          setQueue(res.items ?? []);
          setQueueOverridden(Boolean(res.overridden));
          setQueueUpdatedAt(res.updatedAt ?? 0);
        })
        .catch(() => {});
    }
    api
      .home()
      .then((feed) => {
        setHome(feed);
        writeOfflineSnapshot(user.id, { home: feed });
      })
      .catch(() => {})
      .finally(() => setLoadingHome(false));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user, loadPreferencesFromServer, refreshStorageUsage]);

  useEffect(() => {
    if (!user) return;
    writeOfflineSnapshot(user.id, {
      user,
      preferences,
      saved: savedItems,
      queue: {
        items: queue,
        overridden: queueOverridden,
        updatedAt: queueUpdatedAt,
      },
    });
  }, [user, preferences, savedItems, queue, queueOverridden, queueUpdatedAt]);

  useEffect(() => {
    if (!user || activeTab !== 'browse' || browseFeed !== null) return;
    setLoadingBrowse(true);
    api
      .browse()
      .then(setBrowseFeed)
      .catch(() => {})
      .finally(() => setLoadingBrowse(false));
  }, [user, activeTab, browseFeed]);

  useEffect(() => {
    if (!activeCategory) {
      setCategoryResults(null);
      setLoadingCategory(false);
      return;
    }
    let cancelled = false;
    setLoadingCategory(true);
    api
      .browseCategory(activeCategory.id)
      .then((res) => {
        if (!cancelled) setCategoryResults(res.items);
      })
      .catch(() => {
        if (!cancelled) setCategoryResults([]);
      })
      .finally(() => {
        if (!cancelled) setLoadingCategory(false);
      });
    return () => {
      cancelled = true;
    };
  }, [activeCategory]);

  useEffect(() => {
    const trimmed = query.trim();
    if (!trimmed) {
      setSearchResults(null);
      setSearching(false);
      return;
    }
    setSearching(true);
    const timer = setTimeout(() => {
      api
        .search(trimmed)
        .then((res) => setSearchResults(res.items))
        .catch(() => setSearchResults([]))
        .finally(() => setSearching(false));
    }, 300);
    return () => clearTimeout(timer);
  }, [query]);

  useEffect(() => {
    return () => {
      eventSourceRef.current?.close();
      preGrabEsRef.current?.close();
    };
  }, []);

  async function handleUpdatePreferences(patch: UserPreferencesPatch) {
    const now = Date.now();
    const optimistic: UserPreferences = {
      ...preferences,
      ...patch,
      updatedAt: now,
    };
    setPreferences(optimistic);
    if (patch.theme) {
      applyTheme(patch.theme);
    }

    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      if (user) {
        const next = enqueueOfflineMutation(user.id, {
          id: `pref-${now}`,
          type: 'preferences',
          patch,
          timestamp: now,
        });
        setPendingSyncCount(next.length);
      }
      return;
    }

    try {
      const res = await api.updatePreferences(patch);
      setPreferences(res.preferences);
      applyTheme(res.preferences.theme);
    } catch (err) {
      if (user && isOfflineOrNetworkError(err)) {
        const next = enqueueOfflineMutation(user.id, {
          id: `pref-${now}`,
          type: 'preferences',
          patch,
          timestamp: now,
        });
        setPendingSyncCount(next.length);
      }
    }
  }

  async function maybeAutoEnqueueSeries(
    book?: CatalogBook | null,
    seriesName?: string | null,
    currentLibraryItemId?: string
  ) {
    if (queueOverriddenRef.current) return;

    const primarySeries =
      book?.series[0] ?? (seriesName ? parseSeriesLabel(seriesName) : null);
    if (!primarySeries || !primarySeries.title) return;

    try {
      const res = await api.series(primarySeries.title);
      if (queueOverriddenRef.current) return;

      const currentSeqNum = primarySeries.seq
        ? Number(primarySeries.seq)
        : Number.NaN;
      const currentIdx = res.items.findIndex(
        (b) =>
          (book && b.id === book.id) ||
          (currentLibraryItemId && b.libraryItemId === currentLibraryItemId)
      );

      const remaining = res.items.filter((candidate, idx) => {
        if (book && candidate.id === book.id) return false;
        if (
          currentLibraryItemId &&
          candidate.libraryItemId === currentLibraryItemId
        ) {
          return false;
        }
        const matchSeries = candidate.series.find(
          (s) =>
            s.title.toLowerCase() === primarySeries.title.toLowerCase()
        );
        if (!Number.isNaN(currentSeqNum) && matchSeries?.seq) {
          const candidateSeqNum = Number(matchSeries.seq);
          if (!Number.isNaN(candidateSeqNum)) {
            return candidateSeqNum > currentSeqNum;
          }
        }
        return currentIdx >= 0 ? idx > currentIdx : false;
      });

      if (remaining.length === 0) return;

      const now = Date.now();
      const nextQueue: PlayQueueItem[] = remaining.map((b, i) => ({
        book: b,
        edition: b.defaultEdition,
        addedAt: now + i,
        source: 'series',
      }));
      setQueue(nextQueue);
      const savedState = await api.replaceQueue(nextQueue, false);
      setQueue(savedState.items);
      setQueueOverridden(savedState.overridden);
    } catch {
      // Ignore transient series fetch failure
    }
  }

  async function playLibraryItem(
    itemId: string,
    book?: CatalogBook | null,
    options?: { skipAutoSeries?: boolean; seriesName?: string | null }
  ) {
    const launchSession = (nextSession: PlaybackSession) => {
      setSession(nextSession);
      setPlaybackState({
        playing: false,
        globalTime: nextSession.currentTime,
        duration: nextSession.duration,
      });
      setSelectedBook(null);
      setSavedItems((prev) =>
        prev.flatMap((item) => {
          if (item.unstartedGrab?.libraryItemId !== itemId) return [item];
          if (!item.isBookmarked) return [];
          return [{ ...item, unstartedGrab: null }];
        })
      );
    };

    if (typeof navigator !== 'undefined' && navigator.onLine === false && user) {
      const offlineSession = getOfflinePlaybackSession(user.id, itemId);
      if (offlineSession) {
        launchSession(offlineSession);
        return;
      }
      setNotice('Offline: download this audiobook while online to play.');
      setTimeout(() => setNotice(null), 2500);
      return;
    }

    try {
      const res = await api.startPlay(itemId);
      launchSession(res.session);
      if (!options?.skipAutoSeries) {
        void maybeAutoEnqueueSeries(book, options?.seriesName, itemId);
      }
    } catch (err) {
      if (user && isOfflineOrNetworkError(err)) {
        const offlineSession = getOfflinePlaybackSession(user.id, itemId);
        if (offlineSession) {
          launchSession(offlineSession);
          return;
        }
      }
      console.error('Failed to start playback:', err);
    }
  }

  function queueOfflineReplace(nextItems: PlayQueueItem[], overridden: boolean) {
    const now = Date.now();
    setQueueUpdatedAt(now);
    if (!user) return;
    const next = enqueueOfflineMutation(user.id, {
      id: `queue-${now}`,
      type: 'queue_replace',
      items: nextItems,
      overridden,
      timestamp: now,
    });
    setPendingSyncCount(next.length);
  }

  async function handleAddToQueue(book: CatalogBook, edition: Edition) {
    const alreadyInQueue = queueRef.current.some((q) => q.book.id === book.id);
    setQueueOverridden(true);
    const nextQueue = alreadyInQueue
      ? queueRef.current
      : [
          ...queueRef.current,
          { book, edition, addedAt: Date.now(), source: 'manual' as const },
        ];
    if (!alreadyInQueue) {
      setQueue(nextQueue);
    }
    setNotice('Added to Play Queue.');
    setTimeout(() => setNotice(null), 2000);
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      queueOfflineReplace(nextQueue, true);
      return;
    }
    try {
      const state = await api.addToQueue(book, edition, 'manual');
      setQueue(state.items);
      setQueueOverridden(state.overridden);
      setQueueUpdatedAt(state.updatedAt);
    } catch (err) {
      if (isOfflineOrNetworkError(err)) {
        queueOfflineReplace(nextQueue, true);
      }
    }
  }

  async function handleReorderQueue(nextQueue: PlayQueueItem[]) {
    setQueue(nextQueue);
    setQueueOverridden(true);
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      queueOfflineReplace(nextQueue, true);
      return;
    }
    try {
      const state = await api.replaceQueue(nextQueue, true);
      setQueue(state.items);
      setQueueOverridden(state.overridden);
      setQueueUpdatedAt(state.updatedAt);
    } catch (err) {
      if (isOfflineOrNetworkError(err)) {
        queueOfflineReplace(nextQueue, true);
      }
    }
  }

  async function handleRemoveFromQueue(bookId: string) {
    const nextQueue = queueRef.current.filter((item) => item.book.id !== bookId);
    setQueue(nextQueue);
    setQueueOverridden(true);
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      queueOfflineReplace(nextQueue, true);
      return;
    }
    try {
      const state = await api.removeFromQueue(bookId, false);
      setQueue(state.items);
      setQueueOverridden(state.overridden);
      setQueueUpdatedAt(state.updatedAt);
    } catch (err) {
      if (isOfflineOrNetworkError(err)) {
        queueOfflineReplace(nextQueue, true);
      }
    }
  }

  async function handleClearQueue() {
    setQueue([]);
    setQueueOverridden(true);
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      queueOfflineReplace([], true);
      return;
    }
    try {
      const state = await api.clearQueue();
      setQueue(state.items);
      setQueueOverridden(state.overridden);
      setQueueUpdatedAt(state.updatedAt);
    } catch (err) {
      if (isOfflineOrNetworkError(err)) {
        queueOfflineReplace([], true);
      }
    }
  }

  function handlePlayQueueItem(item: PlayQueueItem) {
    setQueue((prev) => prev.filter((q) => q.book.id !== item.book.id));
    void api.removeFromQueue(item.book.id, true).catch(() => {});

    const resolvedId = item.book.libraryItemId ?? item.edition.libraryItemId;
    if (resolvedId) {
      void playLibraryItem(resolvedId, item.book, { skipAutoSeries: true });
      return;
    }

    const existingGrab = savedItemsRef.current.find(
      (s) => s.id === item.book.id
    )?.unstartedGrab;
    if (existingGrab && existingGrab.status !== 'failed') {
      if (existingGrab.status === 'ready' && existingGrab.libraryItemId) {
        void playLibraryItem(existingGrab.libraryItemId, item.book, {
          skipAutoSeries: true,
        });
      } else {
        setActiveGrab(existingGrab);
        attachGrabEventSource(existingGrab, item.book, {
          playOnReady: true,
          forcePlay: true,
        });
      }
      return;
    }

    void handleGrabEdition(item.book.title, item.edition, item.book, {
      playOnReady: true,
      forcePlay: true,
    });
  }

  function handleNearEnd() {
    const nextItem = queueRef.current[0];
    if (!nextItem) return;
    const owned = Boolean(
      nextItem.book.libraryItemId ??
        nextItem.edition.libraryItemId ??
        nextItem.book.inLibrary
    );
    if (owned) return;
    if (preGrabbedBookIdsRef.current.has(nextItem.book.id)) return;

    preGrabbedBookIdsRef.current.add(nextItem.book.id);
    void handleGrabEdition(
      nextItem.book.title,
      nextItem.edition ?? nextItem.book.defaultEdition,
      nextItem.book,
      { playOnReady: false, background: true }
    );
  }

  function handleBookEnded() {
    const nextItem = queueRef.current[0];
    if (!nextItem) return;
    handlePlayQueueItem(nextItem);
  }

  async function handleToggleSave(book: CatalogBook) {
    const currentlySaved = savedItems.some(
      (item) => item.id === book.id && item.isBookmarked
    );
    const now = Date.now();

    if (currentlySaved) {
      setSavedItems((prev) =>
        prev.flatMap((item) => {
          if (item.id !== book.id) return [item];
          if (item.unstartedGrab) {
            return [{ ...item, isBookmarked: false, updatedAt: now }];
          }
          return [];
        })
      );
      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        if (user) {
          const next = enqueueOfflineMutation(user.id, {
            id: `unsave-${book.id}-${now}`,
            type: 'unsave_book',
            bookId: book.id,
            timestamp: now,
          });
          setPendingSyncCount(next.length);
        }
        return;
      }
      try {
        const res = await api.unsaveBook(book.id);
        setSavedItems((prev) => {
          const rest = prev.filter((item) => item.id !== book.id);
          return res.item ? [res.item, ...rest] : rest;
        });
      } catch (err) {
        if (user && isOfflineOrNetworkError(err)) {
          const next = enqueueOfflineMutation(user.id, {
            id: `unsave-${book.id}-${now}`,
            type: 'unsave_book',
            bookId: book.id,
            timestamp: now,
          });
          setPendingSyncCount(next.length);
        }
      }
      return;
    }

    setSavedItems((prev) => {
      const existing = prev.find((item) => item.id === book.id);
      if (existing) {
        return prev.map((item) =>
          item.id === book.id
            ? { ...item, book, isBookmarked: true, updatedAt: now }
            : item
        );
      }
      return [
        {
          id: book.id,
          book,
          isBookmarked: true,
          unstartedGrab: null,
          savedAt: now,
          updatedAt: now,
        },
        ...prev,
      ];
    });

    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      if (user) {
        const next = enqueueOfflineMutation(user.id, {
          id: `save-${book.id}-${now}`,
          type: 'save_book',
          book,
          timestamp: now,
        });
        setPendingSyncCount(next.length);
      }
      return;
    }

    try {
      const res = await api.saveBook(book);
      setSavedItems((prev) => [
        res.item,
        ...prev.filter((item) => item.id !== book.id),
      ]);
    } catch (err) {
      if (user && isOfflineOrNetworkError(err)) {
        const next = enqueueOfflineMutation(user.id, {
          id: `save-${book.id}-${now}`,
          type: 'save_book',
          book,
          timestamp: now,
        });
        setPendingSyncCount(next.length);
      }
    }
  }

  async function handleDownloadItem(itemId: string, book?: CatalogBook | null) {
    if (!user) return;
    const targetBook: CatalogBook = book ?? {
      id: `item::${itemId}`,
      title: session?.libraryItemId === itemId ? session.title : 'Audiobook',
      subtitle: null,
      authors:
        session?.libraryItemId === itemId ? [session.authorName] : [],
      series: [],
      summary: null,
      coverUrl: session?.libraryItemId === itemId ? session.coverUrl : null,
      inLibrary: true,
      libraryItemId: itemId,
      defaultEdition: {
        asins: [],
        primaryAsin: itemId,
        title:
          session?.libraryItemId === itemId ? session.title : 'Audiobook',
        narrators:
          session?.libraryItemId === itemId && session.narratorName
            ? [session.narratorName]
            : [],
        isGraphicAudio: false,
        isUnabridged: true,
        isUsaRegion: true,
        releaseDate: null,
        minutes: session?.duration ? Math.round(session.duration / 60) : null,
        partCount: 1,
        coverUrl: null,
        libraryItemId: itemId,
      },
      editions: [],
    };

    setDownloadingItemId(itemId);
    setDownloadProgress(0);
    try {
      const record = await downloadLibraryItem(
        user.id,
        targetBook,
        itemId,
        (pct) => setDownloadProgress(pct)
      );
      setDownloads((prev) => {
        const next = [
          record,
          ...prev.filter((d) => d.libraryItemId !== itemId),
        ];
        void refreshStorageUsage(next);
        return next;
      });
      setNotice(`Downloaded "${record.book.title}" for offline playback.`);
      setTimeout(() => setNotice(null), 2500);
    } catch {
      setNotice('Failed to download audiobook for offline playback.');
      setTimeout(() => setNotice(null), 2500);
    } finally {
      setDownloadingItemId(null);
      setDownloadProgress(0);
    }
  }

  async function handleRemoveDownload(itemId: string) {
    if (!user) return;
    const next = await removeDownloadedItem(user.id, itemId);
    setDownloads(next);
    void refreshStorageUsage(next);
    setNotice('Removed offline download.');
    setTimeout(() => setNotice(null), 2000);
  }

  function handleOfflineProgress(info: {
    libraryItemId: string;
    sessionId: string;
    currentTime: number;
    timeListened: number;
    duration: number;
  }) {
    if (!user) return;
    const now = Date.now();
    const next = enqueueOfflineMutation(user.id, {
      id: `prog-${info.libraryItemId}`,
      type: 'playback_progress',
      libraryItemId: info.libraryItemId,
      sessionId: info.sessionId,
      currentTime: info.currentTime,
      timeListened: info.timeListened,
      duration: info.duration,
      timestamp: now,
    });
    setPendingSyncCount(next.length);
  }

  function upsertSavedGrab(book: CatalogBook, job: GrabJob) {
    const now = Date.now();
    setSavedItems((prev) => {
      const existing = prev.find(
        (item) => item.id === book.id || item.unstartedGrab?.id === job.id
      );
      if (existing) {
        return prev.map((item) =>
          item.id === existing.id
            ? { ...item, unstartedGrab: job, updatedAt: now }
            : item
        );
      }
      return [
        {
          id: book.id,
          book,
          isBookmarked: false,
          unstartedGrab: job,
          savedAt: now,
          updatedAt: now,
        },
        ...prev,
      ];
    });
  }

  function attachGrabEventSource(
    job: GrabJob,
    targetBook: CatalogBook,
    options?: { playOnReady?: boolean; background?: boolean; forcePlay?: boolean }
  ) {
    const playOnReady = options?.playOnReady ?? true;
    const background = options?.background ?? false;
    const forcePlay = options?.forcePlay ?? false;

    if (background) {
      preGrabEsRef.current?.close();
    } else {
      eventSourceRef.current?.close();
    }

    const es = new EventSource(`/api/jobs/${job.id}/events`, {
      withCredentials: true,
    });
    if (background) {
      preGrabEsRef.current = es;
    } else {
      eventSourceRef.current = es;
    }

    es.onmessage = (ev) => {
      const updated = JSON.parse(ev.data) as GrabJob;
      if (!background) {
        setActiveGrab(updated);
      }
      upsertSavedGrab(targetBook, updated);
      if (updated.status === 'ready' && updated.libraryItemId) {
        es.close();
        if (!background) {
          setActiveGrab(null);
        }
        setQueue((prev) =>
          prev.map((q) =>
            q.book.id === targetBook.id
              ? {
                  ...q,
                  book: {
                    ...q.book,
                    inLibrary: true,
                    libraryItemId: updated.libraryItemId,
                  },
                  edition: {
                    ...q.edition,
                    libraryItemId: updated.libraryItemId,
                  },
                }
              : q
          )
        );
        if (
          playOnReady &&
          (forcePlay || selectedBookRef.current?.id === targetBook.id)
        ) {
          void playLibraryItem(updated.libraryItemId, targetBook);
        }
        api.home().then(setHome).catch(() => {});
      } else if (updated.status === 'failed') {
        es.close();
      }
    };

    es.onerror = () => {
      es.close();
    };
  }

  async function handleGrabEdition(
    title: string,
    edition: Edition,
    book?: CatalogBook,
    options?: { playOnReady?: boolean; background?: boolean; forcePlay?: boolean }
  ) {
    const background = options?.background ?? false;

    const targetBook: CatalogBook = book ??
      selectedBook ?? {
        id: `grab::${edition.primaryAsin}`,
        title,
        subtitle: null,
        authors: [],
        series: [],
        summary: null,
        coverUrl: edition.coverUrl,
        inLibrary: false,
        libraryItemId: null,
        defaultEdition: edition,
        editions: [edition],
      };

    try {
      const { job } = await api.startGrab(title, edition.asins, targetBook);
      if (!background) {
        setActiveGrab(job);
      }
      upsertSavedGrab(targetBook, job);
      attachGrabEventSource(job, targetBook, options);
    } catch (err) {
      if (!background) {
        setActiveGrab({
          id: 'error',
          title,
          asins: edition.asins,
          status: 'failed',
          progress: 0,
          message:
            err instanceof Error ? err.message : 'Failed to start download',
          libraryItemId: null,
        });
      }
    }
  }

  const handleSignedOut = useCallback(() => {
    setLastKnownUser(null);
    setUser(null);
    setHome(null);
    setSavedItems([]);
    setQueue([]);
    setQueueOverridden(false);
    preGrabbedBookIdsRef.current.clear();
    setActiveGrab(null);
    setSession(null);
    setPlayerExpanded(false);
    setActiveTab('home');
  }, []);

  useEffect(() => {
    window.addEventListener(AUTH_EXPIRED_EVENT, handleSignedOut);
    return () => window.removeEventListener(AUTH_EXPIRED_EVENT, handleSignedOut);
  }, [handleSignedOut]);

  async function handleLogout() {
    try {
      await api.logout();
      handleSignedOut();
    } catch {
      setNotice('Could not sign out. Try again when Audiobookshelf is available.');
    }
  }

  function handleOpenNowPlaying() {
    if (session) {
      setPlayerExpanded(true);
    } else {
      setNotice('Start an audiobook to open Now Playing.');
      setTimeout(() => setNotice(null), 2500);
    }
  }

  async function refreshHome() {
    try {
      const feed = await api.home();
      setHome(feed);
    } catch {
      // ignore transient refresh failure
    }
  }

  const catalogRequestRef = useRef(0);

  async function openCatalogCollection(type: 'author' | 'series', name: string) {
    const trimmed = name.trim();
    if (!trimmed) return;
    const reqId = ++catalogRequestRef.current;
    setSelectedBook(null);
    setCatalogView({ type, name: trimmed });
    setCatalogItems([]);
    setCatalogLoading(true);
    setCatalogError(null);
    try {
      const items =
        type === 'author'
          ? (await api.author(trimmed)).items
          : (await api.series(trimmed)).items;
      if (catalogRequestRef.current === reqId) {
        setCatalogItems(items);
      }
    } catch (err) {
      if (catalogRequestRef.current === reqId) {
        setCatalogError(
          err instanceof Error ? err.message : 'Failed to load catalog'
        );
      }
    } finally {
      if (catalogRequestRef.current === reqId) {
        setCatalogLoading(false);
      }
    }
  }

  function handleSelectAuthor(author: string) {
    void openCatalogCollection('author', author);
  }

  function handleSelectSeries(seriesTitle: string) {
    void openCatalogCollection('series', seriesTitle);
  }

  function handleSelectTab(tab: NavTab) {
    setCatalogView(null);
    setActiveTab(tab);
  }

  if (!authChecked) {
    return (
      <div className="min-h-dvh flex items-center justify-center bg-[var(--bg-app)]">
        <Loader2 className="w-7 h-7 animate-spin text-[var(--accent)]" />
      </div>
    );
  }

  if (!user) {
    if (authUnavailable) {
      return (
        <div className="min-h-dvh grid place-content-center gap-4 bg-[var(--bg-app)] p-6 text-center text-[var(--text-primary)]">
          <p role="alert">Could not reach Audiobookshelf to check your sign-in.</p>
          <button
            type="button"
            onClick={() => void checkAuth()}
            className="mx-auto rounded-xl bg-[var(--accent)] px-4 py-2 text-[var(--accent-contrast)]"
          >
            Try again
          </button>
        </div>
      );
    }
    return <LoginView onSuccess={setUser} />;
  }

  return (
    <div className="min-h-dvh bg-[var(--bg-app)] text-[var(--text-primary)] pb-28 transition-colors duration-200">
      <main className="max-w-5xl mx-auto px-4 pt-[calc(env(safe-area-inset-top)+1rem)] space-y-6">
        {catalogView ? (
          <CatalogCollectionView
            type={catalogView.type}
            name={catalogView.name}
            items={catalogItems}
            loading={catalogLoading}
            error={catalogError}
            onBack={() => setCatalogView(null)}
            renderCard={(book) => (
              <CatalogCard
                book={book}
                onClick={() => setSelectedBook(book)}
                onSelectAuthor={handleSelectAuthor}
                onSelectSeries={handleSelectSeries}
              />
            )}
          />
        ) : (
          <>
            {activeTab === 'home' && (
          <>
            <header className="flex items-center justify-between">
              <div className="flex items-center gap-2.5">
                <div className="w-9 h-9 rounded-xl bg-[var(--accent-soft)] flex items-center justify-center">
                  <Headphones className="w-5 h-5 text-[var(--accent)]" />
                </div>
                <div>
                  <h1 className="text-xl font-bold tracking-tight text-[var(--text-primary)]">
                    AudioStream
                  </h1>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setActiveTab('browse')}
                aria-label="Search catalog"
                className="p-2.5 rounded-xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer"
              >
                <Search className="w-4 h-4" />
              </button>
            </header>

            {loadingHome && !home ? (
              <div className="flex justify-center py-16">
                <Loader2 className="w-7 h-7 animate-spin text-[var(--accent)]" />
              </div>
            ) : (
              <div className="space-y-8">
                {home && home.continueListening.length > 0 && (
                  <section>
                    <h2 className="text-lg font-bold text-[var(--text-primary)] mb-3">
                      Continue Listening
                    </h2>
                    <div className="flex gap-3.5 overflow-x-auto no-scrollbar pb-2">
                      {home.continueListening.map((item) => (
                        <LibraryCard
                          key={item.id}
                          item={item}
                          onClick={() =>
                            void playLibraryItem(item.id, null, {
                              seriesName: item.seriesName,
                            })
                          }
                        />
                      ))}
                    </div>
                  </section>
                )}

                {home?.recommendationRows?.map((row) => (
                  <CatalogShelf
                    key={row.id}
                    title={row.title}
                    items={row.items}
                    onSelectBook={setSelectedBook}
                    onSelectAuthor={handleSelectAuthor}
                    onSelectSeries={handleSelectSeries}
                  />
                ))}

                {home?.discoverRows.map((row) => (
                  <CatalogShelf
                    key={row.id}
                    title={row.title}
                    items={row.items}
                    onSelectBook={setSelectedBook}
                    onSelectAuthor={handleSelectAuthor}
                    onSelectSeries={handleSelectSeries}
                  />
                ))}
              </div>
            )}
          </>
        )}

        {activeTab === 'browse' && (
          <BrowseView
            query={query}
            onQueryChange={setQuery}
            searchResults={searchResults}
            searching={searching}
            browseFeed={browseFeed}
            loadingBrowse={loadingBrowse}
            activeCategory={activeCategory}
            categoryResults={categoryResults}
            loadingCategory={loadingCategory}
            onSelectCategory={setActiveCategory}
            onSelectBook={setSelectedBook}
            onSelectAuthor={handleSelectAuthor}
            onSelectSeries={handleSelectSeries}
          />
        )}

        {activeTab === 'saved' && (
          <SavedView
            items={savedItems}
            downloads={downloads}
            onSelectBook={setSelectedBook}
            onPlayLibraryItem={(id) => void playLibraryItem(id)}
            onToggleSave={(b) => void handleToggleSave(b)}
            onRemoveDownload={(id) => void handleRemoveDownload(id)}
          />
        )}

        {activeTab === 'settings' && (
          <SettingsView
            user={user}
            preferences={preferences}
            syncing={syncingPrefs}
            downloads={downloads}
            storageUsage={storageUsage}
            isOnline={isOnline}
            pendingSyncCount={pendingSyncCount}
            onUpdatePreferences={(patch) => void handleUpdatePreferences(patch)}
            onSyncNow={() => void performReconnectSync()}
            onRemoveDownload={(id) => void handleRemoveDownload(id)}
            onLogout={() => void handleLogout()}
            onSignedOut={handleSignedOut}
          />
        )}
          </>
        )}
      </main>

      {notice && (
        <div
          role="status"
          className="fixed bottom-24 left-1/2 -translate-x-1/2 z-40 rounded-full bg-[var(--bg-surface-elevated)] border border-[var(--border-subtle)] px-4 py-2 text-xs font-medium text-[var(--text-primary)] shadow-lg"
        >
          {notice}
        </div>
      )}

      {selectedBook && (
        <BookDetailModal
          book={selectedBook}
          activeGrab={activeGrab}
          onClose={() => setSelectedBook(null)}
          onPlayLibraryItem={(id) => void playLibraryItem(id, selectedBook)}
          onGrabEdition={(title, ed) =>
            void handleGrabEdition(title, ed, selectedBook)
          }
          onSelectAuthor={handleSelectAuthor}
          onSelectSeries={handleSelectSeries}
          onAddToQueue={(b, ed) => void handleAddToQueue(b, ed)}
          isInQueue={queue.some((q) => q.book.id === selectedBook.id)}
          isSaved={savedItems.some(
            (item) => item.id === selectedBook.id && item.isBookmarked
          )}
          onToggleSave={(b) => void handleToggleSave(b)}
          onDownload={(id) => void handleDownloadItem(id, selectedBook)}
          onRemoveDownload={(id) => void handleRemoveDownload(id)}
          isDownloaded={downloads.some(
            (d) =>
              d.libraryItemId ===
              (selectedBook.libraryItemId ??
                selectedBook.defaultEdition.libraryItemId)
          )}
          downloading={
            downloadingItemId !== null &&
            downloadingItemId ===
              (selectedBook.libraryItemId ??
                selectedBook.defaultEdition.libraryItemId)
          }
          downloadProgress={downloadProgress}
          onProgressUpdated={() => void refreshHome()}
        />
      )}

      {session && (
        <AudioPlayer
          session={session}
          preferences={preferences}
          expanded={playerExpanded}
          onExpandedChange={setPlayerExpanded}
          onPlaybackStateChange={setPlaybackState}
          queue={queue}
          onAddToQueue={(b, ed) => void handleAddToQueue(b, ed)}
          onReorderQueue={(next) => void handleReorderQueue(next)}
          onRemoveFromQueue={(id) => void handleRemoveFromQueue(id)}
          onClearQueue={() => void handleClearQueue()}
          onPlayQueueItem={handlePlayQueueItem}
          onNearEnd={handleNearEnd}
          onBookEnded={handleBookEnded}
          isDownloaded={downloads.some(
            (d) => d.libraryItemId === session.libraryItemId
          )}
          downloading={downloadingItemId === session.libraryItemId}
          downloadProgress={downloadProgress}
          onDownload={(id) => void handleDownloadItem(id)}
          onOfflineProgress={handleOfflineProgress}
          onClose={() => {
            setSession(null);
            setPlayerExpanded(false);
          }}
        />
      )}

      <BottomNav
        activeTab={activeTab}
        onSelectTab={handleSelectTab}
        session={session}
        playback={playbackState}
        onOpenNowPlaying={handleOpenNowPlaying}
      />
    </div>
  );
}

function CatalogShelf({
  title,
  items,
  onSelectBook,
  onSelectAuthor,
  onSelectSeries,
}: {
  title: string;
  items: CatalogBook[];
  onSelectBook: (book: CatalogBook) => void;
  onSelectAuthor: (author: string) => void;
  onSelectSeries: (seriesTitle: string) => void;
}) {
  return (
    <section>
      <h2 className="text-lg font-bold text-[var(--text-primary)] mb-3">
        {title}
      </h2>
      <div className="flex gap-3.5 overflow-x-auto no-scrollbar pb-2">
        {items.map((book) => (
          <div key={book.id} className="w-36 sm:w-40 shrink-0">
            <CatalogCard
              book={book}
              onClick={() => onSelectBook(book)}
              onSelectAuthor={onSelectAuthor}
              onSelectSeries={onSelectSeries}
            />
          </div>
        ))}
      </div>
    </section>
  );
}

function LibraryCard({
  item,
  onClick,
}: {
  item: LibraryItem;
  onClick: () => void;
}) {
  const pct = item.progress
    ? Math.min(100, Math.round(item.progress.progress * 100))
    : 0;
  return (
    <button
      onClick={onClick}
      className="w-36 sm:w-40 shrink-0 text-left group cursor-pointer"
    >
      <div className="relative aspect-square rounded-2xl overflow-hidden bg-[var(--bg-surface)] border border-[var(--border-subtle)]">
        <img
          src={item.coverUrl}
          alt={item.title}
          loading="lazy"
          className="w-full h-full object-cover group-hover:scale-105 transition duration-300"
        />
        <div className="absolute inset-0 bg-gradient-to-t from-black/70 via-transparent to-transparent flex items-end justify-end p-2.5">
          <span className="w-8 h-8 rounded-full bg-[var(--accent)] text-[var(--accent-contrast)] flex items-center justify-center shadow-lg">
            <Play className="w-4 h-4 fill-current ml-0.5" />
          </span>
        </div>
        {pct > 0 && (
          <div className="absolute bottom-0 inset-x-0 h-1 bg-zinc-800/90">
            <div
              className="h-full bg-[var(--accent)]"
              style={{ width: `${pct}%` }}
            />
          </div>
        )}
      </div>
      <p className="text-sm font-semibold text-[var(--text-primary)] mt-2 truncate">
        {item.title}
      </p>
      <p className="text-xs text-[var(--text-secondary)] truncate">
        {item.authorName}
      </p>
      {item.duration > 0 && (
        <p className="text-[11px] text-[var(--text-muted)] mt-0.5">
          {formatDuration(item.duration)}
        </p>
      )}
    </button>
  );
}

