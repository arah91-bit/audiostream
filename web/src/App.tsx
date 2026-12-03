import { genreBrowseCategory } from '@audiostream/shared';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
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
  normalizeSeriesKey,
  type AuthUser,
  type BookRating,
  BrowseCategory,
  BrowseFeed,
  CatalogBook,
  CatalogCollectionType,
  CatalogSortOption,
  Edition,
  GrabJob,
  HomeFeed,
  LibraryItem,
  type ListeningEvent,
  OfflineDownloadRecord,
  PlaybackSession,
  PlayQueueItem,
  SavedBook,
  type SeriesCharacterNote,
  UserPreferences,
  UserPreferencesPatch,
} from '@audiostream/shared';
import {
  api,
  ApiError,
  AUTH_EXPIRED_EVENT,
  checkHealth,
  formatDuration,
  NETWORK_FAILURE_EVENT,
  NETWORK_RECOVERED_EVENT,
  PLAYBACK_UNAVAILABLE,
} from './api';
import { logDiagnostic } from './diagnostics';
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
import { SettingsView, type ImportedBackupPayload } from './components/SettingsView';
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
  rememberDownloadedPosition,
  setLastKnownUser,
  writeOfflineSnapshot,
} from './offline/offlineStore';
import { flushOfflineSync, offlineSyncRetryDelay } from './offline/syncManager';
import {
  isWifiAutoDownloadAllowed,
  selectNextAutoDownloadItem,
  type NetworkConnectionLike,
} from './offline/queueDownloadPolicy';
import { getStoredTheme, useTheme } from './theme';

const GRAB_SSE_WATCHDOG_MS = 60_000;

function makeDefaultPreferences(): UserPreferences {
  return {
    theme: getStoredTheme(),
    defaultSpeed: 1,
    skipForwardSeconds: 30,
    skipBackSeconds: 15,
    autoFinishNearEnd: true,
    autoDownloadNextOnWifi: false,
    autoRemoveFinishedDownload: false,
    adjustRemainingTimeForSpeed: true,
    updatedAt: 0,
  };
}

function appendUniqueBooks(
  prev: CatalogBook[] | null,
  next: CatalogBook[]
): CatalogBook[] {
  const base = prev ?? [];
  if (next.length === 0) return base;
  const seen = new Set(base.map((b) => b.id));
  const additions = next.filter((b) => !seen.has(b.id));
  return additions.length > 0 ? [...base, ...additions] : base;
}

function libraryItemToCatalogBook(item: LibraryItem): CatalogBook {
  const authors =
    item.authorName && item.authorName !== 'Unknown Author'
      ? item.authorName
          .split(',')
          .map((a) => a.trim())
          .filter(Boolean)
      : [];
  const series = item.seriesName?.trim()
    ? item.seriesName
        .split(',')
        .map((entry) => parseSeriesLabel(entry))
        .filter((s) => s.title.length > 0)
    : [];
  const narrators = item.narratorName?.trim()
    ? item.narratorName
        .split(',')
        .map((n) => n.trim())
        .filter(Boolean)
    : [];
  const minutes = item.duration > 0 ? Math.round(item.duration / 60) : null;
  const isGraphicAudio = /graphic\s*audio|dramatiz/i.test(
    `${item.title} ${item.narratorName ?? ''}`
  );

  return {
    id: `abs::${item.id}`,
    title: item.title,
    subtitle: item.subtitle,
    authors,
    series,
    summary: item.description ?? null,
    coverUrl: item.coverUrl,
    publisher: item.publisher ?? null,
    genres: item.genres ?? [],
    inLibrary: true,
    libraryItemId: item.id,
    progress: item.progress,
    defaultEdition: {
      asins: item.asin ? [item.asin] : [],
      primaryAsin: item.asin ?? item.id,
      title: item.title,
      narrators,
      isGraphicAudio,
      isUnabridged: true,
      isUsaRegion: true,
      releaseDate: item.releaseDate ?? null,
      minutes,
      partCount: 1,
      coverUrl: item.coverUrl,
      publisher: item.publisher ?? null,
      libraryItemId: item.id,
    },
    editions: [],
  };
}

