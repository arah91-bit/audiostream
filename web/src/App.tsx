import { CatalogRow, noFilters } from './components/CatalogRow';
import { useListenerLayout } from './useListenerLayout';
import { useSectionStatus, type Section } from './components/SectionStatus';
import type { SavedSection } from './components/SavedView';
import { bookmarksChanged, readMarks, syncMarks } from './offline/audioBookmarks';
import { useDownloads, deviceStatus } from './offline/useDownloads';
import { bookSpeedKey, readBookSpeed } from './playbackDisplay';
import { PageTitle } from './components/Brand';
import { ListeningCard } from './components/ListeningCard';
import { ConfirmDialog } from './components/ConfirmDialog';
import { formatBytes as downloadSize } from './offline/downloadManager';
import { readCatalogCache, writeCatalogCache } from './catalogCache';
import { upcomingRelease } from './upcomingRelease';
import { nativeListener, fetchForListener, readAndroidIdentity, readAndroidPlayback, subscribeAndroidPlayback, subscribeAndroidStop, type AndroidPlayback } from './androidListener';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  Bookmark,
  CheckCircle2,
  LayoutDashboard,
  Loader2,
  Search,
  X,
} from 'lucide-react';
import {
  applyReadyGrabToBook,
  getEditionLibraryItemId,
  isAudiobookshelfAdmin,
  parseSeriesLabel,
  type AuthUser,
  BrowseCategory,
  BrowseCategoryResponse,
  BrowseFeed,
  CatalogBook,
  CatalogCollectionType,
  CatalogSortOption,
  Edition,
  EbookImport,
  GrabJob,
  HomeFeed,
  LibraryItem,
  OfflineDownloadRecord,
  PlaybackSession,
  ResumePoint,
  PlayQueueItem,
  PlayQueueState,
  SavedBook,
  UserPreferences,
  UserPreferencesPatch,
} from '@audiostream/shared';
import { api, ApiError, SESSION_EXPIRED_EVENT, type ServerStatus } from './api';
import { AudioPlayer, PlayerSheet, type ActivePlaybackState, type AudioPlayerControls } from './components/AudioPlayer';
import { SyncedReader } from './components/SyncedReader';
import { audioPoint, resumeFromReader } from './offline/readingSync';
import { BookDetailModal } from './components/BookDetailModal';
import { CatalogCollectionView } from './components/CatalogCollectionView';
import { BottomNav, type NavTab } from './components/BottomNav';
import { BrowseView } from './components/BrowseView';
import { CatalogCard } from './components/CatalogCard';
import { ShelfStrip } from './components/ShelfStrip';
import { searchWarning } from './searchWarning';
import { LoginView } from './components/LoginView';
import { ListenerMigration } from './components/ListenerMigration';
import { ListenerStats } from './components/ListenerStats';
import { SavedView } from './components/SavedView';
import { SettingsView } from './components/SettingsView';
import {
  downloadAutomaticAudio,
  downloadLibraryItem,
  matchesAudio,
  getPausedDownloadProgress,
  getOfflinePlaybackSession,
  reconcileDownloadedSession,
  getOfflineStorageEstimate,
  removeDownloadedItem,
} from './offline/downloadManager';
import {
  enqueueOfflineMutation,
  getLastKnownUser,
  wasExplicitlySignedOut,
  isOfflineOrNetworkError,
  LAST_USER_KEY,
  readOfflineMutations,
  readOfflineSnapshot,
  setLastKnownUser,
  writeOfflineSnapshot,
  writeOfflineDownloads,
  type StoredOfflineDownloadRecord,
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

async function restoreAndroidDownloads(user: AuthUser) {
  if (!nativeListener) return;
  try {
    const response = await fetchForListener('/android/download/list', { method: 'POST' });
    if (!response.ok) return;
    const existing = await response.json() as { session: PlaybackSession; totalBytes: number; downloadedAt: number }[];
    if (!existing.length) return;
    await writeOfflineDownloads(user.id, (downloads) => [
      ...downloads,
      ...existing.filter(({ session }) => !downloads.some(({ libraryItemId }) => libraryItemId === session.libraryItemId))
        .map<StoredOfflineDownloadRecord>(({ session, totalBytes, downloadedAt }) => ({
          mediaCacheVersion: 2,
          libraryItemId: session.libraryItemId,
          book: libraryItemToCatalogBook({
            id: session.libraryItemId, title: session.title, subtitle: null,
            authorName: session.authorName, narratorName: session.narratorName,
            seriesName: session.seriesName ?? null, duration: session.duration, coverUrl: session.coverUrl,
            progress: null,
          }),
          session, totalBytes, downloadedAt, trackUrls: session.tracks.map((track) => track.streamUrl),
        })),
    ]);
  } catch {
    // Browser snapshots remain available if the native collection cannot be read.
  }
}

// Wi-Fi can remain connected while the server is unreachable. Only bound
// requests that can fall back to a known listener or a completed download.
const offlineFallbackDelayMs = 2_500;

export function App() {
  const [user, setUser] = useState<AuthUser | null>(() =>
    window.AudioStreamAndroid ? readAndroidIdentity() ?? getLastKnownUser() : null);
  const [authChecked, setAuthChecked] = useState(Boolean(user));
  const [signingOut, setSigningOut] = useState(false);
  const [needsSignIn, setNeedsSignIn] = useState(false);
  const [showSignIn, setShowSignIn] = useState(false);

  async function activateListener(listener: AuthUser | null) {
    await setLastKnownUser(listener);
    setUser(listener);
    setNeedsSignIn(false);
    setShowSignIn(false);
  }

  useEffect(() => {
    let cancelled = false;
    async function checkIdentity() {
      if (!nativeListener && wasExplicitlySignedOut()) {
        setAuthChecked(true);
        return;
      }
      const remembered = window.AudioStreamAndroid && (readAndroidIdentity() ?? getLastKnownUser());
      if (remembered) {
        void setLastKnownUser(remembered);
        return;
      }
      const cachedListener = getLastKnownUser() ?? readAndroidIdentity();
      let listener: AuthUser | null;
      let expired = false;
      try {
        listener = navigator.onLine === false
          ? cachedListener ?? readAndroidIdentity()
          : (await api.me(cachedListener ? AbortSignal.timeout(offlineFallbackDelayMs) : undefined)).user;
      } catch (err) {
        listener = cachedListener ?? readAndroidIdentity();
        expired = err instanceof ApiError && err.status === 401;
      }
      if (cancelled) return;
      if (listener) {
        await setLastKnownUser(listener);
        await restoreAndroidDownloads(listener);
      }
      if (cancelled) return;
      setNeedsSignIn(expired);
      setUser(listener);
      setAuthChecked(true);
    }
    function syncIdentity(event: StorageEvent) {
      if (event.key !== LAST_USER_KEY) return;
      cancelled = true;
      setUser(getLastKnownUser());
      setNeedsSignIn(false);
      setShowSignIn(false);
      setAuthChecked(true);
    }
    const sessionExpired = () => setNeedsSignIn(true);
    window.addEventListener(SESSION_EXPIRED_EVENT, sessionExpired);
    window.addEventListener('storage', syncIdentity);
    void checkIdentity();
    return () => {
      cancelled = true;
      window.removeEventListener(SESSION_EXPIRED_EVENT, sessionExpired);
      window.removeEventListener('storage', syncIdentity);
    };
  }, []);

  async function handleLogout() {
    setSigningOut(true);
    const clearIdentity = setLastKnownUser(null);
    setUser(null);
    await Promise.all([clearIdentity, api.logout().catch(() => {})]);
    setSigningOut(false);
  }

  if (!authChecked || signingOut) {
    return (
      <div className="min-h-dvh flex items-center justify-center bg-[var(--bg-app)]">
        <Loader2 className="w-7 h-7 animate-spin text-[var(--accent)]" />
      </div>
    );
  }

  if (!user || showSignIn) {
    return <LoginView onSuccess={(listener) => void activateListener(listener)}
      onCancel={user ? () => setShowSignIn(false) : undefined} />;
  }

  return <ListenerApp key={user.id} user={user} onLogout={() => void handleLogout()}
    needsSignIn={needsSignIn} setNeedsSignIn={setNeedsSignIn} onSignIn={() => nativeListener ? nativeListener.signIn() : setShowSignIn(true)} />;
}

function ListenerApp({
  user, onLogout, needsSignIn, setNeedsSignIn, onSignIn,
}: {
  user: AuthUser;
  onLogout: () => void;
  needsSignIn: boolean;
  setNeedsSignIn: (expired: boolean) => void;
  onSignIn: () => void;
}) {
  const [showGoal, setShowGoal] = useState(false);
  const [savedSection, setSavedSection] = useState<SavedSection>('For later');
  const [emptyPlayer, setEmptyPlayer] = useState(false);
  const [ebookAttempt, setEbookAttempt] = useState(0);
  const [browseAttempt, setBrowseAttempt] = useState(0);
  const sections = useSectionStatus(user.id);
  const previousTabs = useRef<NavTab[]>([]);
  const [activeTab, setActiveTab] = useState<NavTab>('home');
  const [preferences, setPreferences] = useState<UserPreferences>(
    makeDefaultPreferences
  );
  const [syncingPrefs, setSyncingPrefs] = useState(false);

  const [home, setHome] = useState<HomeFeed | null>(null);
  const [loadingHome, setLoadingHome] = useState(false);

  const browseKey = JSON.stringify([user.id, 'browse-feed']);
  const [browseFeed, setBrowseFeed] = useState<BrowseFeed | null>(() => readCatalogCache<BrowseFeed>(browseKey) ?? null);
  const [loadingBrowse, setLoadingBrowse] = useState(false);
  const [filters, setFilters] = useState(noFilters);
  const [browseSort, setBrowseSort] = useState<CatalogSortOption>('featured');
  const [activeCategory, setActiveCategory] = useState<BrowseCategory | null>(
    null
  );
  const [categoryResults, setCategoryResults] = useState<CatalogBook[] | null>(
    null
  );
  const [categoryFailed, setCategoryFailed] = useState(false);
  const [categoryAttempt, setCategoryAttempt] = useState(0);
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
  const [searchIssue, setSearchIssue] = useState<string | null>(null);
  const [searchAttempt, setSearchAttempt] = useState(0);
  const [searchHasMore, setSearchHasMore] = useState(false);
  const [searchNextOffset, setSearchNextOffset] = useState(0);
  const [loadingMoreSearch, setLoadingMoreSearch] = useState(false);
  const searchRequestIdRef = useRef(0);
  const prevSearchQueryRef = useRef('');

  const [bookDetail, setBookDetail] = useState<{
    book: CatalogBook;
    queuedEdition?: Edition;
    picked?: Edition;
  } | null>(null);
  const selectedBook = bookDetail?.book ?? null;
  const importLaunch = useRef<{ bookId: string; asin: string; mode: 'audio' | 'ebook' } | null>(null);
  const explicitGrabs = useRef(new Set<string>());
  const [followOnOpen, setFollowOnOpen] = useState(false);
  const recentKey = 'audiostream:last-reader:' + user.id;
  const [recentReader, setRecentReader] = useState(() => {
    try { return localStorage.getItem(recentKey); } catch { return null; }
  });
  const [ebooks, setEbooks] = useState<EbookImport[]>([]);
  const readerControls = useRef<{ dismiss: () => boolean }>(null);
  const [readerFullscreen, setReaderFullscreen] = useState(false);
  const readerAudio = useRef<ResumePoint | undefined>(undefined);
  const [reading, setReading] = useState<EbookImport | null>(null);
  const readingId = reading?.book.id ?? null;
  const readingRef = useRef(readingId);
  readingRef.current = readingId;
  function setSelectedBook(book: CatalogBook | null, picked?: Edition) {
    importLaunch.current = null;
    setBookDetail(book ? { book, picked } : null);
  }
  const [savedItems, setSavedItems] = useState<SavedBook[]>([]);
  const [queue, setQueue] = useState<PlayQueueItem[]>([]);
  const selectedQueueItem = bookDetail?.queuedEdition
    ? queue.find((item) => item.book.id === bookDetail.book.id)
    : undefined;
  const [queueOverridden, setQueueOverridden] = useState(false);
  const [queueUpdatedAt, setQueueUpdatedAt] = useState(0);
  const [downloads, setDownloads] = useState<OfflineDownloadRecord[]>([]);
  const [automaticAudioLimit, setAutomaticAudioLimit] = useState(() => readOfflineSnapshot(user.id).automaticAudioLimit ?? 0);
  const [automaticSeriesRequests, setAutomaticSeriesRequests] = useState(() => readOfflineSnapshot(user.id).automaticSeriesRequests === true);
  const [automaticNotice, setAutomaticNotice] = useState('');
  const autoAttempts = useRef(new Set<string>());
  const manuallyRemoved = useRef(new Set<string>());
  const readingDownload = reading && downloads.find(({ ebook }) =>
    ebook?.book.id === reading.book.id && ebook.asset?.revision === reading.asset?.revision);
  const [downloadingItemId, setDownloadingItemId] = useState<string | null>(
    null
  );
  const [downloadProgress, setDownloadProgress] = useState(0);
  const [storageUsage, setStorageUsage] = useState<{
    totalBytes: number;
    downloadCount: number;
  }>({ totalBytes: 0, downloadCount: 0 });
  const [isOnline, setIsOnline] = useState(() =>
    typeof navigator !== 'undefined' ? navigator.onLine : true
  );
  const transfer = useRef<{id: string; controller: AbortController} | null>(null);
  const [downloadError, setDownloadError] = useState<{id: string; message: string}>();
  function copy(id: string) { return downloads.find(record => record.libraryItemId === id); }
  function playable(id: string) {
    const record = copy(id);
    const check = record && files.checks.get(record);
    return Boolean(record && check && check.audio !== 'missing' && check.audio !== 'unsupported');
  }
  function cancelDownload(id: string) {
    if (transfer.current?.id === id) transfer.current.controller.abort();
  }
  const [pendingMarks, setPendingMarks] = useState(0);
  useEffect(() => {
    function update() {
      try { setPendingMarks(readMarks(user.id).edits.length); } catch { /* Unavailable storage */ }
    }
    update();
    if (isOnline && !needsSignIn) void syncMarks(user.id).catch(() => setSyncFailed(true));
    window.addEventListener(bookmarksChanged, update);
    window.addEventListener('storage', update);
    return () => { window.removeEventListener(bookmarksChanged, update); window.removeEventListener('storage', update); };
  }, [user.id, isOnline, needsSignIn]);
  const [pendingSyncCount, setPendingSyncCount] = useState(0);
  const [lastSyncedAt, setLastSyncedAt] = useState(() => readOfflineSnapshot(user.id).lastSyncedAt);
  const [syncFailed, setSyncFailed] = useState(false);
  const [catalogView, setCatalogView] = useState<{
    type: CatalogCollectionType;
    name: string;
  } | null>(null);
  const [catalogItems, setCatalogItems] = useState<CatalogBook[]>([]);
  const [catalogLoading, setCatalogLoading] = useState(false);
  const [catalogError, setCatalogError] = useState<string | null>(null);
  const [activeGrab, setActiveGrab] = useState<GrabJob | null>(null);
  const [session, setSession] = useState<(PlaybackSession & { readAlong?: boolean }) | null>(null);
  const [restoredPlayback, setRestoredPlayback] = useState<AndroidPlayback>();
  const [sessionAutoPlay, setSessionAutoPlay] = useState(true);
  const [lastPlayedItemId, setLastPlayedItemId] = useState<string | null>(null);
  const [playerExpanded, setPlayerExpanded] = useState(false);
  const files = useDownloads(downloads, [activeTab, savedSection, selectedBook?.id, isOnline, playerExpanded].join(':'));
  const playerControls = useRef<AudioPlayerControls>(null);
  const [playbackState, setPlaybackState] = useState<ActivePlaybackState>({
    playing: false,
    globalTime: 0,
    speed: 1,
  });
  const [resuming, setResuming] = useState<string | null>(null);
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
  const queueVersion = useRef(0);
  type QueueWriteResult = 'saved' | 'queued' | 'rejected';
  const queueWrite = useRef<Promise<QueueWriteResult> | null>(null);
  const queueRef = useRef<PlayQueueItem[]>(queue);
  queueRef.current = queue;
  const savedItemsRef = useRef<SavedBook[]>(savedItems);
  savedItemsRef.current = savedItems;
  const dismissedGrabsRef = useRef(new Map<string, string>());
  const withoutDismissedGrabs = useCallback(
    (items: SavedBook[]) => items.flatMap((item) => {
      if (
        !item.unstartedGrab ||
        dismissedGrabsRef.current.get(item.id) !== item.unstartedGrab.id
      ) return [item];
      return item.isBookmarked ? [{ ...item, unstartedGrab: null }] : [];
    }),
    []
  );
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

  const applyReconciledPosition = useCallback((itemId: string, currentTime: number, rejectedAt: number, changedAt: number) => {
    playerControls.current?.applyPosition(itemId, currentTime, rejectedAt, changedAt);
  }, []);

  const performReconnectSync = useCallback(async () => {
    if (needsSignIn) return;
    setSyncingPrefs(true);
    void syncMarks(user.id).catch(() => setSyncFailed(true));
    try {
      const version = queueVersion.current;
      const reconciled = await flushOfflineSync({
        userId: user.id,
        preferences,
        queue: {
          items: queueRef.current,
          overridden: queueOverriddenRef.current,
          updatedAt: queueUpdatedAt,
        },
        saved: savedItems,
        applyPosition: applyReconciledPosition,
      });
      setLastSyncedAt(reconciled.syncedAt);
      setSyncFailed(false);
      setPreferences(reconciled.preferences);
      applyTheme(reconciled.preferences.theme);
      applyQueue(reconciled.queue, version);
      setSavedItems(withoutDismissedGrabs(reconciled.saved));
      setPendingSyncCount(readOfflineMutations(user.id).length);
      const feed = await api.home();
      setHome(feed);
      for (const name of ['home','saved','queue'] as const) sections.mark(name,'ready');
      void writeOfflineSnapshot(user.id, { home: feed });
    } catch {
      setSyncFailed(true);
    } finally {
      setSyncingPrefs(false);
    }
  }, [user, preferences, queueUpdatedAt, savedItems, withoutDismissedGrabs, needsSignIn, applyReconciledPosition]);

  useEffect(() => {
    if (!window.AudioStreamAndroid) return;
    let active = true;
    void restoreAndroidDownloads(user).then(() => {
      if (active) setDownloads(readOfflineSnapshot(user.id).downloads);
    });
    return () => { active = false; };
  }, [user]);

  const [serverState, setServerState] = useState<'connecting' | 'connected' | 'disconnected'>('connecting');
  const [services, setServices] = useState<ServerStatus>();
  const [standalone, setStandalone] = useState(() => readOfflineSnapshot(user.id).standalone === true);
  const reconnectSync = useRef(performReconnectSync);
  reconnectSync.current = performReconnectSync;
  useEffect(() => {
    if (needsSignIn || !isOnline) return;
    const controller = new AbortController();
    let unreachable = false;
    let checking = false;
    function refresh() {
      if (document.hidden || checking) return;
      checking = true;
      void api.status(controller.signal).then(status => {
        if (controller.signal.aborted || !status.mode) return;
        if (!window.AudioStreamAndroid) {
          setServerState('connected');
          if (unreachable) void reconnectSync.current();
          unreachable = false;
        }
        setServices(status);
        const local = status.mode === 'standalone';
        setStandalone(local);
        if (readOfflineSnapshot(user.id).standalone !== local) {
          void writeOfflineSnapshot(user.id, { standalone: local });
        }
      }).catch(error => {
        if (controller.signal.aborted || window.AudioStreamAndroid ||
            (error instanceof ApiError && error.status < 500)) return;
        unreachable = true;
        setServerState('disconnected');
      }).finally(() => { checking = false; });
    }
    refresh();
    const timer = window.setInterval(refresh, 60_000);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      controller.abort();
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [needsSignIn, isOnline, user.id]);
  const requestsAvailable = services?.spokarr ?? !standalone;
  // Returning to the home network need not trigger a browser online event.
  useEffect(() => {
    if (!pendingSyncCount || needsSignIn || !isOnline || syncingPrefs) return;
    const retry = () => {
      if (!document.hidden && navigator.onLine) void reconnectSync.current();
    };
    const timer = window.setInterval(retry, 30_000);
    document.addEventListener('visibilitychange', retry);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', retry);
    };
  }, [pendingSyncCount, needsSignIn, isOnline, syncingPrefs]);
  useEffect(() => {
    const android = window.AudioStreamAndroid;
    if (!android) return;
    let active = true;
    let checking = false;
    let lastConnected: boolean | undefined;
    function update(connected: boolean) {
      setServerState(connected ? 'connected' : 'disconnected');
      if (connected && lastConnected === false) void reconnectSync.current();
      if (connected !== lastConnected) android?.serverConnected?.(connected);
      lastConnected = connected;
    }
    async function check() {
      if (!navigator.onLine) {
        update(false);
        return;
      }
      if (checking || document.hidden) return;
      checking = true;
      try {
        const { user: verified } = await api.me();
        if (active) {
          setNeedsSignIn(verified.id !== user.id);
          update(navigator.onLine && verified.id === user.id);
        }
      } catch (error) {
        if (active) {
          update(false);
          if (error instanceof ApiError && [401, 409].includes(error.status)) {
            setNeedsSignIn(true);
          }
        }
      } finally {
        checking = false;
      }
    }
    function reconnect() {
      setServerState('connecting');
      void check();
    }
    void check();
    const timer = window.setInterval(check, 30000);
    window.addEventListener('online', reconnect);
    window.addEventListener('offline', check);
    document.addEventListener('visibilitychange', check);
    return () => {
      active = false;
      clearInterval(timer);
      window.removeEventListener('online', reconnect);
      window.removeEventListener('offline', check);
      document.removeEventListener('visibilitychange', check);
    };
  }, [user.id, setNeedsSignIn]);

  useEffect(() => {
    const handleOnline = () => {
      autoAttempts.current.clear();
      setIsOnline(true);
      if (!window.AudioStreamAndroid) void performReconnectSync();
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

  useEffect(() => {
    if (!user) return;
    const snap = readOfflineSnapshot(user.id);
    const pending = readOfflineMutations(user.id);
    for (const mutation of pending) {
      if (mutation.type === 'dismiss_grab') {
        dismissedGrabsRef.current.set(mutation.bookId, mutation.jobId);
      }
    }
    const cachedSaved = withoutDismissedGrabs(snap.saved);
    if (snap.preferences) {
      setPreferences(snap.preferences);
      applyTheme(snap.preferences.theme);
    }
    if (snap.home) setHome(snap.home);
    if (snap.saved.length > 0) setSavedItems(cachedSaved);
    if (snap.queue.items.length > 0 || snap.queue.updatedAt > 0) {
      setQueue(snap.queue.items);
      setQueueOverridden(snap.queue.overridden);
      setQueueUpdatedAt(snap.queue.updatedAt);
    }
    setLastPlayedItemId(snap.lastPlayedItemId ?? null);
    setDownloads(snap.downloads);
    void refreshStorageUsage(snap.downloads);

    setPendingSyncCount(pending.length);

    if (needsSignIn || navigator.onLine === false) {
      for (const name of ['home','saved','queue','ebooks'] as const) sections.mark(name, 'failed');
      setLoadingHome(false);
      return;
    }

    for (const name of ['home','saved','queue'] as const) sections.mark(name, 'loading');
    setLoadingHome(true);
    const version = queueVersion.current;
    let pendingSync = Promise.resolve();
    if (pending.length > 0) {
      pendingSync = flushOfflineSync({
        userId: user.id,
        preferences: snap.preferences ?? preferences,
        queue: snap.queue,
        saved: cachedSaved,
        applyPosition: applyReconciledPosition,
      })
        .then((reconciled) => {
          sections.mark('saved','ready'); sections.mark('queue','ready');
          setLastSyncedAt(reconciled.syncedAt);
          setSyncFailed(false);
          setPreferences(reconciled.preferences);
          applyTheme(reconciled.preferences.theme);
          applyQueue(reconciled.queue, version);
          const items = withoutDismissedGrabs(reconciled.saved);
          setSavedItems(items);
          resumePendingSavedGrab(items);
          setPendingSyncCount(readOfflineMutations(user.id).length);
        })
        .catch(() => { setSyncFailed(true); sections.mark('saved','failed'); sections.mark('queue','failed'); });
    } else {
      void loadPreferencesFromServer();
      void retrySection('saved');
      void retrySection('queue');
    }
    void pendingSync.then(() => retrySection('home'));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user, loadPreferencesFromServer, refreshStorageUsage, withoutDismissedGrabs]);

  const nextScheduledRelease = savedItems.reduce(
    (next, item) => Math.min(next, item.queueOnReleaseAt ?? Infinity), Infinity
  );
  useEffect(() => {
    if (!user || !Number.isFinite(nextScheduledRelease)) return;
    let cancelled = false;
    async function refreshReleased() {
      if (Date.now() < nextScheduledRelease || !navigator.onLine) return;
      try {
        const version = queueVersion.current;
        const [saved, state] = await Promise.all([api.getSaved(), api.getQueue()]);
        if (cancelled) return;
        applyQueue(state, version);
        setSavedItems(withoutDismissedGrabs(saved.items));
      } catch {
        // Retry on the next tick after a temporary connection failure.
      }
    }
    const timer = setInterval(() => void refreshReleased(), 60_000);
    return () => { cancelled = true; clearInterval(timer); };
  }, [user, nextScheduledRelease, withoutDismissedGrabs]);

  useEffect(() => {
    if (!user) return;
    void writeOfflineSnapshot(user.id, {
      user,
      preferences,
      saved: savedItems,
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
    savedItems,
    queue,
    queueOverridden,
    queueUpdatedAt,
    lastPlayedItemId,
  ]);

  useEffect(() => {
    if (activeTab !== 'browse' || needsSignIn) return;
    void retrySection('browse');
  }, [user.id, activeTab, isOnline, needsSignIn, browseAttempt]);

  async function retrySection(key: Section) {
    const version = queueVersion.current;
    sections.mark(key, 'loading');
    try {
      if (key === 'saved') {
        const result = await api.getSaved();
        const items = withoutDismissedGrabs(result.items ?? []);
        setSavedItems(items);
        resumePendingSavedGrab(items);
      } else if (key === 'queue') {
        applyQueue(await api.getQueue(), version);
      } else if (key === 'home') {
        setLoadingHome(true);
        const feed = await api.home();
        setHome(feed);
        void writeOfflineSnapshot(user.id, { home: feed });
      } else if (key === 'browse') {
        setLoadingBrowse(true);
        const feed = await api.browse();
        setBrowseFeed(feed);
        writeCatalogCache(browseKey, feed);
      } else {
        setEbookAttempt(a => a + 1);
        return;
      }
      sections.mark(key, 'ready');
    } catch { sections.mark(key, 'failed'); }
    finally {
      if (key === 'home') setLoadingHome(false);
      if (key === 'browse') setLoadingBrowse(false);
    }
  }

  useEffect(() => {
    const reqId = ++categoryRequestIdRef.current;
    setCategoryFailed(false);
    if (!activeCategory) {
      setCategoryResults(null);
      setLoadingCategory(false);
      setCategoryHasMore(false);
      setCategoryNextOffset(0);
      setLoadingMoreCategory(false);
      return;
    }
    let cancelled = false;
    const key = JSON.stringify([user.id, 'browse', activeCategory.id, browseSort]);
    const cached = readCatalogCache<BrowseCategoryResponse>(key);
    setCategoryResults(cached?.items ?? null);
    setLoadingCategory(true);
    setCategoryHasMore(false);
    setCategoryNextOffset(0);
    setLoadingMoreCategory(false);
    api
      .browseCategory(activeCategory.id, 0, browseSort)
      .then((res) => {
        if (!cancelled && categoryRequestIdRef.current === reqId) {
          writeCatalogCache(key, res);
          setCategoryResults(res.items);
          setCategoryHasMore(Boolean(res.hasMore));
          setCategoryNextOffset(res.nextOffset ?? res.items.length);
          setLoadingCategory(false);
        }
      })
      .catch(() => {
        if (!cancelled && categoryRequestIdRef.current === reqId) {
          setCategoryFailed(!cached);
          setCategoryHasMore(Boolean(cached?.hasMore));
          setCategoryNextOffset(cached?.nextOffset ?? cached?.items.length ?? 0);
          setLoadingCategory(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [user.id, activeCategory, browseSort, categoryAttempt]);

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
    setSearchIssue(null);
    let cancelled = false;
    const trimmed = query.trim();
    const isSortOnlyChange =
      trimmed.length > 0 && prevSearchQueryRef.current === trimmed;
    prevSearchQueryRef.current = trimmed;
    if (!trimmed) {
      setSearchResults(null);
      setSearching(false);
      setSearchHasMore(false);
      setSearchNextOffset(0);
      setLoadingMoreSearch(false);
      return;
    }
    setSearching(true);
    setSearchResults([]);
    setSearchHasMore(false);
    setSearchNextOffset(0);
    setLoadingMoreSearch(false);
    const timer = setTimeout(
      () => {
        api
          .search(trimmed, 0, browseSort)
          .then((res) => {
            if (cancelled || searchRequestIdRef.current !== reqId) {
              return;
            }
            setSearchIssue(searchWarning(res));
            setSearchResults(res.items);
            setSearchHasMore(Boolean(res.hasMore));
            setSearchNextOffset(res.nextOffset ?? res.items.length);
            setSearching(false);
          })
          .catch(() => {
            if (cancelled || searchRequestIdRef.current !== reqId) return;
            setSearchIssue('Search is unavailable. Try again.');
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
  }, [query, browseSort, searchAttempt]);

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
        const warning = searchWarning(res);
        if (warning) setSearchIssue(warning);
        setSearchResults((prev) => appendUniqueBooks(prev, res.items));
        setSearchHasMore(Boolean(res.hasMore));
        setSearchNextOffset(res.nextOffset ?? offset + res.items.length);
      })
      .catch(() => {
        if (searchRequestIdRef.current !== reqId) return;
        setSearchIssue('Could not load more matches. Retry to refresh the search.');
        setSearchHasMore(false);
      })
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
    const dismissOverlay = () => playerExpandedRef.current
      ? playerControls.current?.dismissSheet()
      : readerControls.current?.dismiss();
    const goBack = () => {
      const cancel = document.querySelector<HTMLButtonElement>('dialog[data-confirmation][open] [data-cancel]');
      if (cancel) { cancel.click(); return true; }
      const empty = document.querySelector<HTMLButtonElement>('dialog[open] [aria-label="Close Now Playing"]');
      if (empty) { empty.click(); return true; }
      if (playerExpandedRef.current) {
        setPlayerExpanded(false);
      } else if (readingRef.current) {
        setReading(null);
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
        setActiveTab(previousTabs.current.pop() ?? 'home');
      } else {
        return false;
      }
      return true;
    };
    const handlePopState = () => {
      if (dismissOverlay()) {
        // Keep the current screen in history until its overlays are dismissed.
        window.history.pushState({ audiostreamNav: true }, '');
        return;
      }
      isPopStateRef.current = goBack();
    };
    const nativeBack = () => dismissOverlay() || goBack();
    if (nativeListener) window.handleAndroidBack = nativeBack;
    window.addEventListener('popstate', handlePopState);
    return () => {
      window.removeEventListener('popstate', handlePopState);
      if (window.handleAndroidBack === nativeBack) delete window.handleAndroidBack;
    };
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

    if (pushedDeeper && !nativeListener) {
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
      if (isOfflineOrNetworkError(err) || (err instanceof ApiError && (err.status === 401 || err.status >= 500))) {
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

      if (queueRef.current.some(item => item.source === 'manual')) return;
      const remaining = res.items.filter((candidate, idx) => {
        if (candidate.progress?.isFinished) return false;
        if (!getEditionLibraryItemId(candidate, candidate.defaultEdition) && upcomingRelease(candidate.defaultEdition)) return false;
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
      await changeQueue(nextQueue, false, () => api.replaceQueue(nextQueue, false));
    } catch {
      // Ignore transient series fetch failure
    }
  }

  useEffect(() => {
    if (!nativeListener || !user) return;
    const restore = (current: AndroidPlayback) => {
      if (!current.session || (session && session.libraryItemId !== current.itemId)) return;
      if (window.AudioStreamAndroid?.takeShowPlayer?.()) {
        setReading(null);
        setSelectedBook(null);
        setPlayerExpanded(true);
      }
      if (!session) {
        if (window.AudioStreamAndroid) setRestoredPlayback(current);
        setSessionAutoPlay(false);
        setSession({ ...current.session, currentTime: current.position,
          positionChangedAt: current.positionChangedAt ?? current.session.positionChangedAt });
      }
    };
    const current = readAndroidPlayback();
    if (current) restore(current);
    const unsubscribe = subscribeAndroidPlayback(restore);
    const stop = subscribeAndroidStop((itemId) => {
      if (session?.libraryItemId !== itemId) return;
      setSession(null);
      setPlayerExpanded(false);
    });
    return () => { unsubscribe(); stop(); };
  }, [user, session]);

  async function playLibraryItem(
    itemId: string,
    book?: CatalogBook | null,
    options?: {
      skipAutoSeries?: boolean;
      seriesName?: string | null;
      expandPlayer?: boolean;
      autoPlay?: boolean;
      preferDownload?: boolean;
      canLaunch?: () => boolean;
      pendingGrabId?: string;
      readAlong?: { audioRevision: string; start: number };
    }
  ): Promise<boolean> {
    if (options?.canLaunch && !options.canLaunch()) return false;
    const launchSession = (nextSession: PlaybackSession & { readAlong?: boolean }) => {
      const readAlong = options?.readAlong;
      if (readAlong && nextSession.audioRevision !== readAlong.audioRevision) return false;
      const paired = downloads.find((d) => d.libraryItemId === itemId)?.ebook ??
        ebooks.find((e) => e.status === 'ready' && matchesAudio(e.book, itemId));
      if (paired) {
        const live = session?.libraryItemId === itemId ? playerControls.current?.position() : undefined;
        nextSession = resumeFromReader(user.id, paired, nextSession, live?.changedAt);
        if (live && live.changedAt > (nextSession.positionChangedAt ?? 0)) {
          nextSession = { ...nextSession, currentTime: live.offset, positionChangedAt: live.changedAt, fromReader: false };
        }
      }
      if (readAlong) {
        nextSession = { ...nextSession, currentTime: readAlong.start, fromReader: true, readAlong: true };
      } else if (reading && session?.sessionId === nextSession.sessionId && session.libraryItemId === itemId &&
          (!nextSession.fromReader || (session.fromReader && session.positionChangedAt === nextSession.positionChangedAt))) {
        setReading(null);
        setPlayerExpanded(true);
        playerControls.current?.resume();
        return;
      }
      if (!readAlong) setReading(null);
      setRestoredPlayback(undefined);
      setSessionAutoPlay(options?.autoPlay !== false);
      setEmptyPlayer(false);
      setSession(nextSession);
      setLastPlayedItemId(nextSession.libraryItemId);
      setPlaybackState({
        playing: false,
        globalTime: nextSession.currentTime,
        speed: preferences.defaultSpeed,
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

    const offlineSession = playable(itemId) ? getOfflinePlaybackSession(user.id, itemId) : null;
    const preferDownload = options?.preferDownload || (window.AudioStreamAndroid && serverState !== 'connected');
    if ((offlineSession && ((!standalone && preferDownload) || serverState === 'disconnected')) ||
        needsSignIn || navigator.onLine === false) {
      if (offlineSession) {
        return launchSession(offlineSession) !== false;
      }
      setNotice('Offline: download this audiobook while online to play.');
      setTimeout(() => setNotice(null), 2500);
      return false;
    }

    const startSignal = offlineSession ? AbortSignal.timeout(offlineFallbackDelayMs) : undefined;
    try {
      const start = api.startPlay(itemId, Boolean(options?.pendingGrabId), user.id, startSignal);
      const nextSession = standalone && offlineSession
        ? await reconcileDownloadedSession(user.id, offlineSession, start)
        : (await start).session;
      if (options?.canLaunch && !options.canLaunch()) return false;
      if (launchSession(nextSession) === false) return false;
      if (book && options?.pendingGrabId) {
        void api.dismissSavedGrab(book.id, options.pendingGrabId).catch(() => {});
      }
      if (!options?.skipAutoSeries) {
        void maybeAutoEnqueueSeries(book, options?.seriesName, itemId);
      }
      return true;
    } catch (err) {
      if (options?.canLaunch && !options.canLaunch()) return false;
      if (offlineSession && (nativeListener || isOfflineOrNetworkError(err) ||
          (err instanceof ApiError ? err.status >= 500 : startSignal?.aborted))) {
        return launchSession(offlineSession) !== false;
      }
      console.error('Failed to start playback:', err);
      return false;
    }
  }

  function applyQueue(state: PlayQueueState, version: number) {
    if (queueVersion.current !== version || queueWrite.current) return;
    setQueue(state.items ?? []);
    setQueueOverridden(Boolean(state.overridden));
    setQueueUpdatedAt(state.updatedAt ?? 0);
  }

  // Serialize requests so a slow edit cannot undo a subsequent reorder or
  // clear. A later edit includes any earlier changes that have yet to sync.
  async function changeQueue(next: PlayQueueItem[], overridden: boolean, write: () => Promise<PlayQueueState>) {
    const previous = queueWrite.current;
    const version = ++queueVersion.current;
    const before = { items: queueRef.current, overridden: queueOverriddenRef.current, updatedAt: queueUpdatedAt };
    const timestamp = Math.max(Date.now(), queueUpdatedAt + 1);
    setQueue(next);
    setQueueOverridden(overridden);
    setQueueUpdatedAt(timestamp);

    async function persist(): Promise<QueueWriteResult> {
      if (previous) await previous;
      if (version !== queueVersion.current || wasExplicitlySignedOut() ||
          (getLastKnownUser()?.id ?? user.id) !== user.id) return 'rejected';
      if (needsSignIn || !navigator.onLine) {
        queueOfflineReplace(next, overridden, timestamp);
        return 'queued';
      }
      try {
        const pending = readOfflineMutations(user.id).some(change => change.type === 'queue_replace');
        const state = await (previous || pending ? api.replaceQueue(next, overridden) : write());
        if (version !== queueVersion.current) return 'rejected';
        setQueue(state.items);
        setQueueOverridden(state.overridden);
        setQueueUpdatedAt(state.updatedAt);
        return 'saved';
      } catch (error) {
        if (version !== queueVersion.current) return 'rejected';
        const retryable = error instanceof ApiError
          ? error.status === 401 || error.status >= 500
          : isOfflineOrNetworkError(error);
        if (retryable) {
          queueOfflineReplace(next, overridden, timestamp);
          return 'queued';
        }
        setQueue(before.items);
        setQueueOverridden(before.overridden);
        setQueueUpdatedAt(before.updatedAt);
        return 'rejected';
      }
    }
    const request = persist();
    queueWrite.current = request;
    try {
      return await request;
    } finally {
      if (queueWrite.current === request) {
        queueWrite.current = null;
        queueVersion.current++;
      }
    }
  }

  function queueOfflineReplace(nextItems: PlayQueueItem[], overridden: boolean, now: number) {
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
    if (!requestsAvailable || owned || upcomingRelease(edition) ||
        ebooks.some(entry => entry.book.id === book.id && entry.status === 'ready')) return;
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
    if (!getEditionLibraryItemId(book, edition) && upcomingRelease(edition)) {
      try {
        const { item } = await api.saveBook(book, {
          asin: edition.primaryAsin,
          releaseAt: new Date(edition.releaseDate + 'T00:00:00').getTime(),
        });
        setSavedItems(prev => [item, ...prev.filter(saved => saved.id !== item.id)]);
        setNotice('Saved. This audiobook will join your queue on its expected release date.');
      } catch {
        setNotice('Couldn’t schedule this audiobook. Check your connection and try again.');
      }
      setTimeout(() => setNotice(null), 4000);
      return;
    }
    const alreadyInQueue = queueRef.current.some((q) => q.book.id === book.id);
    const nextQueue = alreadyInQueue
      ? queueRef.current
      : [
          ...queueRef.current,
          { book, edition, addedAt: Date.now(), source: 'manual' as const },
        ];
    const result = await changeQueue(nextQueue, true, () => api.addToQueue(book, edition, 'manual'));
    if (result === 'rejected') return;
    setNotice('Added to Play Queue.');
    setTimeout(() => setNotice(null), 2000);
    if (result === 'saved') maybePreGrabBook(book, edition);
  }

  function handleReorderQueue(nextQueue: PlayQueueItem[]) {
    return changeQueue(nextQueue, true, () => api.replaceQueue(nextQueue, true));
  }

  function handleRemoveFromQueue(bookId: string, advance = false) {
    const next = queueRef.current.filter((item) => item.book.id !== bookId);
    if (next.length === queueRef.current.length) return;
    return changeQueue(next, advance ? queueOverriddenRef.current : true, () => api.removeFromQueue(bookId, advance));
  }

  function handleClearQueue() {
    return changeQueue([], true, () => api.clearQueue());
  }

  function handleSelectQueueItem(item: PlayQueueItem) {
    setPlayerExpanded(false);
    importLaunch.current = null;
    setBookDetail({ book: item.book, queuedEdition: item.edition });
  }

  function handlePlayQueueItem(
    item: PlayQueueItem,
    options?: { expandPlayer?: boolean; libraryItemId?: string }
  ) {
    const resolvedId = options?.libraryItemId ?? getEditionLibraryItemId(item.book, item.edition);
    const existingGrab = savedItemsRef.current.find(
      (s) => s.id === item.book.id && s.unstartedGrab?.asins[0] === item.edition.primaryAsin
    )?.unstartedGrab;
    if (options?.expandPlayer === false && !resolvedId && !existingGrab?.libraryItemId &&
        ebooks.some(entry => entry.book.id === item.book.id && entry.status === 'ready')) {
      setNotice('This book has an ebook only. Choose Import & Listen to request the audiobook.');
      setTimeout(() => setNotice(null), 4000);
      return;
    }
    if (!resolvedId && !requestsAvailable && !existingGrab?.libraryItemId) {
      setNotice('This audiobook is unavailable. It will stay in your queue.');
      setTimeout(() => setNotice(null), 4000);
      return;
    }
    const release = !resolvedId && upcomingRelease(item.edition);
    if (release) {
      setNotice(`${item.book.title} is expected on ${release}.`);
      setTimeout(() => setNotice(null), 4000);
      return;
    }
    function advance() {
      void handleRemoveFromQueue(item.book.id, true);
    }
    if (resolvedId) {
      return playLibraryItem(resolvedId, item.book, {
        skipAutoSeries: true,
        expandPlayer: options?.expandPlayer,
      }).then(opened => { if (opened) advance(); return opened; });
    }

    if (existingGrab && existingGrab.status !== 'failed') {
      if (existingGrab.status === 'ready' && existingGrab.libraryItemId) {
        void playLibraryItem(existingGrab.libraryItemId, item.book, {
          skipAutoSeries: true,
          expandPlayer: options?.expandPlayer,
        }).then(opened => { if (opened) advance(); });
      } else {
        advance();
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
      onAccepted: advance,
      playOnReady: true,
      forcePlay: true,
      expandPlayer: options?.expandPlayer,
    });
  }

  function handleNearEnd() {
    const nextItem = queueRef.current[0];
    if (!nextItem) return;
    if (standalone && nextItem.source === 'series' && !automaticSeriesRequests) return;
    maybePreGrabBook(
      nextItem.book,
      nextItem.edition ?? nextItem.book.defaultEdition
    );
  }

  function handleBookEnded() {
    const nextItem = queueRef.current[0];
    if (!nextItem) return;
    if (standalone && nextItem.source === 'series' && !automaticSeriesRequests &&
        !getEditionLibraryItemId(nextItem.book, nextItem.edition)) return;
    handlePlayQueueItem(nextItem, { expandPlayer: false });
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
            return [{
              ...item,
              isBookmarked: false,
              bookmarkUpdatedAt: now,
              updatedAt: now,
            }];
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
        const items = withoutDismissedGrabs(res.item ? [res.item] : []);
        setSavedItems((prev) => {
          const rest = prev.filter((item) => item.id !== book.id);
          return [...items, ...rest];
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
            ? {
                ...item,
                book,
                isBookmarked: true,
                bookmarkUpdatedAt: now,
                updatedAt: now,
              }
            : item
        );
      }
      return [
        {
          id: book.id,
          book,
          isBookmarked: true,
          bookmarkUpdatedAt: now,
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
      const items = withoutDismissedGrabs([res.item]);
      setSavedItems((prev) => [
        ...items,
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

  async function handleDismissSavedGrab(item: SavedBook, job: GrabJob) {
    const { id: bookId } = item;
    if (dismissedGrabsRef.current.get(bookId) === job.id) return;
    dismissedGrabsRef.current.set(bookId, job.id);
    setSavedItems((prev) => withoutDismissedGrabs(prev));

    try {
      await api.dismissSavedGrab(bookId, job.id);
    } catch (err) {
      if (user && isOfflineOrNetworkError(err)) {
        const timestamp = Date.now();
        const next = enqueueOfflineMutation(user.id, {
          id: `dismiss-grab-${bookId}-${timestamp}`,
          type: 'dismiss_grab',
          bookId,
          jobId: job.id,
          timestamp,
        });
        setPendingSyncCount(next.length);
        return;
      }
      if (dismissedGrabsRef.current.get(bookId) !== job.id) return;
      dismissedGrabsRef.current.delete(bookId);
      setSavedItems((prev) => {
        const existing = prev.find((saved) => saved.id === bookId);
        if (!existing) return [{ ...item, unstartedGrab: job }, ...prev];
        if (existing.unstartedGrab) return prev;
        return prev.map((saved) =>
          saved.id === bookId ? { ...saved, unstartedGrab: job } : saved
        );
      });
      setNotice('Could not remove the import. Try again.');
      setTimeout(() => setNotice(null), 2500);
    }
  }

  async function handleDownloadItem(itemId: string, book?: CatalogBook | null, automaticLimit?: number) {
    if (!user || downloadingItemId || transfer.current) return;
    const controller = new AbortController();
    transfer.current = { id: itemId, controller };
    const prior = copy(itemId);
    const check = prior && files.checks.get(prior);
    setDownloadError(undefined);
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

    setDownloadingItemId(itemId);
    setDownloadProgress(getPausedDownloadProgress(user.id, itemId));
    try {
      const record = automaticLimit
        ? await downloadAutomaticAudio(user.id, targetBook, itemId, automaticLimit, setDownloadProgress)
        : await downloadLibraryItem(user.id, targetBook, itemId, setDownloadProgress, {
            signal: controller.signal, repair: check?.audio === 'missing', replaceText: check?.missingText,
          });
      if (!record) {
        setAutomaticNotice('Skipped “' + targetBook.title + '”. Its size is unknown or exceeds the remaining limit.');
        return;
      }
      setDownloads((prev) => {
        const next = [
          record,
          ...prev.filter((d) => d.libraryItemId !== itemId),
        ];
        void refreshStorageUsage(next);
        return next;
      });
      if (automaticLimit) {
        setAutomaticNotice('Saved “' + targetBook.title + '”. Check Downloads for offline availability.');
        return;
      }
      setNotice(record.ebook
        ? `Downloaded audiobook and ebook for "${record.book.title}".`
        : 'Audiobook saved. Use Add ebook in Offline Downloads when the ebook is ready.');
      setTimeout(() => setNotice(null), 2500);
    } catch {
      if (automaticLimit) {
        setAutomaticNotice('Could not save “' + targetBook.title + '”. Check your connection and available storage.');
        return;
      }
      const progress = getPausedDownloadProgress(user.id, itemId);
      setDownloadError({ id: itemId, message: controller.signal.aborted
        ? 'Download canceled. Resume when ready.' : 'Could not save this recording. Check your connection and device storage.' });
      if (controller.signal.aborted) return;
      setNotice(progress > 0
        ? `Download paused at ${progress}%. Resume when connected.`
        : 'Failed to download audiobook for offline playback.');
      setTimeout(() => setNotice(null), 2500);
    } finally {
      transfer.current = null;
      setDownloadingItemId(null);
      setDownloadProgress(0);
    }
  }

  useEffect(() => {
    if (!session || !playbackState.playing || !automaticAudioLimit || downloadingItemId ||
        !isOnline || needsSignIn || services?.mode !== 'standalone' || !services.libraryReady) return;
    const next = queue[0];
    const candidates = [
      { id: session.libraryItemId, book: undefined },
      { id: next && getEditionLibraryItemId(next.book, next.edition), book: next?.book },
    ];
    for (const { id, book } of candidates) {
      if (!id || autoAttempts.current.has(id) || manuallyRemoved.current.has(id) ||
          downloads.some(download => download.libraryItemId === id)) continue;
      autoAttempts.current.add(id);
      void handleDownloadItem(id, book, automaticAudioLimit);
      break;
    }
  }, [session, playbackState.playing, automaticAudioLimit, downloadingItemId, isOnline, needsSignIn, services, queue, downloads]);

  async function changeAutomaticDownloads(limit: number) {
    await writeOfflineSnapshot(user.id, { automaticAudioLimit: limit });
    autoAttempts.current.clear();
    setAutomaticNotice('');
    setAutomaticAudioLimit(limit);
  }

  const [removingDownload, setRemovingDownload] = useState<string>();
  const removing = downloads.find(item => item.libraryItemId === removingDownload);

  function handleRemoveDownload(itemId: string) {
    setRemovingDownload(itemId);
  }

  async function confirmRemoveDownload(itemId: string) {
    setRemovingDownload(undefined);
    if (!user) return;
    try {
      const next = await removeDownloadedItem(user.id, itemId);
      manuallyRemoved.current.add(itemId);
      autoAttempts.current.clear();
      setAutomaticNotice('');
      setDownloads(next);
      void refreshStorageUsage(next);
      setNotice('Removed offline download.');
    } catch {
      setNotice('Could not remove the offline download.');
    }
    setTimeout(() => setNotice(null), 2000);
  }

  function handleOfflineProgress(info: {
    libraryItemId: string;
    sessionId: string;
    currentTime: number;
    timeListened: number;
    duration: number;
    timestamp: number;
  }) {
    const next = enqueueOfflineMutation(user.id, {
      id: `prog-${info.libraryItemId}`,
      type: 'playback_progress',
      libraryItemId: info.libraryItemId,
      sessionId: info.sessionId,
      currentTime: info.currentTime,
      timeListened: info.timeListened,
      duration: info.duration,
      timestamp: info.timestamp,
    });
    setPendingSyncCount(next.length);
  }

  function upsertSavedGrab(book: CatalogBook, job: GrabJob) {
    if (dismissedGrabsRef.current.get(book.id) === job.id) return;
    const now = Date.now();
    const enrichedBook = applyReadyGrabToBook(book, job);
    setSavedItems((prev) => {
      const existing = prev.find(
        (item) => item.id === book.id || item.unstartedGrab?.id === job.id
      );
      if (existing) {
        return prev.map((item) =>
          item.id === existing.id
            ? {
                ...item,
                book: applyReadyGrabToBook(item.book, job),
                unstartedGrab: job,
                bookmarkUpdatedAt:
                  item.bookmarkUpdatedAt ?? (item.isBookmarked ? item.updatedAt : undefined),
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

  const androidOnline = Boolean(window.AudioStreamAndroid && serverState === 'connected' && isOnline && !needsSignIn);
  const watchEbooks = (!nativeListener || androidOnline || serverState === 'connected') && isOnline && !needsSignIn;
  const inSaved = activeTab === 'saved';
  const pollEbooks = ebooks.some(item => item.status === 'searching');
  useEffect(() => {
    if (!watchEbooks) {
      if (window.AudioStreamAndroid && !androidOnline) setEbooks([]);
      return;
    }
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const refresh = async () => {
      try {
        const { items } = await api.ebooks(controller.signal);
        if (!controller.signal.aborted && Array.isArray(items)) {
          sections.mark('ebooks','ready');
          setEbooks(items);
        }
      } catch {
        if (!controller.signal.aborted) sections.mark('ebooks','failed');
        // A disconnected session can reconnect without cancelling its import.
      } finally {
        if (pollEbooks && !controller.signal.aborted) timer = setTimeout(() => void refresh(), androidOnline ? 30000 : 1500);
      }
    };
    void refresh();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [watchEbooks, androidOnline, ebookAttempt, pollEbooks, playerExpanded, inSaved, selectedBook?.id]);

  function openEbook(item: EbookImport, follow = false) {
    if (item.status !== 'ready') return;
    setFollowOnOpen(follow);
    setRecentReader(item.book.id);
    try { localStorage.setItem(recentKey, item.book.id); } catch { /* Session only */ }
    if (!follow) playerControls.current?.pause();
    const download = downloads.find((d) => d.ebook?.book.id === item.book.id &&
      d.ebook.asset?.revision === item.asset?.revision);
    const id = (follow && item.readAlong?.itemId) || download?.libraryItemId || item.book.libraryItemId;
    const stored = id && getOfflinePlaybackSession(user.id, id);
    const live = session && (id === session.libraryItemId || matchesAudio(item.book, session.libraryItemId))
      ? playerControls.current?.position() : undefined;
    readerAudio.current = stored && (stored.positionChangedAt ?? 0) > (live?.changedAt ?? 0)
      ? audioPoint(stored) : live;
    setPlayerExpanded(false);
    setSelectedBook(null);
    setReading(item);
  }

  useEffect(() => {
    const intent = importLaunch.current;
    if (!intent || intent.mode !== 'ebook' || intent.bookId !== selectedBook?.id) return;
    const ebook = ebooks.find((item) => item.book.id === intent.bookId);
    if (ebook?.status === 'ready') openEbook(ebook);
  }, [ebooks, selectedBook?.id]);

  function rememberEbook(item: EbookImport) {
    setEbooks((previous) => [item, ...previous.filter((other) => other.book.id !== item.book.id)]);
  }

  const [editionError, setEditionError] = useState<{ book: string; asin: string; message: string }>();
  function reportEbookError() {
    setNotice('Could not start the ebook search. Try again from the book details.');
    setTimeout(() => setNotice(null), 4000);
  }

  async function importBook(book: CatalogBook, edition: Edition, mode: 'audio' | 'ebook') {
    if (nativeListener) {
      if (selectedQueueItem) handlePlayQueueItem({ ...selectedQueueItem, edition });
      else await handleGrabEdition(book.title, edition, book);
      return;
    }
    const intent = { bookId: book.id, asin: edition.primaryAsin, mode };
    importLaunch.current = intent;
    setEditionError(undefined);
    let textRequest: Promise<void> | undefined;
    const textFailed = () => {
      if (importLaunch.current === intent) {
        importLaunch.current = null;
        setEditionError({book: book.id, asin: edition.primaryAsin, message: 'Could not start the ebook search. Try again.'});
      } else if (!selectedBookRef.current) reportEbookError();
    };
    const existingEbook = ebooks.find((item) => item.book.id === book.id);
    if (mode === 'ebook' && existingEbook?.status === 'ready') {
      openEbook(existingEbook);
      return;
    }
    const owned = Boolean(getEditionLibraryItemId(book, edition));
    if (!existingEbook && (!owned || mode === 'ebook')) {
      textRequest = api.startEbook(book, edition.primaryAsin).then(({ item }) => {
        if (item) rememberEbook(item);
      }).catch(textFailed);
    } else if (mode === 'ebook' && existingEbook) {
      textRequest = api.retryEbook(book.id).then(({ item }) => rememberEbook(item)).catch(textFailed);
    }

    const advance = () => {
      if (mode === 'audio' && selectedQueueItem) void handleRemoveFromQueue(book.id, true);
    };
    if ((mode === 'ebook' && (owned || existingEbook)) || !requestsAvailable) return textRequest;
    const isSelected = () => {
      const active = importLaunch.current;
      return active?.bookId === book.id && active.asin === edition.primaryAsin &&
        selectedBookRef.current?.id === book.id;
    };
    const mayPlay = () => isSelected() && importLaunch.current?.mode === 'audio';
    const existing = savedItemsRef.current.find((item) =>
      item.id === book.id && item.unstartedGrab?.asins[0] === edition.primaryAsin,
    )?.unstartedGrab;
    if (existing?.status === 'ready' && existing.libraryItemId) {
      if (mayPlay()) await playLibraryItem(existing.libraryItemId, book, { canLaunch: mayPlay, pendingGrabId: existing.id })
        .then(opened => { if (opened) advance(); });
    } else if (existing && existing.status !== 'failed') {
      advance();
      setActiveGrab(existing);
      attachGrabEventSource(existing, book, { canLaunch: mayPlay });
    } else {
      const key = JSON.stringify([book.id, edition.primaryAsin]);
      if (explicitGrabs.current.has(key)) return;
      explicitGrabs.current.add(key);
      await handleGrabEdition(book.title, edition, book, { canLaunch: mayPlay, isSelected, onAccepted: advance })
        .finally(() => explicitGrabs.current.delete(key));
    }
    await textRequest;
  }

  function resumePendingSavedGrab(items: SavedBook[]) {
    if (
      typeof EventSource === 'undefined' ||
      grabCleanupRef.current ||
      preGrabCleanupsRef.current.size > 0
    ) {
      return;
    }
    const pending = items.find(
      (item) =>
        item.unstartedGrab !== null &&
        item.unstartedGrab.status !== 'ready' &&
        item.unstartedGrab.status !== 'failed'
    );
    if (pending?.unstartedGrab) {
      attachGrabEventSource(pending.unstartedGrab, pending.book, {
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
      canLaunch?: () => boolean;
    }
  ) {
    const playOnReady = options?.playOnReady ?? true;
    const background = options?.background ?? false;
    const forcePlay = options?.forcePlay ?? false;

    preGrabCleanupsRef.current.get(job.id)?.();
    if (!background) {
      grabCleanupRef.current?.();
    }

    const es = new EventSource(`/api/jobs/${job.id}/events`, {
      withCredentials: true,
    });
    if (!background) {
      eventSourceRef.current = es;
    }

    let settled = false;
    let pollTimer: ReturnType<typeof setInterval> | null = null;
    let pollingInFlight = false;

    const cleanup = () => {
      if (settled) return;
      settled = true;
      if (pollTimer !== null) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
      document.removeEventListener('visibilitychange', handleVisibility);
      window.removeEventListener('online', handleOnlinePoll);
      es.close();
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
        setBookDetail((prev) =>
          prev?.book.id === targetBook.id
            ? {
                ...prev,
                book: applyReadyGrabToBook(prev.book, updated),
              }
            : prev
        );
        setQueue((prev) =>
          prev.map((q) =>
            q.book.id === targetBook.id
              ? {
                  ...q,
                  book: applyReadyGrabToBook(q.book, updated),
                  edition: q.edition.primaryAsin === updated.asins[0]
                    ? { ...q.edition, libraryItemId: resolvedId }
                    : q.edition,
                }
              : q
          )
        );
        if (
          playOnReady && (options?.canLaunch?.() ?? true) &&
          (forcePlay || selectedBookRef.current?.id === targetBook.id)
        ) {
          void playLibraryItem(resolvedId, targetBook, {
            expandPlayer: options?.expandPlayer,
            canLaunch: options?.canLaunch,
            pendingGrabId: options?.canLaunch ? updated.id : undefined,
          });
        }
        api.home().then(setHome).catch(() => {});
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
        applyGrabUpdate(res.job);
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

    es.onmessage = (ev) => {
      const updated = JSON.parse(ev.data) as GrabJob;
      applyGrabUpdate(updated);
    };

    es.onerror = () => {
      es.close();
      ensureFallbackPolling();
    };
  }

  async function handleGrabEdition(
    title: string,
    edition: Edition,
    book?: CatalogBook,
    options?: {
      onAccepted?: () => void;
      playOnReady?: boolean;
      background?: boolean;
      forcePlay?: boolean;
      expandPlayer?: boolean;
      canLaunch?: () => boolean;
      isSelected?: () => boolean;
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
      if (job.status !== 'failed') options?.onAccepted?.();
      dismissedGrabsRef.current.delete(targetBook.id);
      const detached = background || options?.isSelected?.() === false;
      if (!detached) setActiveGrab(job);
      upsertSavedGrab(targetBook, job);
      attachGrabEventSource(job, targetBook, { ...options, background: detached });
    } catch (err) {
      if (background || options?.isSelected?.() === false) {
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

  async function handleOpenNowPlaying() {
    if (session) {
      setPlayerExpanded(true);
      return;
    }

    const fallbackId = home?.continueListening[0]?.id ?? null;
    const targetId = lastPlayedItemId ?? fallbackId;

    if (!targetId) {
      setEmptyPlayer(true);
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
      setEmptyPlayer(true);
    }
  }

  async function resumeFromHome(item: LibraryItem) {
    if (session?.libraryItemId === item.id && playerControls.current) {
      playerControls.current.resume();
      setPlayerExpanded(true);
      return;
    }

    setResuming(item.id);
    const started = await playLibraryItem(item.id, libraryItemToCatalogBook(item));
    setResuming(null);
    if (!started && navigator.onLine !== false) {
      setNotice('Could not resume playback. Try again.');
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

  async function openCatalogCollection(
    type: CatalogCollectionType,
    name: string
  ) {
    const trimmed = name.trim();
    if (!trimmed) return;
    const reqId = ++catalogRequestRef.current;
    setSelectedBook(null);
    setCatalogView({ type, name: trimmed });
    const key = JSON.stringify([user.id, 'collection', type, trimmed]);
    const cached = readCatalogCache<CatalogBook[]>(key);
    setCatalogItems(cached ?? []);
    setCatalogLoading(!cached);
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
        writeCatalogCache(key, items);
        setCatalogItems(items);
      }
    } catch (err) {
      if (catalogRequestRef.current === reqId && !cached) {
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
    void openCatalogCollection('genre', genre);
  }

  function handleSelectPublisher(publisher: string) {
    void openCatalogCollection('publisher', publisher);
  }

  function openDownloads() {
    setSavedSection('Downloads');
    handleSelectTab('saved');
  }
  function handleSelectTab(tab: NavTab) {
    setEmptyPlayer(false);
    if (tab === 'home') previousTabs.current = [];
    else if (tab !== activeTab) previousTabs.current = [...previousTabs.current.filter(t => t !== tab), activeTab];
    if (tab === activeTab && !catalogView && !reading && window.scrollY) window.scrollTo(0, 0);
    setSelectedBook(null);
    setReading(null);
    setCatalogView(null);
    setActiveTab(tab);
  }

  const disconnected = !isOnline || needsSignIn || serverState === 'disconnected';
  const [resumeItem, ...otherListening] = [...(home?.continueListening ?? [])]
    .sort((a, b) => (disconnected ? Number(playable(b.id)) - Number(playable(a.id)) : 0) ||
      (b.progress?.lastUpdate ?? 0) - (a.progress?.lastUpdate ?? 0));

  function listeningCard(item: LibraryItem, featured = false) {
    const current = session?.libraryItemId === item.id;
    const offline = !isOnline || needsSignIn || serverState === 'disconnected';
    return (
      <ListeningCard key={item.id} item={item} featured={featured}
        listenerId={user.id} defaultSpeed={preferences.defaultSpeed}
        playback={current ? playbackState : undefined}
        resuming={resuming}
        needsConnection={offline && !current && !playable(item.id)}
        chapters={current ? session.chapters : copy(item.id)?.session.chapters ?? item.chapters}
        status={deviceStatus(files, copy(item.id))}
        onDetails={() => setSelectedBook(libraryItemToCatalogBook(item))}
        onSelectAuthor={handleSelectAuthor}
        onSelectSeries={handleSelectSeries}
        onResume={() => void resumeFromHome(item)}
      />
    );
  }

  const picked = bookDetail?.picked ?? bookDetail?.queuedEdition;
  const selectedEdition = picked ?? selectedBook?.defaultEdition;
  const resolvedDownloadItemId = selectedBook && selectedEdition ? getEditionLibraryItemId(selectedBook, selectedEdition) : null;
  const selectedDownload = resolvedDownloadItemId ? copy(resolvedDownloadItemId) : undefined;
  const selectedCheck = selectedDownload && files.checks.get(selectedDownload);
  const selectedEbook = selectedCheck?.readable ?? (!disconnected ? ebooks.find(item => item.book.id === selectedBook?.id ||
    (resolvedDownloadItemId && matchesAudio(item.book, resolvedDownloadItemId))) : undefined);
  const recent = downloads.map(dl => files.checks.get(dl)?.readable).find(item => item && item.book.id === recentReader)
    ?? (!disconnected && ebooks.find(item => item.book.id === recentReader && item.status === 'ready'));
  function matched(book: CatalogBook) {
    const id = getEditionLibraryItemId(book, book.defaultEdition);
    if (!id) return false;
    const download = copy(id);
    const local = download && files.checks.get(download)?.readable?.readAlong;
    if (local?.itemId === id && local.audioRevision === download?.session.audioRevision) return true;
    return !disconnected && ebooks.some(item => item.readAlong?.itemId === id &&
      (!download || item.readAlong.audioRevision === download.session.audioRevision));
  }
  const selectedProgress = home?.continueListening?.find(item => item.id === resolvedDownloadItemId)?.progress
    ?? (resolvedDownloadItemId && resolvedDownloadItemId === selectedBook?.libraryItemId ? selectedBook?.progress : null);
  const recording = session?.libraryItemId === resolvedDownloadItemId ? session : selectedDownload?.session;
  const selectedJob = savedItems.find(item => item.id === selectedBook?.id &&
    item.unstartedGrab?.asins[0] === selectedEdition?.primaryAsin)?.unstartedGrab;
  const playerDownload = session && copy(session.libraryItemId);
  const localEbook = playerDownload && files.checks.get(playerDownload)?.readable;
  const nowPlayingEbook = localEbook ?? (session && !disconnected && ebooks.find(item =>
    item.status === 'ready' && matchesAudio(item.book, session.libraryItemId)));
  const paired = nowPlayingEbook && session && nowPlayingEbook.readAlong?.itemId === session.libraryItemId &&
    nowPlayingEbook.readAlong.audioRevision === session.audioRevision;
  async function readWithAudio() {
    if (!resolvedDownloadItemId || !selectedEbook) return;
    if (session?.libraryItemId !== resolvedDownloadItemId) {
      const opened = await playLibraryItem(resolvedDownloadItemId, selectedBook, { expandPlayer:false,
        canLaunch: () => selectedBookRef.current === selectedBook });
      if (!opened) {
        setEditionError({book:selectedBook!.id,asin:selectedEdition!.primaryAsin,message:'Could not start this recording. Try again.'});
        return;
      }
    } else if (!playbackState.playing) playerControls.current?.resume();
    openEbook(selectedEbook,true);
  }
  const viewKey = reading ? 'reader' : catalogView ? JSON.stringify(catalogView)
    : activeTab === 'saved' ? 'saved/' + savedSection : activeTab;
  const bottomSpace = useListenerLayout(viewKey, !!reading, !!session, playerExpanded);
  const focusSearch = useRef(false);
  useLayoutEffect(() => {
    if (viewKey !== 'browse' || !focusSearch.current) return;
    focusSearch.current = false;
    document.querySelector<HTMLInputElement>('.catalog-query')?.focus();
  }, [viewKey]);
  const sectionMessage = (key: Section, cached: boolean) => sections.status(key, () => {
    if (key === 'browse') setBrowseAttempt(a => a + 1);
    else void retrySection(key);
  }, cached);
  const downloadsLink = <button type="button" onClick={openDownloads}
    className="min-h-11 px-2 font-semibold text-[var(--accent)]">Open downloads</button>;

  return (
    <div
      className="min-h-dvh bg-[var(--bg-app)] text-[var(--text-primary)] transition-colors duration-200"
      style={{ paddingBottom: `calc(${bottomSpace}px + env(safe-area-inset-bottom))` }}
    >
      {removing && <ConfirmDialog title="Remove download?" action="Remove file"
        description={`Remove “${removing.book.title}” (${downloadSize(removing.totalBytes)}) from this device? You’ll need a connection to download it again.`}
        onCancel={() => setRemovingDownload(undefined)}
        onConfirm={() => void confirmRemoveDownload(removing.libraryItemId)} />}
      <main inert={playerExpanded} style={reading ? { '--reader-bottom': `${bottomSpace}px` } as React.CSSProperties : undefined} className="max-w-5xl mx-auto px-4 pt-[calc(env(safe-area-inset-top)+1rem)] space-y-6">
        {needsSignIn && (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--border-subtle)] p-3 text-sm">
            <span>You can keep listening to downloads.</span>{downloadsLink}
            <button type="button" onClick={onSignIn} className="font-semibold text-[var(--accent)]">
              Sign in to reconnect
            </button>
          </div>
        )}
        {reading ? (
          <SyncedReader
            readAlong={{
              itemId: session?.libraryItemId, audioRevision: session?.audioRevision,
              seconds: playbackState.globalTime, playing: playbackState.playing,
              pause: () => playerControls.current?.pause(),
              play: (id, audioRevision, start, signal) => {
                if (session?.libraryItemId === id && session.audioRevision === audioRevision && playerControls.current) {
                  playerControls.current.readAlong(start);
                  return Promise.resolve(true);
                }
                return playLibraryItem(id, reading.book, {
                  preferDownload: Boolean(readingDownload), expandPlayer: false, readAlong: { start, audioRevision },
                  canLaunch: () => !signal.aborted,
                });
              },
            }}
            followOnOpen={followOnOpen}
            trackReading={standalone}
            localAudio={readerAudio.current}
            pending={setPendingSyncCount}
            ref={readerControls}
            key={JSON.stringify([user.id, reading.book.id, reading.asset?.revision])}
            onFullscreenChange={setReaderFullscreen}
            item={reading}
            downloadId={readingDownload?.libraryItemId}
            listenerId={user.id}
            onHome={() => handleSelectTab('home')}
            onListen={readingDownload
              ? () => void playLibraryItem(readingDownload.libraryItemId, readingDownload.book, { preferDownload: true })
              : reading.book.libraryItemId
              ? () => void playLibraryItem(reading.book.libraryItemId!, reading.book)
              : undefined}
          />
        ) : catalogView ? (
          <CatalogCollectionView
            key={JSON.stringify([catalogView.type, catalogView.name])}
            type={catalogView.type}
            name={catalogView.name}
            items={catalogItems}
            loading={catalogLoading}
            error={catalogError}
            onBack={() => setCatalogView(null)}
            onContinue={book => {
              const id = getEditionLibraryItemId(book,book.defaultEdition);
              if (!id || upcomingRelease(book.defaultEdition)) setSelectedBook(book);
              else void playLibraryItem(id,book).then(started => { if (!started) setSelectedBook(book); });
            }}
            renderCard={(book) => (
              <CatalogRow
                paired={matched(book)}
                volume={catalogView.type === 'series' ? book.series.find(s => s.title === catalogView.name)?.seq ?? undefined : undefined}
                status={deviceStatus(files,copy(book.libraryItemId ?? ''))}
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
            <header className="listener-header flex items-center justify-between">
              <PageTitle>AudioStream</PageTitle>
              <div className="flex items-center gap-2">
                {window.AudioStreamAndroid && (
                  <span role="status" title={`Server ${serverState}`}
                    className={`h-3 w-3 rounded-full ${serverState === 'connected' ? 'bg-[var(--success)]' : serverState === 'connecting' ? 'bg-[var(--gold)]' : 'bg-[var(--danger)]'}`}>
                    <span className="sr-only">Server {serverState}</span>
                  </span>
                )}
                {!nativeListener && !needsSignIn && isAudiobookshelfAdmin(user.type) && (
                  <a href="/setup" aria-label="Dashboard"
                    className="inline-flex min-h-10 items-center gap-1.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 text-sm font-semibold text-[var(--text-secondary)] hover:text-[var(--text-primary)]">
                    <LayoutDashboard className="h-4 w-4" aria-hidden="true" />
                    <span>Dashboard</span>
                  </a>
                )}
                <button
                  type="button"
                  onClick={() => {
                    focusSearch.current = true;
                    handleSelectTab('browse');
                  }}
                  aria-label="Search catalog"
                  className="p-2.5 rounded-xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer"
                >
                  <Search className="w-4 h-4" />
                </button>
              </div>
            </header>

            {!needsSignIn && isOnline && services?.mode === 'migration' && <ListenerMigration user={user} />}
            {!needsSignIn && (!isOnline || serverState === 'disconnected' || services?.libraryReady === false) && (
              <p role="status" className="text-sm text-[var(--text-secondary)]">
                {!isOnline || serverState === 'disconnected' ? 'You’re offline.' : 'The library is unavailable.'}
                {downloads.length > 0 ? ' You can still play downloaded books.' : ' Download books when connected to listen offline.'}
                {downloadsLink}
              </p>
            )}

            {!disconnected && sections.unavailable('home') && !loadingHome && <>
              {sectionMessage('home', Boolean(home))}{downloadsLink}
            </>}
            {disconnected && !playable(resumeItem?.id ?? '') && downloads.filter(dl => playable(dl.libraryItemId)).slice(0,3).map(dl =>
              <button className="player-sheet-button w-full" key={dl.libraryItemId}
                onClick={() => void playLibraryItem(dl.libraryItemId,dl.book,{preferDownload:true})}>Play {dl.book.title}</button>)}
            {loadingHome && !home ? (
              <div className="flex justify-center py-16">
                <Loader2 className="w-7 h-7 animate-spin text-[var(--accent)]" />
              </div>
            ) : (
              <div className="space-y-8">
                {!resumeItem && !disconnected && home && !sections.unavailable('home') &&
                  <button className="brand-action rounded-full min-h-12 px-6" onClick={() => handleSelectTab('browse')}>Browse books</button>}
                {services?.mode === 'standalone' && services.libraryReady && home && !sections.unavailable('home') && !resumeItem &&
                  !home.recommendationRows?.length && !home.discoverRows?.length && (
                  <p className="text-sm text-[var(--text-secondary)]">
                    Your library is empty. Ask the server owner to scan the audiobook folder.
                  </p>
                )}
                {resumeItem && listeningCard(resumeItem, true)}

                {recent && <button type="button" onClick={() => openEbook(recent)}
                  className="player-sheet-button flex w-full flex-wrap gap-x-3 text-left">
                  <span className="text-[var(--accent)]">Continue reading</span><span>{recent.book.title}</span>
                </button>}
                {otherListening.length > 0 && (
                  <section>
                    <ShelfStrip title="In Progress" heading={
                      <h2 className="text-lg font-bold text-[var(--text-primary)]">
                        In Progress
                      </h2>
                    }>
                      {otherListening.map(item => listeningCard(item))}
                    </ShelfStrip>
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

                {standalone && !needsSignIn && <button type="button" className="player-sheet-button text-sm" onClick={() => {
                  setShowGoal(true);
                  handleSelectTab('settings');
                }}>Your activity and daily goal</button>}
                {home?.discoverRows?.map((row) => (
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

        {activeTab === 'browse' && <>
          {sectionMessage('browse', Boolean(browseFeed))}
          {(disconnected || sections.unavailable('browse') && !loadingBrowse) && downloadsLink}
        </>}
        {activeTab === 'browse' && (
          <BrowseView
            paired={matched}
            filters={filters} onFilters={setFilters} allowCatalog={requestsAvailable}
            status={id => deviceStatus(files, copy(id))}
            localBooks={downloads.filter(dl => playable(dl.libraryItemId)).map(dl => ({
              ...dl.book, libraryItemId: dl.libraryItemId,
              progress: home?.continueListening?.find(item => item.id === dl.libraryItemId)?.progress ?? dl.book.progress,
              defaultEdition: dl.book.editions.find(ed => ed.libraryItemId === dl.libraryItemId) ?? {...dl.book.defaultEdition,libraryItemId:dl.libraryItemId}
            }))}
            query={query}
            onQueryChange={setQuery}
            sort={browseSort}
            onSortChange={setBrowseSort}
            searchResults={searchResults}
            searchIssue={searchIssue}
            onRetrySearch={() => setSearchAttempt(attempt => attempt + 1)}
            searching={searching}
            searchHasMore={searchHasMore}
            searchNextOffset={searchNextOffset}
            loadingMoreSearch={loadingMoreSearch}
            onLoadMoreSearch={handleLoadMoreSearch}
            browseFeed={browseFeed}
            loadingBrowse={loadingBrowse}
            activeCategory={activeCategory}
            categoryFailed={categoryFailed}
            onRetryCategory={() => setCategoryAttempt((attempt) => attempt + 1)}
            categoryResults={categoryResults}
            loadingCategory={loadingCategory}
            categoryHasMore={categoryHasMore}
            categoryNextOffset={categoryNextOffset}
            loadingMoreCategory={loadingMoreCategory}
            onLoadMoreCategory={handleLoadMoreCategory}
            onSelectCategory={setActiveCategory}
            onSelectBook={book => setSelectedBook(book,book.defaultEdition)}
            onSelectAuthor={handleSelectAuthor}
            onSelectSeries={handleSelectSeries}
          />
        )}

        {activeTab === 'saved' && savedSection !== 'Downloads' && <>
          {savedSection !== 'Queue' && sectionMessage('saved', savedItems.length > 0)}
          {savedSection === 'Queue' && sectionMessage('queue', queue.length > 0)}
          {savedSection === 'Requests' && sectionMessage('ebooks', ebooks.length > 0)}
        </>}
        {activeTab === 'saved' && (
          <SavedView
            selected={savedSection}
            select={setSavedSection}
            unavailable={sections.unavailable}
            files={files}
            onRepair={!downloadingItemId ? dl => void handleDownloadItem(dl.libraryItemId, dl.book) : undefined}
            items={savedItems}
            ebooks={ebooks}
            onRead={openEbook}
            onDownloadEbook={isOnline && !needsSignIn && !downloadingItemId
              ? (dl) => void handleDownloadItem(dl.libraryItemId, dl.book) : undefined}
            queue={queue}
            downloads={downloads}
            isOnline={!disconnected}
            onSelectBook={setSelectedBook}
            onPlayLibraryItem={async (id, preferDownload) => {
              if (await playLibraryItem(id, null, { preferDownload })) return;
              setNotice('Could not start this recording. Check your connection or repair the download.');
              setTimeout(() => setNotice(null), 4500);
            }}
            onToggleSave={(b) => void handleToggleSave(b)}
            onDismissGrab={(item, job) => void handleDismissSavedGrab(item, job)}
            onSelectQueueItem={handleSelectQueueItem}
            onReorderQueue={(next) => void handleReorderQueue(next)}
            onRemoveFromQueue={(id) => void handleRemoveFromQueue(id)}
            onClearQueue={() => void handleClearQueue()}
            onRemoveDownload={(id) => void handleRemoveDownload(id)}
          />
        )}

        {activeTab === 'settings' && (
          <>
            <SettingsView
              automaticAudioLimit={standalone ? automaticAudioLimit : undefined}
              automaticNotice={automaticNotice}
              onChangeAutomaticDownloads={changeAutomaticDownloads}
              automaticSeriesRequests={standalone && requestsAvailable ? automaticSeriesRequests : undefined}
              onChangeSeriesRequests={enabled => {
                setAutomaticSeriesRequests(enabled);
                void writeOfflineSnapshot(user.id, { automaticSeriesRequests: enabled });
              }}
              user={user}
              preferences={preferences}
              syncing={syncingPrefs}
              lastSyncedAt={lastSyncedAt}
              syncFailed={syncFailed}
              needsSignIn={needsSignIn}
              downloads={downloads}
              storageUsage={storageUsage}
              isOnline={isOnline}
              pendingSyncCount={pendingSyncCount + pendingMarks}
              onUpdatePreferences={(patch) => void handleUpdatePreferences(patch)}
              onSyncNow={() => void performReconnectSync()}
              onRemoveDownload={(id) => void handleRemoveDownload(id)}
              onLogout={onLogout}
            />
            {standalone && !needsSignIn && <ListenerStats listenerId={user.id} focusGoal={showGoal} onFocused={() => setShowGoal(false)} />}
            {nativeListener && (
              <button type="button" onClick={() => nativeListener?.changeServer()}
                className="mx-4 min-h-11 rounded-xl border border-[var(--border-subtle)] px-4 text-sm font-semibold">
                Change server
              </button>
            )}
          </>
        )}
          </>
        )}
      </main>

      {emptyPlayer && !session && <PlayerSheet title="Now Playing" onDismiss={() => setEmptyPlayer(false)}>
        <div className="space-y-4 pt-2">
          <p>{disconnected ? 'You’re offline. Choose a book saved on this device.' : 'Choose an audiobook to start listening.'}</p>
          <div className="flex gap-2 flex-wrap">
            {!disconnected && <button type="button" className="brand-action rounded-xl px-4 min-h-12" onClick={() => handleSelectTab('browse')}>Browse books</button>}
            {downloadsLink}
          </div>
        </div>
      </PlayerSheet>}
      {notice && (
        <div
          role="status"
          className="fixed left-1/2 -translate-x-1/2 z-40 rounded-full bg-[var(--bg-surface-elevated)] border border-[var(--border-subtle)] px-4 py-2 text-xs font-medium text-[var(--text-primary)] shadow-lg"
          style={{ bottom: `calc(${session ? 140 : 76}px + env(safe-area-inset-bottom))` }}
        >
          {notice}
        </div>
      )}

      {selectedBook && (
        <BookDetailModal
          key={selectedBook.id}
          book={selectedBook}
          initialEdition={selectedEdition}
          onSelectEdition={ed => {
            importLaunch.current = null;
            setEditionError(undefined);
            setBookDetail(current => current && { ...current, picked: ed });
          }}
          activeGrab={activeGrab?.asins[0] === selectedEdition?.primaryAsin ? activeGrab : selectedJob ?? null}
          position={session && session === recording ? playbackState.globalTime : selectedProgress?.currentTime ?? recording?.currentTime}
          duration={recording?.duration ?? selectedProgress?.duration}
          chapters={recording?.chapters ?? home?.continueListening?.find(item => item.id === resolvedDownloadItemId)?.chapters}
          onReadAlong={selectedEbook?.readAlong && selectedEbook.readAlong.itemId === resolvedDownloadItemId &&
            (!recording || recording.audioRevision === selectedEbook.readAlong.audioRevision) ? readWithAudio : undefined}
          speed={session && session === recording ? playbackState.speed
            : readBookSpeed(bookSpeedKey(user.id, resolvedDownloadItemId ?? '')) ?? preferences.defaultSpeed}
          offlineStatus={deviceStatus(files, selectedDownload)}
          deviceBytes={selectedDownload ? downloadSize(selectedDownload.totalBytes) : undefined}
          offline={disconnected}
          repairText={selectedCheck?.missingText}
          actionError={editionError?.book === selectedBook.id && editionError.asin === selectedEdition?.primaryAsin
            ? editionError.message : downloadError?.id === resolvedDownloadItemId ? downloadError?.message : undefined}
          onCancelDownload={!nativeListener ? cancelDownload : undefined}
          onClose={() => setSelectedBook(null)}
          onPlayLibraryItem={id => {
            if (selectedQueueItem) return handlePlayQueueItem(selectedQueueItem, { libraryItemId: id });
            return playLibraryItem(id, selectedBook, { canLaunch: () => selectedBookRef.current === selectedBook });
          }}
          onGrabEdition={(_title, ed) => importBook(selectedBook, ed, 'audio')}
          requestsAvailable={requestsAvailable}
          onImportAndRead={selectedEbook?.status === 'ready'
            ? () => openEbook(selectedEbook)
            : nativeListener ? undefined : (_title, ed) => importBook(selectedBook, ed, 'ebook')}
          ebook={selectedEbook}
          openReaderWhenReady={importLaunch.current?.mode === 'ebook'}
          onSelectAuthor={handleSelectAuthor}
          onSelectSeries={handleSelectSeries}
          onSelectNarrator={handleSelectNarrator}
          onSelectGenre={handleSelectGenre}
          onSelectPublisher={handleSelectPublisher}
          onAddToQueue={(b, ed) => void handleAddToQueue(b, ed)}
          scheduledForRelease={savedItems.some(item => item.id === selectedBook.id && item.queueOnReleaseAt)}
          isInQueue={queue.some((q) => q.book.id === selectedBook.id)}
          isSaved={savedItems.some(
            (item) => item.id === selectedBook.id && item.isBookmarked
          )}
          onToggleSave={(b) => void handleToggleSave(b)}
          onDownload={(id) => void handleDownloadItem(id, selectedBook)}
          onRemoveDownload={(id) => void handleRemoveDownload(id)}
          isDownloaded={Boolean(selectedDownload)}
          downloading={Boolean(downloadingItemId && downloadingItemId === resolvedDownloadItemId)}
          downloadBusy={Boolean(downloadingItemId)}
          downloadProgress={
            downloadingItemId === resolvedDownloadItemId
              ? downloadProgress
              : resolvedDownloadItemId ? getPausedDownloadProgress(user.id, resolvedDownloadItemId) : 0
          }
          listenerId={user.id}
          onProgressUpdated={() => void refreshHome()}
        />
      )}

      {session && (
        <div inert={readerFullscreen} className={reading ? 'reader-playback' : undefined}>
        <AudioPlayer
          key={session.fromReader ? JSON.stringify([session.sessionId, session.positionChangedAt]) : session.sessionId}
          ref={playerControls}
          pendingSyncCount={pendingSyncCount + pendingMarks}
          isOnline={isOnline && !needsSignIn && serverState !== 'disconnected'}
          listenerId={user.id}
          session={session}
          restoredPlayback={restoredPlayback}
          syncDownloaded={standalone && isOnline && !needsSignIn && serverState === 'connected'}
          autoPlay={sessionAutoPlay}
          preferences={preferences}
          expanded={playerExpanded}
          onExpandedChange={setPlayerExpanded}
          onPlaybackStateChange={setPlaybackState}
          queue={queue}
          onAddToQueue={(b, ed) => void handleAddToQueue(b, ed)}
          onReorderQueue={(next) => void handleReorderQueue(next)}
          onRemoveFromQueue={(id) => void handleRemoveFromQueue(id)}
          onClearQueue={() => void handleClearQueue()}
          onSelectQueueItem={handleSelectQueueItem}
          onNearEnd={handleNearEnd}
          onBookEnded={handleBookEnded}
          onSelectAuthor={(author) => {
            setPlayerExpanded(false);
            handleSelectAuthor(author);
          }}
          onSelectSeries={(seriesTitle) => {
            setPlayerExpanded(false);
            handleSelectSeries(seriesTitle);
          }}
          isDownloaded={playable(session.libraryItemId)}
          offlineStatus={deviceStatus(files, copy(session.libraryItemId))}
          onCancelDownload={!nativeListener ? cancelDownload : undefined}
          downloading={downloadingItemId === session.libraryItemId}
          downloadProgress={
            downloadingItemId === session.libraryItemId
              ? downloadProgress
              : getPausedDownloadProgress(user.id, session.libraryItemId)
          }
          onDownload={(id) => void handleDownloadItem(id)}
          resumeReadingPosition={() => {
            if (!nowPlayingEbook) return false;
            const next = resumeFromReader(user.id, nowPlayingEbook, session, playerControls.current?.position().changedAt);
            if (next === session) return false;
            setReading(null);
            setRestoredPlayback(undefined);
            setSessionAutoPlay(true);
            setSession(next);
            return true;
          }}
          onRead={nowPlayingEbook ? () => openEbook(nowPlayingEbook) : undefined}
          pairedBook={paired && nowPlayingEbook ? nowPlayingEbook : undefined} localText={Boolean(localEbook)}
          onReadAlong={paired && nowPlayingEbook ? () => {
            if (!playbackState.playing) playerControls.current?.resume();
            openEbook(nowPlayingEbook, true);
          } : undefined}
          onOfflineProgress={handleOfflineProgress}
          onClose={() => {
            nativeListener?.control(session.libraryItemId, 'stop', 0);
            setSession(null);
            setPlayerExpanded(false);
          }}
        />
        </div>
      )}

      {!playerExpanded && !readerFullscreen && !reading && (
        <BottomNav
          activeTab={activeTab}
          onSelectTab={handleSelectTab}
          onOpenNowPlaying={handleOpenNowPlaying}
        />
      )}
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
      <ShelfStrip title={title} heading={<h2 className="text-lg font-bold text-[var(--text-primary)]">{title}</h2>}>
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
      </ShelfStrip>
    </section>
  );
}