export function App() {
  const [user, setUser] = useState<AuthUser | null>(null);
  const userIdRef = useRef(user?.id);
  userIdRef.current = user?.id;
  const [authChecked, setAuthChecked] = useState(false);
  const [authUnavailable, setAuthUnavailable] = useState(false);

  const [activeTab, setActiveTab] = useState<NavTab>('home');
  const [preferences, setPreferences] = useState<UserPreferences>(
    makeDefaultPreferences
  );
  const [bookSpeeds, setBookSpeeds] = useState<Record<string, number>>({});
  const resolvedTheme = useTheme(preferences.theme);
  const [syncingPrefs, setSyncingPrefs] = useState(false);

  const [home, setHome] = useState<HomeFeed | null>(null);
  const [loadingHome, setLoadingHome] = useState(false);
  const homeRequestRef = useRef(0);
  const refreshHome = useCallback(async () => {
    const userId = userIdRef.current;
    if (!userId) return;
    const requestId = ++homeRequestRef.current;
    try {
      const feed = await api.home();
      if (userIdRef.current !== userId || homeRequestRef.current !== requestId) return;
      setHome(feed);
      writeOfflineSnapshot(userId, { home: feed });
    } catch {
      // Keep the last Home feed when the service is temporarily unavailable.
    } finally {
      if (userIdRef.current === userId && homeRequestRef.current === requestId) setLoadingHome(false);
    }
  }, []);

  const [browseFeed, setBrowseFeed] = useState<BrowseFeed | null>(null);
  const [loadingBrowse, setLoadingBrowse] = useState(false);
  const [browseSort, setBrowseSort] = useState<CatalogSortOption>('featured');
  const [activeCategory, setActiveCategory] = useState<BrowseCategory | null>(
    null
  );
  const [categoryResults, setCategoryResults] = useState<CatalogBook[] | null>(
    null
  );
  const [loadingCategory, setLoadingCategory] = useState(false);
  const [categoryHasMore, setCategoryHasMore] = useState(false);
  const [categoryNextOffset, setCategoryNextOffset] = useState(0);
  const [loadingMoreCategory, setLoadingMoreCategory] = useState(false);
  const categoryRequestIdRef = useRef(0);

  const [query, setQuery] = useState('');
  const [searchResults, setSearchResults] = useState<CatalogBook[] | null>(
    null
  );
  const [searching, setSearching] = useState(false);
  const [searchHasMore, setSearchHasMore] = useState(false);
  const [searchNextOffset, setSearchNextOffset] = useState(0);
  const [loadingMoreSearch, setLoadingMoreSearch] = useState(false);
  const searchRequestIdRef = useRef(0);
  const prevSearchQueryRef = useRef('');

  const [selectedBook, setSelectedBook] = useState<CatalogBook | null>(null);
  const [savedItems, setSavedItems] = useState<SavedBook[]>([]);
  const [ratings, setRatings] = useState<BookRating[]>([]);
  const [seriesNotes, setSeriesNotes] = useState<SeriesCharacterNote[]>([]);
  const [queue, setQueue] = useState<PlayQueueItem[]>([]);
  const [queueOverridden, setQueueOverridden] = useState(false);
  const [queueUpdatedAt, setQueueUpdatedAt] = useState(0);
  const [downloads, setDownloads] = useState<OfflineDownloadRecord[]>([]);
  const downloadedIds = useMemo(
    () => new Set(downloads.map((d) => d.libraryItemId)),
    [downloads]
  );
  const [downloadingItemId, setDownloadingItemId] = useState<string | null>(
    null
  );
  const [downloadProgress, setDownloadProgress] = useState(0);
  const downloadControllerRef = useRef<AbortController | null>(null);
  const [storageUsage, setStorageUsage] = useState<{
    totalBytes: number;
    downloadCount: number;
  }>({ totalBytes: 0, downloadCount: 0 });
  const [isOnline, setIsOnline] = useState(() =>
    typeof navigator !== 'undefined' ? navigator.onLine : true
  );
  const connectionOnlineRef = useRef(isOnline);
  const updateConnection = useCallback((online: boolean) => {
    if (connectionOnlineRef.current === online) return false;
    connectionOnlineRef.current = online;
    setIsOnline(online);
    return true;
  }, []);
  const [pendingSyncCount, setPendingSyncCount] = useState(0);
  const [catalogView, setCatalogView] = useState<{
    type: CatalogCollectionType;
    name: string;
  } | null>(null);
  const [catalogItems, setCatalogItems] = useState<CatalogBook[]>([]);
  const [catalogLoading, setCatalogLoading] = useState(false);
  const [catalogError, setCatalogError] = useState<string | null>(null);
  const [activeGrab, setActiveGrab] = useState<GrabJob | null>(null);
  const [session, setSession] = useState<PlaybackSession | null>(null);
  const [playingBook, setPlayingBook] = useState<CatalogBook | null>(null);
  const sessionRef = useRef(session);
  sessionRef.current = session;
  const [livePlayback, setLivePlayback] = useState<{
    session: PlaybackSession;
    event: Extract<ListeningEvent, { type: 'progress' | 'resync' }>;
  } | null>(null);
  const [offlineSessionLaunch, setOfflineSessionLaunch] = useState(0);
  const [sessionAutoPlay, setSessionAutoPlay] = useState(true);
  const [lastPlayedItemId, setLastPlayedItemId] = useState<string | null>(null);
  const [playerExpanded, setPlayerExpanded] = useState(false);
  const [playbackState, setPlaybackState] = useState<ActivePlaybackState>({
    playing: false,
    globalTime: 0,
    duration: 0,
  });
  const [notice, setNotice] = useState<string | null>(null);

  const eventSourceRef = useRef<EventSource | null>(null);
  const grabCleanupRef = useRef<(() => void) | null>(null);
  const preGrabCleanupsRef = useRef<Map<string, () => void>>(new Map());
  const selectedBookRef = useRef<CatalogBook | null>(null);
  selectedBookRef.current = selectedBook;
  const playerExpandedRef = useRef<boolean>(playerExpanded);
  playerExpandedRef.current = playerExpanded;
  const catalogViewRef = useRef(catalogView);
  catalogViewRef.current = catalogView;
  const activeTabRef = useRef<NavTab>(activeTab);
  activeTabRef.current = activeTab;
  const activeCategoryRef = useRef<BrowseCategory | null>(activeCategory);
  activeCategoryRef.current = activeCategory;
  const queryRef = useRef<string>(query);
  queryRef.current = query;
  const isPopStateRef = useRef(false);
  const prevNavRef = useRef({
    tab: activeTab,
    catalogKey: '',
    categoryId: null as string | null,
    hasQuery: false,
    hasBook: false,
    expanded: false,
  });
  const queueRef = useRef<PlayQueueItem[]>(queue);
  queueRef.current = queue;
  const savedItemsRef = useRef<SavedBook[]>(savedItems);
  savedItemsRef.current = savedItems;
  const queueOverriddenRef = useRef<boolean>(queueOverridden);
  queueOverriddenRef.current = queueOverridden;
  const preferencesRef = useRef<UserPreferences>(preferences);
  preferencesRef.current = preferences;
  const downloadsRef = useRef<OfflineDownloadRecord[]>(downloads);
  downloadsRef.current = downloads;
  const preGrabbedBookIdsRef = useRef<Set<string>>(new Set());
  const autoDownloadAttemptedRef = useRef<Set<string>>(new Set());

  const handleCancelDownload = useCallback(() => {
    downloadControllerRef.current?.abort();
  }, []);

  useEffect(() => {
    window.addEventListener('pagehide', handleCancelDownload);
    return () => {
      window.removeEventListener('pagehide', handleCancelDownload);
      handleCancelDownload();
    };
  }, [handleCancelDownload]);

  const loadPreferencesFromServer = useCallback(async () => {
    setSyncingPrefs(true);
    try {
      const res = await api.getPreferences();
      setPreferences(res.preferences);
    } catch {
      // Keep local preferences if offline/unavailable
    } finally {
      setSyncingPrefs(false);
    }
  }, []);

  useEffect(() => {
    if (!user) {
      setStorageUsage({ totalBytes: 0, downloadCount: 0 });
      return;
    }
    let cancelled = false;
    void getOfflineStorageEstimate(downloads).then((est) => {
      if (!cancelled) {
        setStorageUsage(est);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [user, downloads]);

  const syncControllerRef = useRef<AbortController | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    syncControllerRef.current = controller;
    return () => controller.abort();
  }, [user?.id]);

  const performReconnectSync = useCallback(async () => {
    if (!user) return;
    const signal = syncControllerRef.current?.signal;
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
        signal,
      });
      if (signal?.aborted) return;
      setPreferences(reconciled.preferences);
      if (reconciled.bookSpeeds) setBookSpeeds(reconciled.bookSpeeds);
      setQueue(reconciled.queue.items);
      setQueueOverridden(reconciled.queue.overridden);
      setQueueUpdatedAt(reconciled.queue.updatedAt);
      setSavedItems(reconciled.saved);
    } catch {
      // Pending mutations stay queued for the next attempt.
    } finally {
      if (!signal?.aborted) {
        setPendingSyncCount(readOfflineMutations(user.id).length);
        setSyncingPrefs(false);
      }
    }
  }, [user, preferences, queueUpdatedAt, savedItems]);

  const bookNotesSync = user && {
    userId: user.id,
    isOnline,
    pendingSyncCount,
    onPendingSyncCountChange: setPendingSyncCount,
  };

  const reconnectSyncRef = useRef(performReconnectSync);
  reconnectSyncRef.current = performReconnectSync;
  const syncUserId = user?.id;
  const hasPendingSync = pendingSyncCount > 0;
  useEffect(() => {
    if (!syncUserId || !isOnline || !hasPendingSync) return;
    let timer: number;
    let stopped = false;
    let attempt = 0;
    const schedule = () => {
      timer = window.setTimeout(async () => {
        await reconnectSyncRef.current();
        if (!stopped && navigator.onLine && readOfflineMutations(syncUserId).length > 0) {
          schedule();
        }
      }, offlineSyncRetryDelay(attempt++));
    };
    schedule();
    return () => {
      stopped = true;
      window.clearTimeout(timer);
    };
  }, [syncUserId, isOnline, hasPendingSync]);

  const connectivityCheckRef = useRef<Promise<boolean> | null>(null);
  const verifyConnectivity = useCallback(async () => {
    if (connectivityCheckRef.current) return connectivityCheckRef.current;
    const check = (async () => {
      const controller = new AbortController();
      const timeout = window.setTimeout(() => controller.abort(), 5000);
      try {
        const ok = await checkHealth(controller.signal);
        if (ok) {
          if (updateConnection(true)) void reconnectSyncRef.current();
          return true;
        }
      } finally {
        window.clearTimeout(timeout);
      }
      updateConnection(false);
      return false;
    })().finally(() => {
      connectivityCheckRef.current = null;
    });
    connectivityCheckRef.current = check;
    return check;
  }, [updateConnection]);

  useEffect(() => {
    const handleOnline = () => {
      updateConnection(true);
      logDiagnostic({ category: 'network', level: 'info', message: 'Connection restored' });
      void reconnectSyncRef.current();
    };
    const handleOffline = () => {
      logDiagnostic({ category: 'network', level: 'warn', message: 'Connection check triggered (offline event)' });
      void verifyConnectivity();
    };
    const handleNetworkFailure = () => {
      logDiagnostic({ category: 'network', level: 'warn', message: 'Network failure detected' });
      void verifyConnectivity();
    };
    const handleNetworkRecovered = () => {
      if (!updateConnection(true)) return;
      logDiagnostic({ category: 'network', level: 'info', message: 'Network connectivity recovered' });
      void reconnectSyncRef.current();
    };
    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
    window.addEventListener(NETWORK_FAILURE_EVENT, handleNetworkFailure);
    window.addEventListener(NETWORK_RECOVERED_EVENT, handleNetworkRecovered);
    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
      window.removeEventListener(NETWORK_FAILURE_EVENT, handleNetworkFailure);
      window.removeEventListener(NETWORK_RECOVERED_EVENT, handleNetworkRecovered);
    };
  }, [updateConnection, verifyConnectivity]);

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
    }
    if (snap.bookSpeeds) {
      setBookSpeeds(snap.bookSpeeds);
    }
    if (snap.home) setHome(snap.home);
    if (snap.saved.length > 0) setSavedItems(snap.saved);
    if (snap.ratings && snap.ratings.length > 0) setRatings(snap.ratings);
    if (snap.seriesNotes && snap.seriesNotes.length > 0) setSeriesNotes(snap.seriesNotes);
    if (snap.queue.items.length > 0 || snap.queue.updatedAt > 0) {
      setQueue(snap.queue.items);
      setQueueOverridden(snap.queue.overridden);
      setQueueUpdatedAt(snap.queue.updatedAt);
    }
    setLastPlayedItemId(snap.lastPlayedItemId ?? null);
    setDownloads(snap.downloads);

    const pending = readOfflineMutations(user.id);
    setPendingSyncCount(pending.length);

    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      setLoadingHome(false);
      return;
    }

    setLoadingHome(true);
    if (pending.length > 0) {
      const signal = syncControllerRef.current?.signal;
      void flushOfflineSync({
        userId: user.id,
        preferences: snap.preferences ?? preferences,
        queue: snap.queue,
        saved: snap.saved,
        signal,
      })
        .then((reconciled) => {
          if (signal?.aborted) return;
          setPreferences(reconciled.preferences);
          if (reconciled.bookSpeeds) setBookSpeeds(reconciled.bookSpeeds);
          setQueue(reconciled.queue.items);
          setQueueOverridden(reconciled.queue.overridden);
          setQueueUpdatedAt(reconciled.queue.updatedAt);
          setSavedItems(reconciled.saved);
          resumePendingSavedGrab(reconciled.saved);
          setPendingSyncCount(readOfflineMutations(user.id).length);
        })
        .catch(() => {});
    } else {
      void loadPreferencesFromServer();
      api
        .getBookSettings()
        .then((res) => {
          if (res.bookSpeeds) setBookSpeeds(res.bookSpeeds);
        })
        .catch(() => {});
      api
        .getSaved()
        .then((res) => {
          const items = res.items ?? [];
          setSavedItems(items);
          resumePendingSavedGrab(items);
        })
        .catch(() => {});
      api
        .getQueue()
        .then((res) => {
          setQueue(res.items ?? []);
          setQueueOverridden(Boolean(res.overridden));
          setQueueUpdatedAt(res.updatedAt ?? 0);
        })
        .catch(() => {});
      api
        .getRatings()
        .then((res) => {
          setRatings(res.ratings ?? []);
        })
        .catch(() => {});
      api
        .listSeriesNotes()
        .then((res) => {
          setSeriesNotes(res.notes ?? []);
        })
        .catch(() => {});
    }
    void refreshHome();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user, loadPreferencesFromServer, refreshHome]);

  useEffect(() => {
    if (!user) return;
    writeOfflineSnapshot(user.id, {
      user,
      preferences,
      bookSpeeds,
      saved: savedItems,
      ratings,
      seriesNotes,
      queue: {
        items: queue,
        overridden: queueOverridden,
        updatedAt: queueUpdatedAt,
      },
      lastPlayedItemId,
    });
  }, [
    user,
    preferences,
    bookSpeeds,
    savedItems,
    ratings,
    seriesNotes,
    queue,
    queueOverridden,
    queueUpdatedAt,
    lastPlayedItemId,
  ]);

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
    const reqId = ++categoryRequestIdRef.current;
    if (!activeCategory) {
      setCategoryResults(null);
      setLoadingCategory(false);
      setCategoryHasMore(false);
      setCategoryNextOffset(0);
      setLoadingMoreCategory(false);
      return;
    }
    let cancelled = false;
    setCategoryResults(null);
    setLoadingCategory(true);
    setCategoryHasMore(false);
    setCategoryNextOffset(0);
    setLoadingMoreCategory(false);
    api
      .browseCategory(activeCategory.id, 0, browseSort)
      .then((res) => {
        if (!cancelled && categoryRequestIdRef.current === reqId) {
          setCategoryResults(res.items);
          setCategoryHasMore(Boolean(res.hasMore));
          setCategoryNextOffset(res.nextOffset ?? res.items.length);
          setLoadingCategory(false);
        }
      })
      .catch(() => {
        if (!cancelled && categoryRequestIdRef.current === reqId) {
          setCategoryResults([]);
          setCategoryHasMore(false);
          setCategoryNextOffset(0);
          setLoadingCategory(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [activeCategory, browseSort]);

  const handleLoadMoreCategory = useCallback(() => {
    if (
      !activeCategory ||
      loadingCategory ||
      loadingMoreCategory ||
      !categoryHasMore
    ) {
      return;
    }
    const reqId = categoryRequestIdRef.current;
    const offset = categoryNextOffset;
    setLoadingMoreCategory(true);
    api
      .browseCategory(activeCategory.id, offset, browseSort)
      .then((res) => {
        if (categoryRequestIdRef.current !== reqId) return;
        setCategoryResults((prev) => appendUniqueBooks(prev, res.items));
        setCategoryHasMore(Boolean(res.hasMore));
        setCategoryNextOffset(res.nextOffset ?? offset + res.items.length);
      })
      .catch(() => {})
      .finally(() => {
        if (categoryRequestIdRef.current === reqId) {
          setLoadingMoreCategory(false);
        }
      });
  }, [
    activeCategory,
    browseSort,
    loadingCategory,
    loadingMoreCategory,
    categoryHasMore,
    categoryNextOffset,
  ]);

  useEffect(() => {
    const reqId = ++searchRequestIdRef.current;
    let cancelled = false;
    const trimmed = query.trim();
    const isSortOnlyChange =
      trimmed.length > 0 && prevSearchQueryRef.current === trimmed;
    prevSearchQueryRef.current = trimmed;
    const sendTelemetry = (payload: Record<string, unknown>) => {
      const eventName = typeof payload.event === 'string' ? payload.event : 'search';
      logDiagnostic({
        category: 'search',
        level: eventName === 'search_err' ? 'error' : 'info',
        message: eventName,
        detail: typeof payload.q === 'string' ? payload.q : undefined,
      });
    };
    if (!trimmed) {
      setSearchResults(null);
      setSearching(false);
      setSearchHasMore(false);
      setSearchNextOffset(0);
      setLoadingMoreSearch(false);
      return;
    }
    sendTelemetry({ event: 'query_change', q: trimmed });
    setSearching(true);
    if (isSortOnlyChange) {
      setSearchResults(null);
    }
    setSearchHasMore(false);
    setSearchNextOffset(0);
    setLoadingMoreSearch(false);
    const timer = setTimeout(
      () => {
        sendTelemetry({ event: 'search_start', q: trimmed });
        api
          .search(trimmed, 0, browseSort)
          .then((res) => {
            if (cancelled || searchRequestIdRef.current !== reqId) {
              sendTelemetry({
                event: 'search_stale_ignored',
                q: trimmed,
                count: res.items.length,
              });
              return;
            }
            sendTelemetry({
              event: 'search_ok',
              q: trimmed,
              count: res.items.length,
            });
            setSearchResults(res.items);
            setSearchHasMore(Boolean(res.hasMore));
            setSearchNextOffset(res.nextOffset ?? res.items.length);
            setSearching(false);
          })
          .catch((err) => {
            if (cancelled || searchRequestIdRef.current !== reqId) return;
            sendTelemetry({
              event: 'search_err',
              q: trimmed,
              err: err instanceof Error ? err.message : String(err),
            });
            setSearchResults([]);
            setSearchHasMore(false);
            setSearchNextOffset(0);
            setSearching(false);
          });
      },
      isSortOnlyChange ? 0 : 300
    );
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [query, browseSort]);

  const handleLoadMoreSearch = useCallback(() => {
    const trimmed = query.trim();
    if (!trimmed || searching || loadingMoreSearch || !searchHasMore) {
      return;
    }
    const reqId = searchRequestIdRef.current;
    const offset = searchNextOffset;
    setLoadingMoreSearch(true);
    api
      .search(trimmed, offset, browseSort)
      .then((res) => {
        if (searchRequestIdRef.current !== reqId) return;
        setSearchResults((prev) => appendUniqueBooks(prev, res.items));
        setSearchHasMore(Boolean(res.hasMore));
        setSearchNextOffset(res.nextOffset ?? offset + res.items.length);
      })
      .catch(() => {})
      .finally(() => {
        if (searchRequestIdRef.current === reqId) {
          setLoadingMoreSearch(false);
        }
      });
  }, [
    query,
    browseSort,
    searching,
    loadingMoreSearch,
    searchHasMore,
    searchNextOffset,
  ]);

  useEffect(() => {
    return () => {
      grabCleanupRef.current?.();
      for (const cleanup of preGrabCleanupsRef.current.values()) {
        cleanup();
      }
      preGrabCleanupsRef.current.clear();
      eventSourceRef.current?.close();
    };
  }, []);

  useEffect(() => {
    const handlePopState = () => {
      isPopStateRef.current = true;
      if (playerExpandedRef.current) {
        setPlayerExpanded(false);
      } else if (selectedBookRef.current) {
        setSelectedBook(null);
      } else if (catalogViewRef.current) {
        setCatalogView(null);
      } else if (activeTabRef.current === 'browse' && queryRef.current.trim()) {
        setQuery('');
      } else if (
        activeTabRef.current === 'browse' &&
        activeCategoryRef.current
      ) {
        setActiveCategory(null);
      } else if (activeTabRef.current !== 'home') {
        setActiveTab('home');
      }
    };
    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, []);

  useEffect(() => {
    const curr = {
      tab: activeTab,
      catalogKey: catalogView ? `${catalogView.type}:${catalogView.name}` : '',
      categoryId: activeCategory?.id ?? null,
      hasQuery: query.trim().length > 0,
      hasBook: selectedBook !== null,
      expanded: playerExpanded,
    };
    const prev = prevNavRef.current;
    prevNavRef.current = curr;

    if (isPopStateRef.current) {
      isPopStateRef.current = false;
      return;
    }

    const pushedDeeper =
      (!prev.expanded && curr.expanded && !(prev.hasBook && !curr.hasBook)) ||
      (!prev.hasBook && curr.hasBook) ||
      (curr.catalogKey !== '' && curr.catalogKey !== prev.catalogKey) ||
      (curr.categoryId !== null && curr.categoryId !== prev.categoryId) ||
      (!prev.hasQuery && curr.hasQuery) ||
      (curr.tab !== 'home' && curr.tab !== prev.tab);

    if (pushedDeeper) {
      window.history.pushState({ audiostreamNav: true }, '');
    }
  }, [
    activeTab,
    catalogView,
    activeCategory,
    query,
    selectedBook,
    playerExpanded,
  ]);

  async function handleUpdatePreferences(patch: UserPreferencesPatch) {
    const now = Date.now();
    const optimistic: UserPreferences = {
      ...preferences,
      ...patch,
      updatedAt: now,
    };
    setPreferences(optimistic);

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

  async function handleUpdateBookSpeed(libraryItemId: string, speed: number | null) {
    const now = Date.now();
    setBookSpeeds((prev) => {
      const next = { ...prev };
      if (speed === null) {
        delete next[libraryItemId];
      } else {
        next[libraryItemId] = speed;
      }
      return next;
    });

    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      if (user) {
        const next = enqueueOfflineMutation(user.id, {
          id: `book-speed-${libraryItemId}-${now}`,
          type: 'book_speed',
          libraryItemId,
          speed,
          timestamp: now,
        });
        setPendingSyncCount(next.length);
      }
      return;
    }

    try {
      const res = await api.setBookSpeed(libraryItemId, speed);
      if (res.bookSpeeds) {
        setBookSpeeds(res.bookSpeeds);
      }
    } catch (err) {
      if (user && isOfflineOrNetworkError(err)) {
        const next = enqueueOfflineMutation(user.id, {
          id: `book-speed-${libraryItemId}-${now}`,
          type: 'book_speed',
          libraryItemId,
          speed,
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
    options?: {
      skipAutoSeries?: boolean;
      seriesName?: string | null;
      expandPlayer?: boolean;
      preferCached?: boolean;
      autoPlay?: boolean;
    }
  ): Promise<boolean> {
    const launchSession = (nextSession: PlaybackSession) => {
      const editionPartCount =
        book?.editions.find((e) => e.libraryItemId === itemId)?.partCount ??
        book?.defaultEdition.partCount;
      const enrichedSession =
        editionPartCount && editionPartCount > 1 && !nextSession.partCount
          ? { ...nextSession, partCount: editionPartCount }
          : nextSession;
      setSessionAutoPlay(options?.autoPlay !== false);
      setSession(enrichedSession);
      setPlayingBook(book ?? null);
      if (nextSession.sessionId.startsWith('offline-')) {
        setOfflineSessionLaunch((previous) => previous + 1);
      }
      setLastPlayedItemId(nextSession.libraryItemId);
      setPlaybackState({
        playing: false,
        globalTime: nextSession.currentTime,
        duration: nextSession.duration,
      });
      setSelectedBook(null);
      if (options?.expandPlayer !== false) {
        setPlayerExpanded(true);
      }
      setSavedItems((prev) =>
        prev.flatMap((item) => {
          if (item.unstartedGrab?.libraryItemId !== itemId) return [item];
          if (!item.isBookmarked) return [];
          return [{ ...item, unstartedGrab: null }];
        })
      );
    };

    if (user && (options?.preferCached || !navigator.onLine)) {
      const offlineSession = getOfflinePlaybackSession(user.id, itemId);
      if (offlineSession) {
        launchSession(offlineSession);
        return true;
      }
      setNotice('Offline: download this audiobook while online to play.');
      setTimeout(() => setNotice(null), 2500);
      return false;
    }

    try {
      const res = await api.startPlay(itemId);
      launchSession(res.session);
      if (!options?.skipAutoSeries) {
        void maybeAutoEnqueueSeries(book, options?.seriesName, itemId);
      }
      return true;
    } catch (err) {
      if (user && isOfflineOrNetworkError(err)) {
        const offlineSession = getOfflinePlaybackSession(user.id, itemId);
        if (offlineSession) {
          launchSession(offlineSession);
          return true;
        }
      }
      console.error('Failed to start playback:', err);
      setNotice(PLAYBACK_UNAVAILABLE);
      setTimeout(() => setNotice((current) => current === PLAYBACK_UNAVAILABLE ? null : current), 5000);
      return false;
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

  function maybePreGrabBook(book: CatalogBook, edition: Edition) {
    const owned = Boolean(
      book.libraryItemId ?? edition.libraryItemId ?? book.inLibrary
    );
    if (owned) return;
    if (preGrabbedBookIdsRef.current.has(book.id)) return;
    const existingGrab = savedItemsRef.current.find(
      (s) => s.id === book.id
    )?.unstartedGrab;
    if (existingGrab && existingGrab.status !== 'failed') return;

    preGrabbedBookIdsRef.current.add(book.id);
    void handleGrabEdition(book.title, edition, book, {
      playOnReady: false,
      background: true,
    });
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
      maybePreGrabBook(book, edition);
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

  function handlePlayQueueItem(
    item: PlayQueueItem,
    options?: { expandPlayer?: boolean }
  ) {
    setQueue((prev) => prev.filter((q) => q.book.id !== item.book.id));
    void api.removeFromQueue(item.book.id, true).catch(() => {});

    const resolvedId = item.book.libraryItemId ?? item.edition.libraryItemId;
    if (resolvedId) {
      void playLibraryItem(resolvedId, item.book, {
        skipAutoSeries: true,
        expandPlayer: options?.expandPlayer,
      });
      return;
    }

    const existingGrab = savedItemsRef.current.find(
      (s) => s.id === item.book.id
    )?.unstartedGrab;
    if (existingGrab && existingGrab.status !== 'failed') {
      if (existingGrab.status === 'ready' && existingGrab.libraryItemId) {
        void playLibraryItem(existingGrab.libraryItemId, item.book, {
          skipAutoSeries: true,
          expandPlayer: options?.expandPlayer,
        });
      } else {
        setActiveGrab(existingGrab);
        attachGrabEventSource(existingGrab, item.book, {
          playOnReady: true,
          forcePlay: true,
          expandPlayer: options?.expandPlayer,
        });
      }
      return;
    }

    void handleGrabEdition(item.book.title, item.edition, item.book, {
      playOnReady: true,
      forcePlay: true,
      expandPlayer: options?.expandPlayer,
    });
  }

  function maybeAutoDownloadNextOnWifi() {
    if (!user || downloadControllerRef.current) return;
    if (preferencesRef.current.autoDownloadNextOnWifi !== true) return;

    const nav =
      typeof navigator !== 'undefined'
        ? (navigator as Navigator & { connection?: NetworkConnectionLike })
        : undefined;
    if (!isWifiAutoDownloadAllowed({ isOnline, connection: nav?.connection })) {
      return;
    }

    const currentItemId = sessionRef.current?.libraryItemId ?? null;
    const prefix = `${currentItemId ?? 'none'}:`;
    const attemptedForSession = new Set(
      Array.from(autoDownloadAttemptedRef.current)
        .filter((key) => key.startsWith(prefix))
        .map((key) => key.slice(prefix.length))
    );
    const target = selectNextAutoDownloadItem(queueRef.current, {
      currentLibraryItemId: currentItemId,
      downloads: downloadsRef.current,
      attemptedItemIds: attemptedForSession,
    });
    if (!target) return;

    autoDownloadAttemptedRef.current.add(`${prefix}${target.libraryItemId}`);
    void handleDownloadItem(target.libraryItemId, target.item.book);
  }

  function handleNearEnd() {
    const nextItem = queueRef.current[0];
    if (nextItem) {
      maybePreGrabBook(
        nextItem.book,
        nextItem.edition ?? nextItem.book.defaultEdition
      );
    }
    maybeAutoDownloadNextOnWifi();
  }

  function handleBookEnded() {
    const nextItem = queueRef.current[0];
    if (!nextItem) return;
    handlePlayQueueItem(nextItem, { expandPlayer: false });
  }

  const getPersonalRating = useCallback(
    (book: CatalogBook): number | null => {
      const match = ratings.find((r) => r.bookId === book.id);
      return match ? match.rating : null;
    },
    [ratings]
  );

  async function handleRateBook(book: CatalogBook, rating: number | null) {
    const now = Date.now();
    if (rating === null) {
      setRatings((prev) => prev.filter((r) => r.bookId !== book.id));
      try {
        await api.deleteRating(book.id);
      } catch {
        // Keep optimistic local state if offline
      }
      return;
    }
    setRatings((prev) => [
      { bookId: book.id, rating, updatedAt: now },
      ...prev.filter((r) => r.bookId !== book.id),
    ]);
    try {
      const res = await api.setRating(book.id, rating);
      setRatings((prev) => [
        res.rating,
        ...prev.filter((r) => r.bookId !== book.id),
      ]);
    } catch {
      // Keep optimistic local state if offline
    }
  }

  const handleSeriesNotesChanged = useCallback(
    (seriesName: string, nextForSeries: SeriesCharacterNote[]) => {
      const key = normalizeSeriesKey(seriesName);
      setSeriesNotes((prev) => [
        ...prev.filter((n) => n.seriesKey !== key),
        ...nextForSeries,
      ]);
    },
    []
  );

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
        void refreshHome();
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
      void refreshHome();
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

  async function handleTogglePin(savedItem: SavedBook) {
    const nextPinned = !savedItem.isPinned;
    const now = Date.now();
    setSavedItems((prev) =>
      prev.map((item) =>
        item.id === savedItem.id
          ? {
              ...item,
              isPinned: nextPinned,
              pinnedAt: nextPinned ? now : null,
              updatedAt: now,
            }
          : item
      )
    );

    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      if (user) {
        const next = enqueueOfflineMutation(user.id, {
          id: `pin-${savedItem.id}-${now}`,
          type: 'pin_book',
          bookId: savedItem.id,
          pinned: nextPinned,
          timestamp: now,
        });
        setPendingSyncCount(next.length);
      }
      return;
    }

    try {
      const res = await api.pinSavedBook(savedItem.id, nextPinned);
      setSavedItems((prev) =>
        prev.map((item) => (item.id === savedItem.id ? res.item : item))
      );
    } catch (err) {
      if (user && isOfflineOrNetworkError(err)) {
        const next = enqueueOfflineMutation(user.id, {
          id: `pin-${savedItem.id}-${now}`,
          type: 'pin_book',
          bookId: savedItem.id,
          pinned: nextPinned,
          timestamp: now,
        });
        setPendingSyncCount(next.length);
      }
    }
  }

  async function handleDownloadItem(itemId: string, book?: CatalogBook | null) {
    if (!user || downloadControllerRef.current) return;
    const matchingSession =
      session?.libraryItemId === itemId ? session : null;
    const sessionAuthors = matchingSession
      ? matchingSession.authors && matchingSession.authors.length > 0
        ? matchingSession.authors
        : matchingSession.authorName &&
            matchingSession.authorName !== 'Unknown Author'
          ? matchingSession.authorName
              .split(',')
              .map((a) => a.trim())
              .filter(Boolean)
          : []
      : [];
    const sessionSeries = matchingSession
      ? matchingSession.series && matchingSession.series.length > 0
        ? matchingSession.series
        : matchingSession.seriesName?.trim()
          ? matchingSession.seriesName
              .split(',')
              .map((entry) => parseSeriesLabel(entry))
              .filter((s) => s.title.length > 0)
          : []
      : [];

    const targetBook: CatalogBook = book ?? {
      id: `item::${itemId}`,
      title: matchingSession ? matchingSession.title : 'Audiobook',
      subtitle: null,
      authors: sessionAuthors,
      series: sessionSeries,
      summary: null,
      coverUrl: matchingSession ? matchingSession.coverUrl : null,
      inLibrary: true,
      libraryItemId: itemId,
      defaultEdition: {
        asins: [],
        primaryAsin: itemId,
        title: matchingSession ? matchingSession.title : 'Audiobook',
        narrators:
          matchingSession?.narratorName
            ? [matchingSession.narratorName]
            : [],
        isGraphicAudio: false,
        isUnabridged: true,
        isUsaRegion: true,
        releaseDate: null,
        minutes: matchingSession?.duration
          ? Math.round(matchingSession.duration / 60)
          : null,
        partCount: 1,
        coverUrl: null,
        libraryItemId: itemId,
      },
      editions: [],
    };

    const controller = new AbortController();
    downloadControllerRef.current = controller;
    setDownloadingItemId(itemId);
    setDownloadProgress(0);
    try {
      const record = await downloadLibraryItem(
        user.id,
        targetBook,
        itemId,
        setDownloadProgress,
        controller.signal
      );
      setDownloads((prev) => [
        record,
        ...prev.filter((d) => d.libraryItemId !== itemId),
      ]);
      setNotice(`Downloaded "${record.book.title}" for offline playback.`);
      setTimeout(() => setNotice(null), 2500);
    } catch {
      setNotice(
        controller.signal.aborted
          ? 'Offline download cancelled.'
          : 'Failed to download audiobook for offline playback.'
      );
      setTimeout(() => setNotice(null), 2500);
    } finally {
      downloadControllerRef.current = null;
      setDownloadingItemId(null);
      setDownloadProgress(0);
    }
  }

  async function handleRemoveDownload(itemId: string) {
    if (!user) return;
    const next = await removeDownloadedItem(user.id, itemId);
    setDownloads(next);
    setNotice('Removed offline download.');
    setTimeout(() => setNotice(null), 2000);
  }

  function handleOfflineProgress(info: {
    libraryItemId: string;
    sessionId: string;
    currentTime: number;
    timeListened: number;
    duration: number;
    isFinished?: boolean;
    closeSession?: boolean;
    timestamp: number;
  }) {
    if (!user || getLastKnownUser()?.id !== user.id) return;
    const next = enqueueOfflineMutation(user.id, {
      id: `prog-${info.libraryItemId}`,
      type: 'playback_progress',
      libraryItemId: info.libraryItemId,
      sessionId: info.sessionId,
      currentTime: info.currentTime,
      timeListened: info.timeListened,
      closeSession: info.closeSession,
      duration: info.duration,
      isFinished: info.isFinished,
      timestamp: info.timestamp,
    });
    setPendingSyncCount(next.length);
  }

  function handlePlaybackFinished(itemId: string) {
    const removeFinishedItem = (feed: HomeFeed | null) => feed && {
      ...feed,
      continueListening: feed.continueListening.filter((item) => item.id !== itemId),
    };
    setHome(removeFinishedItem);
    const activeUserId = userIdRef.current;
    if (!activeUserId) return;

    const snapshot = readOfflineSnapshot(activeUserId);
    const shouldAutoRemove = preferencesRef.current.autoRemoveFinishedDownload === true;
    const hasDownload = snapshot.downloads.some((download) => download.libraryItemId === itemId);

    if (shouldAutoRemove && hasDownload) {
      writeOfflineSnapshot(activeUserId, {
        home: removeFinishedItem(snapshot.home),
      });
      setDownloads((prev) => prev.filter((download) => download.libraryItemId !== itemId));
      void removeDownloadedItem(activeUserId, itemId).then((nextDownloads) => {
        if (userIdRef.current === activeUserId) {
          setDownloads(nextDownloads);
        }
      });
      return;
    }

    const nextDownloads = snapshot.downloads.map((download) =>
      download.libraryItemId === itemId
        ? { ...download, session: { ...download.session, currentTime: 0, positionUpdatedAt: Date.now() } }
        : download
    );
    writeOfflineSnapshot(activeUserId, {
      home: removeFinishedItem(snapshot.home),
      downloads: nextDownloads,
    });
    setDownloads(nextDownloads);
  }

  const handlePlaybackFinishedRef = useRef(handlePlaybackFinished);
  handlePlaybackFinishedRef.current = handlePlaybackFinished;

  async function handleRemoveFromContinueListening(
    itemId: string,
    callApi = false
  ) {
    if (callApi) {
      try {
        await api.removeFromContinueListening(itemId);
      } catch {
        setNotice('Failed to remove from Continue Listening.');
        setTimeout(() => setNotice(null), 2500);
        return;
      }
    }
    const stripItem = (feed: HomeFeed | null) =>
      feed && {
        ...feed,
        continueListening: feed.continueListening.filter(
          (item) => item.id !== itemId
        ),
      };
    setHome(stripItem);
    if (user) {
      const snapshot = readOfflineSnapshot(user.id);
      if (snapshot.home) {
        writeOfflineSnapshot(user.id, { home: stripItem(snapshot.home) });
      }
    }
    setNotice('Removed from Continue Listening.');
    setTimeout(() => setNotice(null), 2500);
    void refreshHome();
  }

  function upsertSavedGrab(book: CatalogBook, job: GrabJob) {
    const now = Date.now();
    const enrichedBook: CatalogBook =
      job.libraryItemId && !book.libraryItemId
        ? { ...book, inLibrary: true, libraryItemId: job.libraryItemId }
        : book;
    setSavedItems((prev) => {
      const existing = prev.find(
        (item) => item.id === book.id || item.unstartedGrab?.id === job.id
      );
      if (existing) {
        return prev.map((item) =>
          item.id === existing.id
            ? {
                ...item,
                book:
                  job.libraryItemId && !item.book.libraryItemId
                    ? {
                        ...item.book,
                        inLibrary: true,
                        libraryItemId: job.libraryItemId,
                      }
                    : item.book,
                unstartedGrab: job,
                updatedAt: now,
              }
            : item
        );
      }
      return [
        {
          id: book.id,
          book: enrichedBook,
          isBookmarked: false,
          unstartedGrab: job,
          savedAt: now,
          updatedAt: now,
        },
        ...prev,
      ];
    });
  }

  function resumePendingSavedGrab(items: SavedBook[]) {
    if (typeof EventSource === 'undefined') {
      return;
    }
    for (const item of items) {
      const grab = item.unstartedGrab;
      if (
        !grab ||
        grab.status === 'ready' ||
        grab.status === 'failed' ||
        preGrabCleanupsRef.current.has(grab.id)
      ) {
        continue;
      }
      attachGrabEventSource(grab, item.book, {
        playOnReady: false,
        background: true,
      });
    }
  }

  function attachGrabEventSource(
    job: GrabJob,
    targetBook: CatalogBook,
    options?: {
      playOnReady?: boolean;
      background?: boolean;
      forcePlay?: boolean;
      expandPlayer?: boolean;
    }
  ) {
    const playOnReady = options?.playOnReady ?? true;
    const background = options?.background ?? false;
    const forcePlay = options?.forcePlay ?? false;

    preGrabCleanupsRef.current.get(job.id)?.();
    if (!background) {
      grabCleanupRef.current?.();
    }

    let es: EventSource | null = null;
    let settled = false;
    let pollTimer: ReturnType<typeof setInterval> | null = null;
    let watchdogTimer: ReturnType<typeof setTimeout> | null = null;
    let pollingInFlight = false;

    const clearWatchdog = () => {
      if (watchdogTimer !== null) {
        clearTimeout(watchdogTimer);
        watchdogTimer = null;
      }
    };

    const closeStream = () => {
      clearWatchdog();
      if (!es) return;
      es.removeEventListener?.('heartbeat', resetWatchdog);
      es.onopen = null;
      es.onmessage = null;
      es.onerror = null;
      es.close();
      if (!background && eventSourceRef.current === es) {
        eventSourceRef.current = null;
      }
      es = null;
    };

    const resetWatchdog = () => {
      if (settled) return;
      clearWatchdog();
      watchdogTimer = setTimeout(() => {
        if (settled) return;
        closeStream();
        void pollOnce();
        connectStream();
      }, GRAB_SSE_WATCHDOG_MS);
    };

    const cleanup = () => {
      if (settled) return;
      settled = true;
      if (pollTimer !== null) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
      document.removeEventListener('visibilitychange', handleVisibility);
      window.removeEventListener('online', handleOnlinePoll);
      closeStream();
      if (background && preGrabCleanupsRef.current.get(job.id) === cleanup) {
        preGrabCleanupsRef.current.delete(job.id);
      } else if (!background && grabCleanupRef.current === cleanup) {
        grabCleanupRef.current = null;
      }
    };

    const applyGrabUpdate = (updated: GrabJob) => {
      if (settled) return;
      if (!background) {
        setActiveGrab(updated);
      }
      upsertSavedGrab(targetBook, updated);
      if (updated.status === 'ready' && updated.libraryItemId) {
        const resolvedId = updated.libraryItemId;
        cleanup();
        if (!background) {
          setActiveGrab(null);
        }
        setSelectedBook((prev) =>
          prev && prev.id === targetBook.id
            ? {
                ...prev,
                inLibrary: true,
                libraryItemId: resolvedId,
                defaultEdition: {
                  ...prev.defaultEdition,
                  libraryItemId:
                    prev.defaultEdition.libraryItemId ?? resolvedId,
                },
                editions: prev.editions.map((ed) =>
                  ed.primaryAsin === updated.asins[0]
                    ? { ...ed, libraryItemId: resolvedId }
                    : ed
                ),
              }
            : prev
        );
        setQueue((prev) =>
          prev.map((q) =>
            q.book.id === targetBook.id
              ? {
                  ...q,
                  book: {
                    ...q.book,
                    inLibrary: true,
                    libraryItemId: resolvedId,
                  },
                  edition: {
                    ...q.edition,
                    libraryItemId: resolvedId,
                  },
                }
              : q
          )
        );
        setCatalogItems((prev) =>
          prev.map((item) =>
            item.id === targetBook.id
              ? {
                  ...item,
                  inLibrary: true,
                  libraryItemId: resolvedId,
                  defaultEdition: {
                    ...item.defaultEdition,
                    libraryItemId:
                      item.defaultEdition.libraryItemId ?? resolvedId,
                  },
                  editions: item.editions.map((ed) =>
                    ed.primaryAsin === updated.asins[0]
                      ? { ...ed, libraryItemId: resolvedId }
                      : ed
                  ),
                }
              : item
          )
        );
        if (
          playOnReady &&
          (forcePlay || selectedBookRef.current?.id === targetBook.id)
        ) {
          void playLibraryItem(resolvedId, targetBook, {
            expandPlayer: options?.expandPlayer,
          });
        }
        void refreshHome();
      } else if (updated.status === 'failed') {
        preGrabbedBookIdsRef.current.delete(targetBook.id);
        cleanup();
      }
    };

    const pollOnce = async () => {
      if (settled || pollingInFlight) return;
      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        return;
      }
      pollingInFlight = true;
      try {
        const res = await api.getJob(job.id);
        if (res.job) applyGrabUpdate(res.job);
      } catch {
        // Keep polling while active; transient network or restart window will recover
      } finally {
        pollingInFlight = false;
      }
    };

    const ensureFallbackPolling = () => {
      if (settled) return;
      void pollOnce();
      if (pollTimer === null) {
        pollTimer = setInterval(() => {
          void pollOnce();
        }, 3000);
      }
    };

    function handleVisibility() {
      if (document.visibilityState === 'visible') {
        void pollOnce();
      }
    }

    function handleOnlinePoll() {
      void pollOnce();
    }

    document.addEventListener('visibilitychange', handleVisibility);
    window.addEventListener('online', handleOnlinePoll);

    if (background) {
      preGrabCleanupsRef.current.set(job.id, cleanup);
    } else {
      grabCleanupRef.current = cleanup;
    }

    function connectStream() {
      if (settled) return;
      closeStream();
      const next = new EventSource(`/api/jobs/${job.id}/events`, {
        withCredentials: true,
      });
      es = next;
      if (!background) {
        eventSourceRef.current = next;
      }
      next.onopen = resetWatchdog;
      next.addEventListener?.('heartbeat', resetWatchdog);
      next.onmessage = (ev) => {
        resetWatchdog();
        const updated = JSON.parse(ev.data) as GrabJob;
        applyGrabUpdate(updated);
      };
      next.onerror = () => {
        closeStream();
        ensureFallbackPolling();
      };
      resetWatchdog();
    }

    connectStream();
  }

  async function handleGrabEdition(
    title: string,
    edition: Edition,
    book?: CatalogBook,
    options?: {
      playOnReady?: boolean;
      background?: boolean;
      forcePlay?: boolean;
      expandPlayer?: boolean;
    }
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
      if (background) {
        preGrabbedBookIdsRef.current.delete(targetBook.id);
      } else {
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

  async function handleGrabSeries(seriesTitle: string, bookIds?: string[]) {
    try {
      const res = await api.grabSeries(seriesTitle, bookIds);
      if (res.jobs.length === 0) {
        setNotice('No missing books to download.');
        setTimeout(() => setNotice(null), 2500);
        return;
      }
      for (const { book, job } of res.jobs) {
        upsertSavedGrab(book, job);
        if (
          job.status !== 'ready' &&
          job.status !== 'failed' &&
          !preGrabCleanupsRef.current.has(job.id)
        ) {
          attachGrabEventSource(job, book, {
            playOnReady: false,
            background: true,
          });
        }
      }
      setNotice(
        `Queued ${res.jobs.length} ${res.jobs.length === 1 ? 'book' : 'books'} from ${seriesTitle}.`
      );
      setTimeout(() => setNotice(null), 3000);
    } catch (err) {
      setNotice(
        err instanceof Error ? err.message : 'Failed to queue series download.'
      );
      setTimeout(() => setNotice(null), 3000);
    }
  }

  const grabsByBookId = useMemo(() => {
    const map = new Map<string, GrabJob>();
    for (const item of savedItems) {
      if (item.unstartedGrab) {
        map.set(item.id, item.unstartedGrab);
      }
    }
    return map;
  }, [savedItems]);

  const handleSignedOut = useCallback(() => {
    handleCancelDownload();
    grabCleanupRef.current?.();
    for (const cleanup of preGrabCleanupsRef.current.values()) {
      cleanup();
    }
    preGrabCleanupsRef.current.clear();
    userIdRef.current = undefined;
    setLastKnownUser(null);
    setUser(null);
    setHome(null);
    setSavedItems([]);
    setQueue([]);
    setQueueOverridden(false);
    preGrabbedBookIdsRef.current.clear();
    autoDownloadAttemptedRef.current.clear();
    setDownloads([]);
    setActiveGrab(null);
    setSession(null);
    setLivePlayback(null);
    setSessionAutoPlay(true);
    setLastPlayedItemId(null);
    setPlayerExpanded(false);
    setActiveTab('home');
  }, [handleCancelDownload]);

  useEffect(() => {
    window.addEventListener(AUTH_EXPIRED_EVENT, handleSignedOut);
    return () => window.removeEventListener(AUTH_EXPIRED_EVENT, handleSignedOut);
  }, [handleSignedOut]);

  const liveUserId = user?.id;
  useEffect(() => {
    if (!liveUserId || !isOnline || typeof EventSource !== 'function') return;
    let stopped = false;
    let source: EventSource;
    let homeTimer: number | undefined;
    let retryTimer: number | undefined;
    let retryDelay = 1000;

    function connect() {
      source = new EventSource(`/api/events?userId=${encodeURIComponent(liveUserId!)}`);
      source.onopen = () => { retryDelay = 1000; };
      source.onmessage = (message) => {
        if (stopped || userIdRef.current !== liveUserId) return;
        let event: ListeningEvent;
        try { event = JSON.parse(message.data); } catch { return; }
        if (!event || !['resync', 'progress', 'library'].includes(event.type)) return;
        const currentSession = sessionRef.current;
        if (currentSession && (
          event.type === 'resync' ||
          (event.type === 'progress' && event.libraryItemId === currentSession.libraryItemId &&
            event.sessionId !== currentSession.sessionId)
        )) {
          setLivePlayback({ session: currentSession, event });
        }
        if (event.type === 'progress' && event.isFinished) {
          handlePlaybackFinishedRef.current(event.libraryItemId);
        }
        if (homeTimer === undefined) {
          homeTimer = window.setTimeout(() => {
            homeTimer = undefined;
            void refreshHome();
          }, 100);
        }
      };
      source.onerror = () => {
        // EventSource reconnects after a lost connection. A rejected HTTP
        // response closes it permanently, so check the account before reopening.
        if (source.readyState !== EventSource.CLOSED || stopped || retryTimer !== undefined) return;
        source.close();
        retryTimer = window.setTimeout(async () => {
          try {
            const { user: currentUser } = await api.me();
            if (stopped) return;
            if (currentUser.id !== liveUserId) {
              handleSignedOut();
              return;
            }
          } catch (error) {
            if (stopped) return;
            if (error instanceof ApiError && error.status === 401) {
              handleSignedOut();
              return;
            }
          }
          retryTimer = undefined;
          connect();
        }, retryDelay);
        retryDelay = Math.min(retryDelay * 2, 30_000);
      };
    }

    connect();
    return () => {
      stopped = true;
      source.close();
      window.clearTimeout(homeTimer);
      window.clearTimeout(retryTimer);
    };
  }, [liveUserId, isOnline, refreshHome, handleSignedOut]);

  async function handleLogout() {
    try {
      await api.logout();
      handleSignedOut();
    } catch {
      setNotice('Could not sign out. Try again when Audiobookshelf is available.');
    }
  }

  async function handleOpenNowPlaying() {
    if (session) {
      setPlayerExpanded(true);
      return;
    }

    const fallbackId = home?.continueListening[0]?.id ?? null;
    const targetId = lastPlayedItemId ?? fallbackId;

    if (!targetId) {
      setNotice('Start an audiobook to open Now Playing.');
      setTimeout(() => setNotice(null), 2500);
      return;
    }

    const opened = await playLibraryItem(targetId, null, {
      skipAutoSeries: true,
      expandPlayer: true,
      autoPlay: false,
    });
    if (!opened && fallbackId && fallbackId !== targetId) {
      const openedFallback = await playLibraryItem(fallbackId, null, {
        skipAutoSeries: true,
        expandPlayer: true,
        autoPlay: false,
      });
      if (openedFallback) return;
    }
    if (!opened) {
      setNotice('Start an audiobook to open Now Playing.');
      setTimeout(() => setNotice(null), 2500);
    }
  }

  const catalogRequestRef = useRef(0);

  async function openCatalogCollection(
    type: CatalogCollectionType,
    name: string
  ) {
    const trimmed = name.trim();
    if (!trimmed) return;
    const reqId = ++catalogRequestRef.current;
    setSelectedBook(null);
    setCatalogView({ type, name: trimmed });
    setCatalogItems([]);
    setCatalogLoading(true);
    setCatalogError(null);
    try {
      let items: CatalogBook[];
      switch (type) {
        case 'author':
          items = (await api.author(trimmed)).items;
          break;
        case 'series':
          items = (await api.series(trimmed)).items;
          break;
        case 'narrator':
          items = (await api.narrator(trimmed)).items;
          break;
        case 'publisher':
          items = (await api.publisher(trimmed)).items;
          break;
        case 'genre':
          items = (await api.genre(trimmed)).items;
          break;
      }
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

  function handleSelectNarrator(narrator: string) {
    void openCatalogCollection('narrator', narrator);
  }

  function handleSelectGenre(genre: string) {
    setSelectedBook(null);
    setQuery('');
    setSearchResults(null);
    setCategoryResults(null);
    setActiveCategory(genreBrowseCategory(genre));
    handleSelectTab('browse');
  }

  function handleSelectPublisher(publisher: string) {
    void openCatalogCollection('publisher', publisher);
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
            downloadedIds={downloadedIds}
            onBack={() => setCatalogView(null)}
            onSelectBook={setSelectedBook}
            seriesNotes={seriesNotes}
            onSeriesNotesChanged={handleSeriesNotesChanged}
            grabsByBookId={grabsByBookId}
            onGrabSeries={handleGrabSeries}
            onPlayLibraryItem={(id) => void playLibraryItem(id)}
            renderCard={(book) => (
              <CatalogCard
                book={book}
                onClick={() => setSelectedBook(book)}
                onSelectAuthor={handleSelectAuthor}
                onSelectSeries={handleSelectSeries}
                personalRating={getPersonalRating(book)}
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
                            setSelectedBook(libraryItemToCatalogBook(item))
                          }
                          onSelectAuthor={handleSelectAuthor}
                          onSelectSeries={handleSelectSeries}
                          onRemoveFromContinueListening={() =>
                            void handleRemoveFromContinueListening(item.id, true)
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
                    getPersonalRating={getPersonalRating}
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
                    getPersonalRating={getPersonalRating}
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
            sort={browseSort}
            onSortChange={setBrowseSort}
            searchResults={searchResults}
            searching={searching}
            searchHasMore={searchHasMore}
            loadingMoreSearch={loadingMoreSearch}
            onLoadMoreSearch={handleLoadMoreSearch}
            browseFeed={browseFeed}
            loadingBrowse={loadingBrowse}
            activeCategory={activeCategory}
            categoryResults={categoryResults}
            loadingCategory={loadingCategory}
            categoryHasMore={categoryHasMore}
            loadingMoreCategory={loadingMoreCategory}
            onLoadMoreCategory={handleLoadMoreCategory}
            onSelectCategory={setActiveCategory}
            onSelectBook={setSelectedBook}
            onSelectAuthor={handleSelectAuthor}
            onSelectSeries={handleSelectSeries}
            getPersonalRating={getPersonalRating}
          />
        )}

        {activeTab === 'saved' && (
          <SavedView
            items={savedItems}
            getPersonalRating={getPersonalRating}
            queue={queue}
            downloads={downloads}
            onSelectBook={setSelectedBook}
            onPlayLibraryItem={(id) => void playLibraryItem(id)}
            onPlayDownload={(id) => void playLibraryItem(id, null, { preferCached: true })}
            onToggleSave={(b) => void handleToggleSave(b)}
            onTogglePin={(item) => void handleTogglePin(item)}
            onPlayQueueItem={(item) => handlePlayQueueItem(item)}
            onReorderQueue={(next) => void handleReorderQueue(next)}
            onRemoveFromQueue={(id) => void handleRemoveFromQueue(id)}
            onClearQueue={() => void handleClearQueue()}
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
            onBackupImported={(imported: ImportedBackupPayload) => {
              setPreferences(imported.preferences);
              setSavedItems(imported.saved);
              setQueue(imported.queue.items);
              setQueueOverridden(imported.queue.overridden);
              setQueueUpdatedAt(imported.queue.updatedAt);
              setRatings(imported.ratings);
              setSeriesNotes(imported.notes);
              if (imported.bookNotes) writeOfflineSnapshot(user.id, { bookNotes: imported.bookNotes });
            }}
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
          bookNotesSync={bookNotesSync ?? undefined}
          book={selectedBook}
          activeGrab={activeGrab}
          onClose={() => setSelectedBook(null)}
          onPlayLibraryItem={(id) => void playLibraryItem(id, selectedBook)}
          onGrabEdition={(title, ed) =>
            void handleGrabEdition(title, ed, selectedBook)
          }
          onImportAndSave={(title, ed) => {
            if (
              !savedItems.some(
                (item) => item.id === selectedBook.id && item.isBookmarked
              )
            ) {
              void handleToggleSave(selectedBook);
            }
            void handleGrabEdition(title, ed, selectedBook, {
              playOnReady: false,
            });
            setNotice('Importing to Saved...');
            setTimeout(() => setNotice(null), 2500);
          }}
          onSelectAuthor={handleSelectAuthor}
          onSelectSeries={handleSelectSeries}
          onSelectNarrator={handleSelectNarrator}
          onSelectGenre={handleSelectGenre}
          onSelectPublisher={handleSelectPublisher}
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
          isOnline={isOnline}
          downloadProgress={downloadProgress}
          onCancelDownload={handleCancelDownload}
          offlineChapters={
            downloads.find(
              (d) =>
                d.libraryItemId ===
                (selectedBook.libraryItemId ??
                  selectedBook.defaultEdition.libraryItemId)
            )?.session.chapters
          }
          offlineTracks={
            downloads.find(
              (d) =>
                d.libraryItemId ===
                (selectedBook.libraryItemId ??
                  selectedBook.defaultEdition.libraryItemId)
            )?.session.tracks
          }
          onProgressUpdated={(itemId, update) => {
            if (update.isFinished) {
              handlePlaybackFinished(itemId);
            }
            void refreshHome();
          }}
          onRemovedFromContinueListening={(id) =>
            void handleRemoveFromContinueListening(id, false)
          }
          personalRating={getPersonalRating(selectedBook)}
          onRate={(b, r) => void handleRateBook(b, r)}
        />
      )}

      {session && (
        <AudioPlayer
          key={session.sessionId.startsWith('offline-') ? offlineSessionLaunch : session.sessionId}
          session={session}
          bookNotesSync={bookNotesSync ?? undefined}
          book={playingBook}
          liveUpdate={livePlayback?.session === session ? livePlayback.event : undefined}
          autoPlay={sessionAutoPlay}
          preferences={preferences}
          onUpdatePreferences={handleUpdatePreferences}
          bookSpeed={
            Object.hasOwn(bookSpeeds, session.libraryItemId)
              ? bookSpeeds[session.libraryItemId]
              : null
          }
          onUpdateBookSpeed={(id, spd) => void handleUpdateBookSpeed(id, spd)}
          theme={resolvedTheme}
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
          onFinished={handlePlaybackFinished}
          onRestart={async () => {
            await playLibraryItem(session.libraryItemId, playingBook, {
              skipAutoSeries: true,
              expandPlayer: playerExpanded,
              preferCached: session.sessionId.startsWith('offline-'),
            });
          }}
          onSelectAuthor={(author) => {
            setPlayerExpanded(false);
            handleSelectAuthor(author);
          }}
          onSelectSeries={(seriesTitle) => {
            setPlayerExpanded(false);
            handleSelectSeries(seriesTitle);
          }}
          isDownloaded={downloads.some(
            (d) => d.libraryItemId === session.libraryItemId
          )}
          downloading={downloadingItemId === session.libraryItemId}
          downloadProgress={downloadProgress}
          onCancelDownload={handleCancelDownload}
          onDownload={(id) => void handleDownloadItem(id)}
          onOfflineProgress={handleOfflineProgress}
          onRemotePosition={(position) => {
            if (user) rememberDownloadedPosition(user.id, session.libraryItemId, position);
          }}
          seriesNotes={seriesNotes}
          onSeriesNotesChanged={handleSeriesNotesChanged}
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
  getPersonalRating,
}: {
  title: string;
  items: CatalogBook[];
  onSelectBook: (book: CatalogBook) => void;
  onSelectAuthor: (author: string) => void;
  onSelectSeries: (seriesTitle: string) => void;
  getPersonalRating?: (book: CatalogBook) => number | null;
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
              personalRating={getPersonalRating?.(book) ?? null}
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
  onSelectAuthor,
  onSelectSeries,
  onRemoveFromContinueListening,
}: {
  item: LibraryItem;
  onClick: () => void;
  onSelectAuthor?: (author: string) => void;
  onSelectSeries?: (seriesTitle: string) => void;
  onRemoveFromContinueListening?: () => void;
}) {
  const pct = item.progress
    ? Math.min(100, Math.round(item.progress.progress * 100))
    : 0;
  const primarySeries = item.seriesName?.trim()
    ? parseSeriesLabel(item.seriesName.split(',')[0])
    : null;
  const hasKnownAuthor =
    Boolean(item.authorName) && item.authorName !== 'Unknown Author';

  return (
    <div className="w-36 sm:w-40 shrink-0 text-left group relative">
      {onRemoveFromContinueListening && (
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            onRemoveFromContinueListening();
          }}
          aria-label="Remove from Continue Listening"
          title="Remove from Continue Listening"
          className="absolute top-2 right-2 z-10 w-6 h-6 rounded-full bg-black/65 text-white/80 hover:text-white hover:bg-black/85 flex items-center justify-center opacity-80 sm:opacity-0 sm:group-hover:opacity-100 focus:opacity-100 transition cursor-pointer"
        >
          <X className="w-3.5 h-3.5" />
        </button>
      )}
      <button
        type="button"
        onClick={onClick}
        className="w-full text-left cursor-pointer"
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
      </button>
      {hasKnownAuthor && onSelectAuthor ? (
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            onSelectAuthor(item.authorName);
          }}
          className="block max-w-full text-xs text-[var(--text-secondary)] hover:text-[var(--accent)] hover:underline truncate text-left cursor-pointer"
        >
          {item.authorName}
        </button>
      ) : (
        <p className="text-xs text-[var(--text-secondary)] truncate">
          {item.authorName}
        </p>
      )}
      {primarySeries && primarySeries.title && (
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            onSelectSeries?.(primarySeries.title);
          }}
          className="block max-w-full text-[11px] text-[var(--text-muted)] hover:text-[var(--accent)] hover:underline truncate text-left mt-0.5 cursor-pointer"
        >
          {primarySeries.title}
          {primarySeries.seq ? ` #${primarySeries.seq}` : ''}
        </button>
      )}
      {item.duration > 0 && (
        <p className="text-[11px] text-[var(--text-muted)] mt-0.5">
          {formatDuration(item.duration)}
        </p>
      )}
    </div>
  );
}

