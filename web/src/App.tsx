import { normalizeSeriesKey, type ListeningEvent, type BookRating, type SeriesCharacterNote } from '@audiostream/shared';
import { checkHealth, NETWORK_FAILURE_EVENT, NETWORK_RECOVERED_EVENT } from './api';
import { logDiagnostic } from './diagnostics';
import { rememberDownloadedPosition } from './offline/offlineStore';
import { isWifiAutoDownloadAllowed, selectNextAutoDownloadItem, type NetworkConnectionLike } from './offline/queueDownloadPolicy';
import { ConfirmDialog } from './components/ConfirmDialog';
import { formatBytes as downloadSize } from './offline/downloadManager';
import { localReading, offlineProjection, queueReading, rememberPassage, uploadReading } from './offline/readingSync';
import { EbookReader } from './components/EbookReader';
import { isWorkRecording } from '@audiostream/shared';
import { isListenerVisible, subscribeAndroidForeground, nativeListener, fetchForListener, readAndroidIdentity, readAndroidPlayback, subscribeAndroidPlayback, type AndroidPlayback } from './androidListener';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import {
  Bookmark,
  CheckCircle2,
  Headphones,
  LayoutDashboard,
  Loader2,
  Play,
  Search,
  X,
} from 'lucide-react';
import {
  applyReadyGrabToBook,
  getEditionLibraryItemId,
  isSameEdition,
  grabMatchesEdition,
  isAudiobookshelfAdmin,
  parseSeriesLabel,
  type AuthUser,
  BrowseCategory,
  BrowseFeed,
  CatalogBook,
  GoogleBooksMetadata,
  CatalogCollectionType,
  CatalogSortOption,
  Edition,
  EbookImport,
  PassagePosition,
  GrabJob,
  LibraryItem,
  OfflineDownloadRecord,
  PlaybackSession,
  PlayQueueItem,
  PlayQueueState,
  SavedBook,
  UserPreferences,
  UserPreferencesPatch,
} from '@audiostream/shared';
import { api, ApiError, SESSION_EXPIRED_EVENT, formatDuration, formatTimestamp } from './api';
import { AudioPlayer, type ActivePlaybackState, type AudioPlayerControls } from './components/AudioPlayer';
import { BookDetailModal } from './components/BookDetailModal';
import { CatalogCollectionView } from './components/CatalogCollectionView';
import { BottomNav, type NavTab } from './components/BottomNav';
import { BrowseView } from './components/BrowseView';
import { CatalogCard } from './components/CatalogCard';
import { ShelfStrip } from './components/ShelfStrip';
import { searchWarning } from './searchWarning';
import { LoginView } from './components/LoginView';
import { SavedView } from './components/SavedView';
import { SettingsView } from './components/SettingsView';
import {
  downloadLibraryItem,
  getPausedDownloadProgress,
  getOfflinePlaybackSession,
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
  type DeferredPlaybackClose,
  type StoredOfflineDownloadRecord,
} from './offline/offlineStore';
import { flushOfflineSync, offlineSyncRetryDelay } from './offline/syncManager';
import { useTheme, getStoredTheme } from './theme';
import { queuedResumeTime, useHomeFeed } from './useHomeFeed';

function browserAudioMimeTypes(): string[] {
  const audio = document.createElement('audio');
  // Audiobookshelf selects direct playback using its file MIME types.
  return [
    'audio/mpeg', 'audio/mp4', 'audio/aac', 'audio/flac', 'audio/ogg', 'audio/webm',
    'audio/x-ms-wma', 'audio/x-aiff', 'audio/x-matroska', 'audio/amr-wb', 'audio/x-caf',
  ].filter((mimeType) => Boolean(audio.canPlayType(mimeType)));
}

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

// Each volume covers a range on the full recording's timeline. At a
// shared boundary the opening word belongs to the following volume.
function coversTime(item: EbookImport, time: number | null | undefined) {
  const v = item.volume;
  return !v || (time != null && Number.isFinite(time) && v.start >= 0 && v.end > v.start &&
    time >= v.start && (time < v.end || (v.number === v.total && time === v.end)));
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
  const [user, setUser] = useState<AuthUser | null>(null);
  const [authChecked, setAuthChecked] = useState(false);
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
      const cachedListener = getLastKnownUser() ?? readAndroidIdentity();
      let listener: AuthUser | null;
      let expired = false;
      try {
        listener = navigator.onLine === false
          ? readAndroidIdentity() ?? cachedListener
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
    needsSignIn={needsSignIn} onSignIn={() => nativeListener ? nativeListener.signIn() : setShowSignIn(true)} />;
}

interface PlaybackOptions {
  skipAutoSeries?: boolean;
  seriesName?: string | null;
  expandPlayer?: boolean;
  autoPlay?: boolean;
  preferDownload?: boolean;
  resumeTime?: number;
  passageGuard?: () => boolean;
  acquisition?: { book: CatalogBook; job: GrabJob; intent: GrabIntent; canAutoplay: () => boolean };
}

interface GrabIntent {
  bookId: string;
}

function ListenerApp({
  user, onLogout, needsSignIn, onSignIn,
}: {
  user: AuthUser;
  onLogout: () => void;
  needsSignIn: boolean;
  onSignIn: () => void;
}) {
  const [activeTab, setActiveTab] = useState<NavTab>('home');
  const [preferences, setPreferences] = useState<UserPreferences>(
    makeDefaultPreferences
  );
  const [syncingPrefs, setSyncingPrefs] = useState(false);

  const { home, refreshHome, recordPlayback, latestResumeItem, removeFromHome } = useHomeFeed(user.id, needsSignIn);
  const [loadingHome, setLoadingHome] = useState(false);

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
  const [googleBooks, setGoogleBooks] = useState<Record<string, GoogleBooksMetadata>>({});
  const [searching, setSearching] = useState(false);
  const [searchIssue, setSearchIssue] = useState<string | null>(null);
  const [searchAttempt, setSearchAttempt] = useState(0);
  const [searchHasMore, setSearchHasMore] = useState(false);
  const [searchNextOffset, setSearchNextOffset] = useState(0);
  const [loadingMoreSearch, setLoadingMoreSearch] = useState(false);
  const searchRequestIdRef = useRef(0);
  const prevSearchQueryRef = useRef('');

  const [bookDetail, setBookDetail] = useState<{
    initialBookId: string;
    book: CatalogBook;
    queuedEdition?: Edition;
    launcher?: HTMLButtonElement;
  } | null>(null);
  const selectedBook = bookDetail?.book ?? null;
  const [ebooks, setEbooks] = useState<EbookImport[]>([]);
  // Older servers have no reader API. Packaged apps wait for a successful
  // capability response before offering ebook actions.
  const [webReaderEnabled, setWebReaderEnabled] = useState(!nativeListener);
  const readerControls = useRef<{ dismiss: () => boolean }>(null);
  const [readerFullscreen, setReaderFullscreen] = useState(false);
  const [attachment, setAttachment] = useState<EbookImport | null>(null);
  const [reading, setReading] = useState<{ item: EbookImport; word?: number; syncing: boolean } | null>(null);
  const readingRef = useRef(reading);
  readingRef.current = reading;
  const passageRequest = useRef(0);
  const ebookIntent = useRef<string | null>(null);
  const latestText = useRef<PassagePosition | undefined>(undefined);
  const lastTextUpload = useRef(0);
  function setSelectedBook(book: CatalogBook | null, launcher?: HTMLButtonElement) {
    ebookIntent.current = null;
    passageRequest.current++;
    cancelGrabAutoplay();
    setBookDetail(book ? { initialBookId: book.id, book, launcher } : null);
  }
  const [savedItems, setSavedItems] = useState<SavedBook[]>([]);
  const [bookSpeeds, setBookSpeeds] = useState(() => readOfflineSnapshot(user.id).bookSpeeds ?? {});
  const [ratings, setRatings] = useState<BookRating[]>(() => readOfflineSnapshot(user.id).ratings ?? []);
  const [seriesNotes, setSeriesNotes] = useState<SeriesCharacterNote[]>(() => readOfflineSnapshot(user.id).seriesNotes ?? []);
  const [upcoming, setUpcoming] = useState<CatalogBook[]>([]);
  const [queue, setQueue] = useState<PlayQueueItem[]>([]);
  const selectedQueueItem = bookDetail?.queuedEdition
    ? queue.find((item) => item.book.id === bookDetail.book.id)
    : undefined;
  const [queueOverridden, setQueueOverridden] = useState(false);
  const [queueUpdatedAt, setQueueUpdatedAt] = useState(0);
  const [downloads, setDownloads] = useState<OfflineDownloadRecord[]>([]);
  const downloadedIds = useMemo(
    () => new Set(downloads.map((d) => d.libraryItemId)),
    [downloads]
  );
  const downloadControllerRef = useRef<AbortController | null>(null);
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
  const readerAvailable = webReaderEnabled && (!nativeListener || (isOnline && !needsSignIn));
  const downloadedBooks = downloads.flatMap(d => d.ebooks?.map(e => e.item) ?? []);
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
  const [session, setSession] = useState<PlaybackSession | null>(null);
  const [sessionAutoPlay, setSessionAutoPlay] = useState(true);
  const [playingBook, setPlayingBook] = useState<CatalogBook | null>(null);
  const sessionRef = useRef(session);
  sessionRef.current = session;
  const [livePlayback, setLivePlayback] = useState<{
    session: PlaybackSession;
    event: Extract<ListeningEvent, { type: 'progress' | 'resync' }>;
  } | null>(null);
  const [lastPlayedItemId, setLastPlayedItemId] = useState<string | null>(null);
  const [playerExpanded, setPlayerExpanded] = useState(false);
  const playerControls = useRef<AudioPlayerControls>(null);
  const closingWebPlayback = useRef<Promise<void> | null>(null);
  const activeWebSession = useRef<PlaybackSession | null>(null);
  const playRequest = useRef<Promise<boolean | undefined> | null>(null);
  const [playbackState, setPlaybackState] = useState<ActivePlaybackState>({
    playing: false,
    globalTime: 0,
    speed: 1,
  });
  const [resuming, setResuming] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  const grabIntent = useRef<GrabIntent | null>(null);
  const acquisitionPlayback = useRef<{ sessionId: string; acquisition: NonNullable<PlaybackOptions['acquisition']> } | null>(null);
  const playingRef = useRef(false);
  const [foreground, setForeground] = useState(isListenerVisible);
  const [readyNotice, setReadyNotice] = useState<SavedBook | null>(null);
  const readyNoticeAttempts = useRef(new Set<string>());
  const claimingReadyNotice = useRef(false);

  const grabWatchers = useRef(new Map<string, () => void>());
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
  const preferencesRef = useRef(preferences);
  preferencesRef.current = preferences;
  const downloadsRef = useRef(downloads);
  downloadsRef.current = downloads;
  const autoDownloadAttemptedRef = useRef(new Set<string>());
  const bookNotesSync = { userId: user.id, isOnline: isOnline && !needsSignIn, pendingSyncCount, onPendingSyncCountChange: setPendingSyncCount };
  const handleCancelDownload = useCallback(() => downloadControllerRef.current?.abort(), []);
  useEffect(() => () => { handleCancelDownload(); }, [handleCancelDownload]);
  const queueOverriddenRef = useRef<boolean>(queueOverridden);
  queueOverriddenRef.current = queueOverridden;

  const resolvedTheme = useTheme(preferences.theme);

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

  const refreshStorageUsage = useCallback(
    async (nextDownloads: OfflineDownloadRecord[]) => {
      const est = await getOfflineStorageEstimate(nextDownloads);
      setStorageUsage(est);
    },
    []
  );

  const applyReconciledPosition = useCallback((itemId: string, currentTime: number, rejectedAt: number) => {
    playerControls.current?.applyPosition(itemId, currentTime, rejectedAt);
  }, []);

  const performReconnectSync = useCallback(async () => {
    if (needsSignIn) return;
    setSyncingPrefs(true);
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
      if (reconciled.bookSpeeds) setBookSpeeds(reconciled.bookSpeeds);
      setPreferences(reconciled.preferences);
      applyQueue(reconciled.queue, version);
      setSavedItems(withoutDismissedGrabs(reconciled.saved));
      setPendingSyncCount(readOfflineMutations(user.id).length);
      await refreshHome();
    } catch {
      setSyncFailed(true);
    } finally {
      setSyncingPrefs(false);
    }
  }, [user, preferences, queueUpdatedAt, savedItems, withoutDismissedGrabs, needsSignIn, applyReconciledPosition, refreshHome]);

  useEffect(() => {
    if (!isOnline || needsSignIn) return;
    let active = true;
    const controller = new AbortController();
    void api.upcoming(controller.signal).then(({ items }) => {
      if (active && Array.isArray(items)) setUpcoming(items);
    }).catch(() => {});
    void api.getRatings().then(result => {
      if (active && result.ratings) setRatings(result.ratings);
    }).catch(() => {});
    void api.listSeriesNotes().then(result => {
      if (active && result.notes) setSeriesNotes(result.notes);
    }).catch(() => {});
    void api.getBookSettings().then(result => {
      if (active && result.bookSpeeds && !readOfflineMutations(user.id).some(m => m.type === 'book_speed')) setBookSpeeds(result.bookSpeeds);
    }).catch(() => {});
    return () => { active = false; controller.abort(); };
  }, [user.id, isOnline, needsSignIn]);

  const reconnectSync = useRef(performReconnectSync);
  reconnectSync.current = performReconnectSync;
  const syncAttempt = useRef(0);
  // Returning to the home network need not trigger a browser online event.
  useEffect(() => {
    if (!pendingSyncCount) syncAttempt.current = 0;
    if (!pendingSyncCount || needsSignIn || !isOnline || syncingPrefs) return;
    const retry = () => {
      if (!document.hidden && navigator.onLine) void reconnectSync.current();
    };
    const timer = window.setTimeout(() => {
      syncAttempt.current += 1;
      retry();
    }, offlineSyncRetryDelay(syncAttempt.current));
    document.addEventListener('visibilitychange', retry);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', retry);
    };
  }, [pendingSyncCount, needsSignIn, isOnline, syncingPrefs]);
  useEffect(() => {
    let disconnected = !navigator.onLine;
    let check: AbortController | undefined;
    let retry: number | undefined;
    const online = () => {
      check?.abort();
      check = undefined;
      window.clearTimeout(retry);
      setIsOnline(true);
      disconnected = false;
      void reconnectSync.current();
    };
    const offline = () => {
      check?.abort();
      check = undefined;
      disconnected = true;
      setIsOnline(false);
      logDiagnostic({ category: 'network', level: 'warn', message: 'Connection lost' });
    };
    const recovered = () => {
      if (disconnected && navigator.onLine) online();
    };
    const verify = async () => {
      if (!navigator.onLine || (check && !check.signal.aborted)) return;
      const controller = new AbortController();
      check = controller;
      const timeout = window.setTimeout(() => controller.abort(), 5000);
      const ok = await checkHealth(controller.signal);
      window.clearTimeout(timeout);
      if (check !== controller) return;
      check = undefined;
      if (ok) recovered();
      else {
        offline();
        window.clearTimeout(retry);
        retry = window.setTimeout(verify, 30000);
      }
    };
    const abortCheck = () => { check?.abort(); check = undefined; };
    const reconnect = () => { abortCheck(); online(); };
    window.addEventListener('online', reconnect);
    window.addEventListener('offline', offline);
    window.addEventListener(NETWORK_FAILURE_EVENT, verify);
    window.addEventListener(NETWORK_RECOVERED_EVENT, recovered);
    return () => {
      abortCheck();
      window.clearTimeout(retry);
      window.removeEventListener('online', reconnect);
      window.removeEventListener('offline', offline);
      window.removeEventListener(NETWORK_FAILURE_EVENT, verify);
      window.removeEventListener(NETWORK_RECOVERED_EVENT, recovered);
    };
  }, []);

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
    }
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
      setLoadingHome(false);
      return;
    }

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
          setLastSyncedAt(reconciled.syncedAt);
          setSyncFailed(false);
          if (reconciled.bookSpeeds) setBookSpeeds(reconciled.bookSpeeds);
          setPreferences(reconciled.preferences);
          applyQueue(reconciled.queue, version);
          const items = withoutDismissedGrabs(reconciled.saved);
          setSavedItems(items);
          resumePendingSavedGrab(items);
          setPendingSyncCount(readOfflineMutations(user.id).length);
        })
        .catch(() => setSyncFailed(true));
    } else {
      void loadPreferencesFromServer();
      api
        .getSaved()
        .then((res) => {
          const items = withoutDismissedGrabs(res.items ?? []);
          setSavedItems(items);
          resumePendingSavedGrab(items);
        })
        .catch(() => {});
      api
        .getQueue()
        .then((res) => {
          applyQueue(res, version);
        })
        .catch(() => {});
    }
    void pendingSync.then(() => refreshHome())
      .finally(() => setLoadingHome(false));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user, loadPreferencesFromServer, refreshStorageUsage, withoutDismissedGrabs]);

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
      bookSpeeds, ratings, seriesNotes,
    });
  }, [
    user,
    preferences,
    savedItems,
    queue,
    queueOverridden,
    queueUpdatedAt,
    lastPlayedItemId,
    bookSpeeds, ratings, seriesNotes,
  ]);

  useEffect(() => {
    if (activeTab !== 'browse') return;
    let current = true;
    setLoadingBrowse(true);
    api
      .browse()
      .then(feed => { if (current) setBrowseFeed(feed); })
      .catch(() => {})
      .finally(() => { if (current) setLoadingBrowse(false); });
    return () => { current = false; };
  }, [activeTab]);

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
    setSearchIssue(null);
    let cancelled = false;
    const trimmed = query.trim();
    const isSortOnlyChange =
      trimmed.length > 0 && prevSearchQueryRef.current === trimmed;
    prevSearchQueryRef.current = trimmed;
    setGoogleBooks({});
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
        let preview: CatalogBook[] = [];
        let combinedSucceeded = false;
        const isCurrent = () => !cancelled && searchRequestIdRef.current === reqId;
        const libraryPreview = api.search(trimmed, 0, browseSort, 'library')
          .then((res) => {
            if (!isCurrent() || combinedSucceeded) return;
            preview = res.items;
            setSearchResults(preview);
          })
          .catch(() => {});

        api
          .search(trimmed, 0, browseSort)
          .then((res) => {
            if (!isCurrent()) return;
            combinedSucceeded = true;
            setGoogleBooks(res.googleBooks ?? {});
            setSearchIssue(searchWarning(res));
            setSearchResults(res.items);
            setBookDetail((detail) => {
              if (!detail || detail.queuedEdition || !preview.some((book) => book.id === detail.book.id)) {
                return detail;
              }
              // A grouping correction can change the card ID when the
              // catalog results arrive. Retain the preview's Play target.
              const libraryItemId = detail.book.defaultEdition.libraryItemId;
              const book = res.items.find((item) => item.id === detail.book.id) ??
                (libraryItemId ? res.items.find((item) =>
                  item.defaultEdition.libraryItemId === libraryItemId) : undefined);
              return book ? { ...detail, book } : detail;
            });
            setSearchHasMore(Boolean(res.hasMore));
            setSearchNextOffset(res.nextOffset ?? res.items.length);
            setSearching(false);
          })
          .catch(async () => {
            // A fast gateway failure can arrive before the library preview.
            await libraryPreview;
            if (!isCurrent()) return;
            setSearchIssue(preview.length ? 'Catalog unavailable. Showing library matches only.' : 'Search is unavailable. Try again.');
            setSearchResults(preview);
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
        if (res.googleBooks) setGoogleBooks((prev) => ({ ...prev, ...res.googleBooks }));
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

  function cancelGrabAutoplay() {
    grabIntent.current = null;
    const pending = acquisitionPlayback.current;
    if (pending?.acquisition.job.libraryItemId) {
      nativeListener?.control(pending.acquisition.job.libraryItemId, 'cancelAutoplay', 0);
    }
  }

  useEffect(() => {
    let disposed = false;
    function handleVisibility() {
      const visible = isListenerVisible();
      if (!visible) {
        leaveForeground();
        return;
      }
      setForeground(true);
      if (needsSignIn || !navigator.onLine) return;
      if (activeTabRef.current === 'home') void refreshHome();
      const previous = savedItemsRef.current;
      void api.getSaved().then(({ items }) => {
        if (disposed) return;
        const current = withoutDismissedGrabs(items);
        const original = new Set(previous);
        setSavedItems((latest) => {
          const changed = latest.filter((item) => !original.has(item));
          const changedIds = new Set(changed.map((item) => item.id));
          const latestIds = new Set(latest.map((item) => item.id));
          for (const item of previous) {
            if (!latestIds.has(item.id)) changedIds.add(item.id);
          }
          return [...changed, ...current.filter((item) => !changedIds.has(item.id))];
        });
        resumePendingSavedGrab(current);
      }).catch(() => {});
    }
    function leaveForeground() {
      cancelGrabAutoplay();
      setForeground(false);
    }
    document.addEventListener('visibilitychange', handleVisibility);
    window.addEventListener('pagehide', leaveForeground);
    window.addEventListener('pageshow', handleVisibility);
    window.addEventListener('blur', leaveForeground);
    window.addEventListener('focus', handleVisibility);
    const unsubscribeForeground = subscribeAndroidForeground((visible) => {
      if (visible) handleVisibility();
      else leaveForeground();
    });
    return () => {
      disposed = true;
      document.removeEventListener('visibilitychange', handleVisibility);
      window.removeEventListener('pagehide', leaveForeground);
      window.removeEventListener('pageshow', handleVisibility);
      window.removeEventListener('blur', leaveForeground);
      window.removeEventListener('focus', handleVisibility);
      unsubscribeForeground();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [needsSignIn, withoutDismissedGrabs, refreshHome]);

  useEffect(() => {
    if (!foreground || !isOnline || needsSignIn || readyNotice ||
        playerExpanded || claimingReadyNotice.current) return;
    const ready = savedItems.find(({ id, unstartedGrab: job }) =>
      job?.status === 'ready' && job.libraryItemId &&
      (!selectedBook || selectedBook.id === id) &&
      grabIntent.current?.bookId !== id &&
      job.id !== acquisitionPlayback.current?.acquisition.job.id &&
      !readyNoticeAttempts.current.has(job.id)
    );
    if (!ready?.unstartedGrab) return;
    const jobId = ready.unstartedGrab.id;
    readyNoticeAttempts.current.add(jobId);
    claimingReadyNotice.current = true;
    void api.claimReadyNotice(ready.id, jobId).then(({ claimed }) => {
      claimingReadyNotice.current = false;
      if (claimed) setReadyNotice(ready);
      else setSavedItems((items) => [...items]);
    }).catch(() => {
      claimingReadyNotice.current = false;
      readyNoticeAttempts.current.delete(jobId);
    });
  }, [foreground, isOnline, needsSignIn, readyNotice, selectedBook, playerExpanded, savedItems]);

  useEffect(() => {
    return () => {
      grabIntent.current = null;
      for (const cleanup of grabWatchers.current.values()) cleanup();
    };
  }, []);

  useEffect(() => {
    const dismissOverlay = () => playerExpandedRef.current
      ? playerControls.current?.dismissSheet()
      : readerControls.current?.dismiss();
    const goBack = () => {
      const cancel = document.querySelector<HTMLButtonElement>('dialog[data-confirmation][open] [data-cancel]');
      if (cancel) { cancel.click(); return true; }
      if (nativeListener && dismissOverlay()) return true;
      cancelGrabAutoplay();
      if (selectedBookRef.current) {
        setSelectedBook(null);
      } else if (readingRef.current) {
        closeReader();
      } else if (playerExpandedRef.current) {
        setPlayerExpanded(false);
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
    if (nativeListener) window.handleAndroidBack = goBack;
    window.addEventListener('popstate', handlePopState);
    return () => {
      window.removeEventListener('popstate', handlePopState);
      if (window.handleAndroidBack === goBack) delete window.handleAndroidBack;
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

    if (needsSignIn || !isOnline || navigator.onLine === false) {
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

    if (needsSignIn || !isOnline || navigator.onLine === false) {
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
      if (isOfflineOrNetworkError(err) || (err instanceof ApiError && (err.status === 401 || err.status >= 500))) {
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
      await changeQueue(nextQueue, false, () => api.replaceQueue(nextQueue, false));
    } catch {
      // Ignore transient series fetch failure
    }
  }

  useEffect(() => {
    if (!nativeListener || !user || session || reading) return;
    const restore = (current: AndroidPlayback) => {
      if (current.session && !readingRef.current) {
        setSessionAutoPlay(false);
        setSession({ ...current.session, passageTime: undefined, currentTime: current.position });
      }
    };
    const current = readAndroidPlayback();
    if (current) restore(current);
    return subscribeAndroidPlayback((state) => {
      // An event queued before Android stopped the service can arrive after the player closes.
      const current = window.AudioStreamAndroid ? readAndroidPlayback() : state;
      if (current) restore(current);
    });
  }, [user, session, reading]);

  async function closeUnstartedWebSession(playback: PlaybackSession) {
    if (playback.sessionId.startsWith('offline-')) return;
    const { sessionId, libraryItemId } = playback;
    try {
      await api.closeSession(sessionId, user.id);
    } catch {
      handleOfflineClose({ sessionId, libraryItemId, timestamp: Date.now() });
    }
  }

  function closeWebPlayback() {
    const active = activeWebSession.current;
    if (!active) return closingWebPlayback.current;

    activeWebSession.current = null;
    const controls = session?.sessionId === active.sessionId ? playerControls.current : null;
    const closing = controls?.close() ?? closeUnstartedWebSession(active);
    closingWebPlayback.current = closing;
    void closing.then(() => {
      if (closingWebPlayback.current === closing) closingWebPlayback.current = null;
    });
    return closing;
  }

  function playLibraryItem(
    itemId: string,
    book?: CatalogBook | null,
    options?: PlaybackOptions
  ): Promise<boolean | undefined> {
    if (!options?.acquisition) cancelGrabAutoplay();
    const canStart = () => (options?.acquisition?.canAutoplay() ?? true) && (options?.passageGuard?.() ?? true);
    // Wait for any superseded request to close the session it opened.
    const previous = playRequest.current;
    const request: Promise<boolean | undefined> = Promise.resolve(previous)
      .then(() => current() ? startPlayback(itemId, book, options, current) : undefined);
    playRequest.current = request;
    function current() {
      return playRequest.current === request && canStart();
    }
    return request.finally(() => {
      if (playRequest.current === request) playRequest.current = null;
    });
  }

  async function startPlayback(
    itemId: string,
    book: CatalogBook | null | undefined,
    options: PlaybackOptions | undefined,
    isCurrent = () => true
  ): Promise<boolean | undefined> {
    const launchSession = (nextSession: PlaybackSession) => {
      setReading(null);
      if (options?.resumeTime !== undefined && Number.isFinite(options.resumeTime)) {
        const currentTime = Math.max(0, Math.min(nextSession.duration, options.resumeTime));
        nextSession = { ...nextSession, currentTime, ...(nativeListener && { passageTime: currentTime }) };
      }
      if (acquisitionPlayback.current) settleAcquisitionPlayback(acquisitionPlayback.current.sessionId, false);
      setSessionAutoPlay(options?.autoPlay !== false);
      if (!nativeListener) activeWebSession.current = nextSession;
      setPlayingBook(book ?? downloadsRef.current.find(d => d.libraryItemId === itemId)?.book ?? null);
      setSession(nextSession);
      setLastPlayedItemId(nextSession.libraryItemId);
      setPlaybackState({
        playing: false,
        globalTime: nextSession.currentTime,
        speed: preferences.defaultSpeed,
      });
      if (options?.acquisition) {
        acquisitionPlayback.current = { sessionId: nextSession.sessionId, acquisition: options.acquisition };
      }
      setBookDetail(null);
      if (options?.expandPlayer !== false) {
        setPlayerExpanded(true);
      }
      if (!options?.acquisition) clearStartedGrabs(itemId);
    };

    const offlineSession = getOfflinePlaybackSession(user.id, itemId);
    if ((options?.preferDownload && offlineSession) || needsSignIn || navigator.onLine === false) {
      if (offlineSession) {
        if (!nativeListener) await closeWebPlayback();
        if (!isCurrent()) return;
        launchSession(offlineSession);
        return true;
      }
      setNotice('Offline: download this audiobook while online to play.');
      setTimeout(() => setNotice(null), 2500);
      return false;
    }

    let startSignal: AbortSignal | undefined;
    try {
      if (!nativeListener) {
        const closing = closeWebPlayback();
        if (closing) {
          setSession(null);
          setPlayerExpanded(false);
          await closing;
          if (!isCurrent()) return;
        }
      }
      const supportedMimeTypes = nativeListener ? undefined : browserAudioMimeTypes();
      // Home can resume before the reader or player has loaded the imports.
      const resolveStart = !nativeListener && webReaderEnabled && options?.resumeTime === undefined && !options?.acquisition;
      const imports = resolveStart && !pairedEbook(itemId)
        ? api.ebooks(AbortSignal.timeout(2500)).catch(() => null) : null;
      if (offlineSession) startSignal = AbortSignal.timeout(offlineFallbackDelayMs);
      const res = await api.startPlay(itemId, supportedMimeTypes, Boolean(options?.acquisition), startSignal);
      if (isCurrent() && resolveStart) {
        const refreshed = await imports;
        const items = Array.isArray(refreshed?.items) ? refreshed.items : ebooks;
        if (isCurrent() && refreshed?.enabled !== false && items !== ebooks) {
          setEbooks(previous => previous === ebooks ? items : previous);
        }
        const paired = refreshed?.enabled === false ? null : pairedEbook(itemId, res.session.currentTime, items);
        if (isCurrent() && paired?.asset?.format === 'epub' && (book || paired.volume)) {
          const match = await api.resolvePassage(paired.book.id, paired.asset.revision, 'audio').catch(() => null);
          if (match?.time != null && coversTime(paired, match.time)) {
            res.session.currentTime = Math.min(res.session.duration, match.time);
          }
        }
      }
      if (!isCurrent()) {
        await closeUnstartedWebSession(res.session);
        return;
      }
      launchSession(res.session);
      if (!options?.skipAutoSeries) {
        void maybeAutoEnqueueSeries(book, options?.seriesName, itemId);
      }
      return true;
    } catch (err) {
      if (!isCurrent()) return;
      if (offlineSession && (nativeListener || isOfflineOrNetworkError(err) ||
          (err instanceof ApiError ? err.status >= 500 : startSignal?.aborted))) {
        launchSession(offlineSession);
        return true;
      }
      console.error('Failed to start playback:', err);
      return false;
    }
  }

  function clearStartedGrabs(itemId: string) {
    setReadyNotice((current) => current?.unstartedGrab?.libraryItemId === itemId ? null : current);
    setSavedItems((items) => items.flatMap((item) => {
      if (item.unstartedGrab?.libraryItemId !== itemId) return [item];
      return item.isBookmarked ? [{ ...item, unstartedGrab: null }] : [];
    }));
  }

  const handlePlaybackStateChange = useCallback((state: ActivePlaybackState) => {
    playingRef.current = state.playing;
    if (state.playing && !acquisitionPlayback.current) grabIntent.current = null;
    setPlaybackState(state);
  }, []);

  function settleAcquisitionPlayback(sessionId: string, started: boolean) {
    const pending = acquisitionPlayback.current;
    if (pending?.sessionId !== sessionId) return;
    acquisitionPlayback.current = null;
    const { book, job, intent } = pending.acquisition;
    if (grabIntent.current === intent) grabIntent.current = null;
    if (started && job.libraryItemId) {
      readyNoticeAttempts.current.add(job.id);
      clearStartedGrabs(job.libraryItemId);
      void api.claimReadyNotice(book.id, job.id, true).catch(() => {});
    } else {
      setSavedItems((items) => [...items]);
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

  async function handleAddToQueue(book: CatalogBook, edition: Edition) {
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

  function handleSelectQueueItem(item: PlayQueueItem, launcher: HTMLButtonElement) {
    grabIntent.current = null;
    setBookDetail({ initialBookId: item.book.id, book: item.book, queuedEdition: item.edition, launcher });
  }

  function handlePlayQueueItem(
    item: PlayQueueItem,
    options?: { expandPlayer?: boolean; libraryItemId?: string; explicitEdition?: boolean }
  ) {
    const resolvedId = options?.libraryItemId ?? getEditionLibraryItemId(item.book, item.edition);
    function advance() {
      void handleRemoveFromQueue(item.book.id, true);
    }
    if (resolvedId) {
      void playLibraryItem(resolvedId, item.book, {
        skipAutoSeries: true,
        expandPlayer: options?.expandPlayer,
      }).then(opened => { if (opened) advance(); });
      return;
    }

    const existingGrab = savedItemsRef.current.find(
      (s) => s.id === item.book.id && s.unstartedGrab && grabMatchesEdition(s.unstartedGrab, item.edition)
    )?.unstartedGrab;
    if (existingGrab && existingGrab.status !== 'failed') {
      if (existingGrab.status === 'ready' && existingGrab.libraryItemId) {
        void playLibraryItem(existingGrab.libraryItemId, item.book, {
          skipAutoSeries: true,
          expandPlayer: options?.expandPlayer,
        }).then(opened => { if (opened) advance(); });
      } else {
        advance();
        const intent = beginGrabIntent(item.book, options?.expandPlayer !== false);
        if (intent) setActiveGrab(existingGrab);
        attachGrabEventSource(existingGrab, item.book, {
          intent,
          background: !intent,
          expandPlayer: options?.expandPlayer,
        });
      }
      return;
    }

    void handleGrabEdition(item.book.title, item.edition, item.book, {
      onAccepted: advance,
      playOnReady: options?.expandPlayer !== false,
      background: options?.expandPlayer === false,
      explicitEdition: options?.explicitEdition,
      expandPlayer: options?.expandPlayer,
    });
  }

  function maybeAutoDownloadNextOnWifi() {
    if (needsSignIn || downloadControllerRef.current) return;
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

    if (needsSignIn || !isOnline || navigator.onLine === false) {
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
      if (isOfflineOrNetworkError(err) || (err instanceof ApiError && (err.status === 401 || err.status >= 500))) {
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
      if (needsSignIn || !isOnline || navigator.onLine === false) {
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
        if (isOfflineOrNetworkError(err) || (err instanceof ApiError && (err.status === 401 || err.status >= 500))) {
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

    if (needsSignIn || !isOnline || navigator.onLine === false) {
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
      if (isOfflineOrNetworkError(err) || (err instanceof ApiError && (err.status === 401 || err.status >= 500))) {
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
      if (isOfflineOrNetworkError(err) || (err instanceof ApiError && (err.status === 401 || err.status >= 500))) {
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

  async function handleDownloadItem(itemId: string, book?: CatalogBook | null) {
    if (downloadControllerRef.current || downloadingItemId) return;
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
    setDownloadProgress(getPausedDownloadProgress(user.id, itemId));
    try {
      const record = await downloadLibraryItem(
        user.id,
        targetBook,
        itemId,
        (pct) => setDownloadProgress(pct), controller.signal
      );
      setDownloads((prev) => {
        const next = [
          record,
          ...prev.filter((d) => d.libraryItemId !== itemId),
        ];
        void refreshStorageUsage(next);
        return next;
      });
      setNotice(record.ebooks?.length ? `Downloaded audio and ebook for "${record.book.title}".`
        : 'Audiobook saved. Use Add ebook in Offline Downloads when the ebook is ready.');
      setTimeout(() => setNotice(null), 2500);
    } catch {
      if (controller.signal.aborted) {
        setNotice('Download cancelled. Resume it from the book details.');
        window.setTimeout(() => setNotice(null), 2500);
        return;
      }
      const progress = getPausedDownloadProgress(user.id, itemId);
      setNotice(progress > 0
        ? `Download paused at ${progress}%. Resume when connected.`
        : 'Failed to download audiobook for offline playback.');
      setTimeout(() => setNotice(null), 2500);
    } finally {
      downloadControllerRef.current = null;
      setDownloadingItemId(null);
      setDownloadProgress(0);
    }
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
      setDownloads(next);
      void refreshStorageUsage(next);
      setNotice('Removed offline download.');
    } catch {
      setNotice('Could not remove the offline download.');
    }
    setTimeout(() => setNotice(null), 2000);
  }

  const handlePlaybackFinished = useCallback((itemId: string) => {
    removeFromHome(itemId);
    if (preferencesRef.current.autoRemoveFinishedDownload === true &&
        downloadsRef.current.some(item => item.libraryItemId === itemId)) {
      void removeDownloadedItem(user.id, itemId).then(updated => {
        setDownloads(updated);
        void refreshStorageUsage(updated);
      }).catch(() => setNotice('Could not remove the finished download.'));
    }
  }, [user.id, removeFromHome, refreshStorageUsage]);

  function handleOfflineProgress(info: {
    isFinished?: boolean;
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
      isFinished: info.isFinished,
      timestamp: info.timestamp,
    });
    setPendingSyncCount(next.length);
  }

  function handleOfflineClose(info: DeferredPlaybackClose) {
    const next = enqueueOfflineMutation(user.id, {
      id: `close-${info.sessionId}`,
      type: 'playback_close',
      ...info,
    });
    setPendingSyncCount(next.length);
  }

  const liveUserId = user.id;
  useEffect(() => {
    if (nativeListener || needsSignIn || !liveUserId || !isOnline || typeof EventSource !== 'function') return;
    let stopped = false;
    let source: EventSource;
    let homeTimer: number | undefined;
    let retryTimer: number | undefined;
    let retryDelay = 1000;

    function connect() {
      source = new EventSource(`/api/events?userId=${encodeURIComponent(liveUserId!)}`);
      source.onopen = () => { retryDelay = 1000; };
      source.onmessage = (message) => {
        if (stopped) return;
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
          handlePlaybackFinished(event.libraryItemId);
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
              window.dispatchEvent(new Event(SESSION_EXPIRED_EVENT));
              return;
            }
          } catch (error) {
            if (stopped) return;
            if (error instanceof ApiError && error.status === 401) {
              window.dispatchEvent(new Event(SESSION_EXPIRED_EVENT));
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
  }, [liveUserId, isOnline, refreshHome, needsSignIn, handlePlaybackFinished]);

  function upsertSavedGrab(book: CatalogBook, job: GrabJob) {
    if (dismissedGrabsRef.current.get(book.id) === job.id) return;
    const now = Date.now();
    const savedBookForGrab = (candidate: CatalogBook) => {
      if (grabMatchesEdition(job, book.defaultEdition) && !grabMatchesEdition(job, candidate.defaultEdition)) return applyReadyGrabToBook(book, job);
      const selected = job.source && (candidate.editions.find((edition) => grabMatchesEdition(job, edition)) ??
        book.editions.find((edition) => grabMatchesEdition(job, edition)));
      return applyReadyGrabToBook(selected ? { ...candidate, defaultEdition: selected } : candidate, job);
    };
    setSavedItems((prev) => {
      const existing = prev.find(
        (item) => item.id === book.id || item.unstartedGrab?.id === job.id
      );
      if (existing) {
        return prev.map((item) =>
          item.id === existing.id
            ? {
                ...item,
                book: { ...savedBookForGrab(item.book), id: item.id },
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
          book: savedBookForGrab(book),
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
    for (const { book, unstartedGrab: job } of items) {
      if (job && job.status !== 'ready' && job.status !== 'failed') {
        attachGrabEventSource(job, book, { background: true });
      }
    }
  }

  function beginGrabIntent(book: CatalogBook, requested: boolean): GrabIntent | undefined {
    if (!requested || !isListenerVisible() || selectedBookRef.current?.id !== book.id ||
        playingRef.current || playRequest.current) return;
    const intent = { bookId: book.id };
    grabIntent.current = intent;
    return intent;
  }

  function attachGrabEventSource(
    job: GrabJob,
    targetBook: CatalogBook,
    options?: {
      intent?: GrabIntent;
      background?: boolean;
      expandPlayer?: boolean;
    }
  ) {
    const background = options?.background ?? false;

    const useEventSource = !nativeListener && typeof EventSource !== 'undefined';
    const previous = grabWatchers.current.get(job.id);
    if (background && previous) return;
    previous?.();
    const es = useEventSource ? new EventSource(`/api/jobs/${encodeURIComponent(job.id)}/events`, {
      withCredentials: true,
    }) : null;

    let settled = false;
    let pollTimer: ReturnType<typeof setInterval> | null = null;
    let pollingInFlight = false;

    let watchdog: number | undefined;
    const resetWatchdog = () => {
      window.clearTimeout(watchdog);
      watchdog = window.setTimeout(() => {
        if (settled) return;
        es?.close();
        ensureFallbackPolling();
      }, 60_000);
    };
    const cleanup = () => {
      if (settled) return;
      window.clearTimeout(watchdog);
      es?.removeEventListener?.('heartbeat', resetWatchdog);
      settled = true;
      if (pollTimer !== null) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
      document.removeEventListener('visibilitychange', handleVisibility);
      window.removeEventListener('online', handleOnlinePoll);
      unsubscribeForeground();
      es?.close();
      if (grabWatchers.current.get(job.id) === cleanup) grabWatchers.current.delete(job.id);
    };

    const applyGrabUpdate = (updated: GrabJob) => {
      const routed = background && job.status === 'queued' && updated.seriesGrabId === job.id;
      if (settled || (!routed && updated.id !== job.id)) return;
      if (!background) {
        setActiveGrab((active) => active?.id === updated.id ? updated : active);
      }
      upsertSavedGrab(targetBook, updated);
      if (updated.status === 'ready' && updated.libraryItemId) {
        const resolvedId = updated.libraryItemId;
        cleanup();
        if (!background) {
          setActiveGrab((active) => active?.id === updated.id ? null : active);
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
                  edition: grabMatchesEdition(updated, q.edition)
                    ? { ...q.edition, libraryItemId: resolvedId }
                    : q.edition,
                }
              : q
          )
        );
        const intent = options?.intent;
        const canAutoplay = () => Boolean(
          intent && grabIntent.current === intent && intent.bookId === targetBook.id &&
          isListenerVisible()
        );
        if (intent && canAutoplay() && !playingRef.current) {
          void playLibraryItem(resolvedId, targetBook, {
            expandPlayer: options?.expandPlayer,
            acquisition: {
              book: targetBook, job: updated, intent,
              canAutoplay: () => canAutoplay() && (!playingRef.current || acquisitionPlayback.current?.acquisition.intent === intent),
            },
          }).then((started) => {
            if (!started && grabIntent.current === intent) {
              grabIntent.current = null;
              setSavedItems((items) => [...items]);
            }
          });
        }
        void refreshHome();
      } else if (updated.status === 'failed') {
        cleanup();
      }
    };

    const pollOnce = async () => {
      if (settled || pollingInFlight) return;
      if (needsSignIn || !isOnline || navigator.onLine === false) {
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
      if (isListenerVisible()) {
        void pollOnce();
      }
    }

    function handleOnlinePoll() {
      void pollOnce();
    }

    document.addEventListener('visibilitychange', handleVisibility);
    window.addEventListener('online', handleOnlinePoll);
    const unsubscribeForeground = subscribeAndroidForeground(handleVisibility);

    grabWatchers.current.set(job.id, cleanup);

    if (es) {
      resetWatchdog();
      es.addEventListener?.('heartbeat', resetWatchdog);
      es.onmessage = (ev) => {
        resetWatchdog();
        applyGrabUpdate(JSON.parse(ev.data) as GrabJob);
      };
      es.onerror = () => {
        es.close();
        ensureFallbackPolling();
      };
    }

    if (job.status === 'ready' || job.status === 'failed') applyGrabUpdate(job);
    else if (!es) ensureFallbackPolling();
  }

  async function handleGrabEdition(
    title: string,
    edition: Edition,
    book?: CatalogBook,
    options?: {
      onAccepted?: () => void;
      playOnReady?: boolean;
      background?: boolean;
      explicitEdition?: boolean;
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

    const source = edition.asins.length ? undefined :
      edition.sources?.find((entry) => entry.provider === 'librivox') ?? edition.sources?.find(isWorkRecording);
    if (!background) grabIntent.current = null;
    const intent = beginGrabIntent(targetBook, !background && options?.playOnReady !== false);
    try {
      const allowFallback = !options?.explicitEdition && options?.playOnReady !== false && isSameEdition(edition, targetBook.defaultEdition);
      const { job, resolvedBook } = await api.startGrab(title, edition.asins, targetBook, source, true, allowFallback);
      const importingBook = resolvedBook ?? targetBook;
      if (resolvedBook) setBookDetail(current => current?.book.id === targetBook.id ? { ...current, book: resolvedBook } : current);
      if (job.status !== 'failed') options?.onAccepted?.();
      dismissedGrabsRef.current.delete(targetBook.id);
      const waiting = Boolean(intent && grabIntent.current === intent);
      const showProgress = !background && (waiting || (!intent && selectedBookRef.current?.id === targetBook.id));
      if (showProgress) setActiveGrab(job);
      upsertSavedGrab(importingBook, job);
      attachGrabEventSource(job, importingBook, {
        ...options, intent, background: !showProgress,
      });
    } catch (err) {
      if (intent && grabIntent.current === intent) grabIntent.current = null;
      if (!background && selectedBookRef.current?.id === targetBook.id && (!intent || grabIntent.current === null)) {
        setActiveGrab({
          id: 'error',
          title,
          asins: edition.asins,
          source,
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
          !grabWatchers.current.has(job.id)
        ) {
          attachGrabEventSource(job, book, {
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

  async function handleOpenNowPlaying() {
    grabIntent.current = null;
    if (session) {
      setPlayerExpanded(true);
      return;
    }

    const fallbackId = lastPlayedItemId;
    const targetId = resumeItem?.id ?? fallbackId;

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
    if (opened === false && fallbackId && fallbackId !== targetId) {
      const openedFallback = await playLibraryItem(fallbackId, null, {
        skipAutoSeries: true,
        expandPlayer: true,
        autoPlay: false,
      });
      if (openedFallback !== false) return;
    }
    if (opened === false) {
      setNotice('Start an audiobook to open Now Playing.');
      setTimeout(() => setNotice(null), 2500);
    }
  }

  async function resumeFromHome() {
    grabIntent.current = null;
    setResuming(true);
    try {
      if (closingWebPlayback.current) await closingWebPlayback.current;
      const item = playbackState.playing && session?.libraryItemId === resumeItem?.id
        ? resumeItem : await latestResumeItem();
      if (!item || activeTabRef.current !== 'home') return;
      if (session?.libraryItemId === item.id && playerControls.current &&
          (!nativeListener || readAndroidPlayback()?.itemId === item.id)) {
        const progress = item.progress;
        if (!playingRef.current && progress && progress.currentTime !== playbackState.globalTime) {
          // Commit a possible track change before play() targets the audio element.
          flushSync(() => playerControls.current?.applyPosition(item.id, progress.currentTime, progress.lastUpdate));
        }
        playerControls.current.resume();
        setPlayerExpanded(true);
        return;
      }

      // Only override a fresh /play response for a checkpoint still waiting to upload.
      const started = await playLibraryItem(item.id, libraryItemToCatalogBook(item), {
        resumeTime: nativeListener ? undefined : queuedResumeTime(user.id, item),
      });
      if (started === false && navigator.onLine !== false) {
        setNotice('Could not resume playback. Try again.');
        setTimeout(() => setNotice(null), 2500);
      }
    } finally {
      setResuming(false);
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
    setPlayerExpanded(false);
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
    void openCatalogCollection('genre', genre);
  }

  function handleSelectPublisher(publisher: string) {
    void openCatalogCollection('publisher', publisher);
  }

  const attachmentId = selectedBook?.libraryItemId ?? selectedBook?.defaultEdition.libraryItemId ?? session?.libraryItemId;
  useEffect(() => {
    if (!attachmentId || !isOnline || needsSignIn || (nativeListener && !webReaderEnabled)) return;
    const controller = new AbortController();
    void api.attachedEbook(attachmentId, controller.signal)
      .then(({ item }) => { if (!controller.signal.aborted) setAttachment(item); }).catch(() => {});
    return () => controller.abort();
  }, [attachmentId, isOnline, needsSignIn, webReaderEnabled]);

  const watchEbooks = isOnline && !needsSignIn && (!nativeListener || foreground) &&
    (selectedBook !== null || playerExpanded || activeTab === 'saved' || reading !== null);
  useEffect(() => {
    if (!watchEbooks) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      try {
        const { items, enabled } = await api.ebooks(controller.signal);
        if (!controller.signal.aborted && Array.isArray(items)) {
          setWebReaderEnabled(enabled !== false);
          setEbooks(items);
        }
      } catch {
        // Keep the last known imports while the server reconnects.
      } finally {
        if (!controller.signal.aborted) timer = setTimeout(() => void refresh(), 1800);
      }
    }
    void refresh();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [watchEbooks]);

  function pairedEbook(itemId?: string | null, time?: number, items = ebooks) {
    if (!itemId) return null;
    const local = downloadedBooks.filter(item => item.book.libraryItemId === itemId);
    if (!readerAvailable || local.length) items = local;
    if (!readerAvailable && !local.length) return null;
    const ready = items.filter(item => item.status === 'ready' && item.asset && item.book.libraryItemId === itemId);
    if (attachment?.status === 'ready' && attachment.asset && attachment.book.libraryItemId === itemId &&
        !ready.some(item => item.book.id === attachment.book.id)) ready.unshift(attachment);
    const volumes = ready.filter(item => item.volume);
    if (!volumes.length) return ready[0] ?? null;
    if (time === undefined) return volumes.sort((a, b) => a.volume!.number - b.volume!.number)[0];
    const matching = volumes.filter(item => coversTime(item, time));
    return matching.length === 1 ? matching[0] : null;
  }

  function savePassage(item: EbookImport, position: PassagePosition, upload = true) {
    if (!item.asset) return;
    if (position.kind === 'audio') {
      if (coversTime(item, position.value)) {
        void api.passageCheckpoint(item.book.id, item.asset.revision, position, false, user.id).catch(() => {});
      }
      return;
    }
    const change = queueReading(user.id, item, position);
    setPendingSyncCount(readOfflineMutations(user.id).length);
    if (upload && navigator.onLine) {
      void uploadReading(user.id, change).then(() => setPendingSyncCount(readOfflineMutations(user.id).length));
    }
  }

  const recordReading = useCallback((word: number) => {
    const open = readingRef.current?.item;
    if (!open) return;
    const now = Date.now();
    latestText.current = { kind: 'text', value: word, changedAt: Math.max(now, (latestText.current?.changedAt ?? 0) + 1) };
    const upload = now - lastTextUpload.current >= 3000;
    if (upload) lastTextUpload.current = now;
    savePassage(open, latestText.current, upload);
  }, [user.id]);

  function copyFor(item: EbookImport) {
    return downloads.find(d => d.libraryItemId === item.book.libraryItemId)?.ebooks?.find(e =>
      e.item.book.id === item.book.id && e.item.asset?.revision === item.asset?.revision);
  }

  async function resolveReading(item: EbookImport, target: 'audio' | 'text', live?: PassagePosition) {
    if (!item.asset) return null;
    const copy = copyFor(item);
    const session = copy && getOfflinePlaybackSession(user.id, item.book.libraryItemId!);
    const local = localReading(user.id, item);
    const source = local && local.changedAt > (live?.changedAt ?? 0) ? local : live;
    const fallback = copy && session ? offlineProjection(user.id, copy, session, source) : null;
    if (navigator.onLine && !needsSignIn) {
      const remote = await api.resolvePassage(item.book.id, item.asset.revision, target, source,
        copy ? 2500 : 16000).catch(() => null);
      if (remote && ('position' in remote || 'word' in remote || 'time' in remote)) {
        if (remote.position) void rememberPassage(user.id, item, remote.position);
        return remote;
      }
    }
    return fallback ?? (source?.kind === 'text' ? { position: source, word: source.value, time: null } : null);
  }

  useEffect(() => {
    function checkpoint() {
      const open = readingRef.current?.item;
      if (open && latestText.current) savePassage(open, latestText.current, true);
    }
    window.addEventListener('pagehide', checkpoint);
    return () => window.removeEventListener('pagehide', checkpoint);
  }, []);

  function closeReader() {
    const open = readingRef.current?.item;
    if (open && latestText.current) savePassage(open, latestText.current, true);
    passageRequest.current++;
    latestText.current = undefined;
    setReading(null);
  }

  async function openEbook(item: EbookImport, fromPlayer = false) {
    if ((!readerAvailable && !copyFor(item)) || item.status !== 'ready') return;
    const observed = session?.libraryItemId === item.book.libraryItemId ? playerControls.current?.passagePosition() : undefined;
    if (fromPlayer) {
      const live = pairedEbook(session?.libraryItemId, observed?.time ?? playbackState.globalTime);
      if (!live) return;
      item = live;
    }
    const position: PassagePosition | undefined = observed?.timestamp && coversTime(item, observed.time)
      ? { kind: 'audio', value: observed.time, changedAt: observed.timestamp } : undefined;
    const previous = readingRef.current?.item;
    if (previous && latestText.current) savePassage(previous, latestText.current, true);
    lastTextUpload.current = 0;
    setSelectedBook(null);
    const request = ++passageRequest.current;
    if (nativeListener && session) {
      playingRef.current = false;
      nativeListener.control(session.libraryItemId, 'stop', 0);
    }
    const closing = closeWebPlayback();
    setPlayerExpanded(false);
    setSession(null);
    latestText.current = undefined;
    const asset = item.asset;
    const paired = Boolean(asset);
    setReading({ item, syncing: Boolean(paired) });
    if (!paired) return;
    const projection = await resolveReading(item, 'text', position);
    if (passageRequest.current === request) {
      const sameText = projection?.position?.kind === 'text';
      const word = sameText || coversTime(item, projection?.time) ? projection?.word ?? undefined : undefined;
      setReading({ item, word, syncing: false });
    }
    await closing;
  }

  async function listenFromReader() {
    const item = readingRef.current?.item;
    const itemId = item?.book.libraryItemId;
    if (!item || !itemId || readingRef.current?.syncing) return;
    const request = ++passageRequest.current;
    const current = () => request === passageRequest.current;
    setReading((open) => open ? { ...open, syncing: true } : open);
    const asset = item.asset;
    if (latestText.current) savePassage(item, latestText.current);
    const projection = await resolveReading(item, 'audio', latestText.current);
    if (!current()) return;
    // Never invent a start time for a stale volume or gap.
    const resumeTime = projection?.time ?? undefined;
    const unmapped = asset?.format === 'epub' && (projection == null ||
      (resumeTime == null && (projection.position != null || latestText.current != null)));
    if (unmapped || !coversTime(item, resumeTime)) {
      setReading(open => open ? { ...open, syncing: false } : open);
      setNotice('No matching audio position for this passage.');
      setTimeout(() => setNotice(null), 4000);
      return;
    }
    const opened = await playLibraryItem(itemId, item.book, {
      resumeTime, passageGuard: current, skipAutoSeries: true, preferDownload: Boolean(copyFor(item)),
    });
    if (!opened && current()) setReading((open) => open ? { ...open, syncing: false } : open);
  }

  function startCompanion(book: CatalogBook, edition: Edition) {
    if (!readerAvailable || (!edition.primaryAsin && !getEditionLibraryItemId(book, edition))) return;
    void api.startEbook(book, edition.primaryAsin).then(({ item }) => {
      if (item) setEbooks((previous) => [item, ...previous.filter((other) => other.book.id !== item.book.id)]);
    }).catch(() => {
      if (ebookIntent.current !== book.id) return;
      setNotice('Could not start the ebook search. Try again from the book details.');
      setTimeout(() => setNotice(null), 4000);
    });
  }

  useEffect(() => {
    if (!selectedBook || ebookIntent.current !== selectedBook.id) return;
    const item = ebooks.find((candidate) => candidate.book.id === selectedBook.id && candidate.status === 'ready') ??
      ebooks.find((candidate) => candidate.volume?.parentId === selectedBook.id && candidate.status === 'ready');
    if (item) void openEbook(item);
  }, [ebooks, selectedBook?.id]);

  useEffect(() => {
    if (!webReaderEnabled && readingRef.current && !copyFor(readingRef.current.item)) closeReader();
  }, [webReaderEnabled]);

  const previousTab = useRef(activeTab);
  useEffect(() => {
    if (activeTab === 'home' && previousTab.current !== 'home') void refreshHome();
    previousTab.current = activeTab;
  }, [activeTab, refreshHome]);

  function handleSelectTab(tab: NavTab) {
    if (tab === 'home' && activeTab === 'home') void refreshHome();
    if (playerExpanded) {
      setPlayerExpanded(false);
      requestAnimationFrame(() => document.querySelector<HTMLElement>('nav[aria-label="Primary"] [aria-current="page"]')?.focus());
    }
    closeReader();
    ebookIntent.current = null;
    cancelGrabAutoplay();
    setCatalogView(null);
    if (tab === 'browse') {
      setQuery('');
      setActiveCategory(null);
    }
    setActiveTab(tab);
  }

  const [resumeItem, ...otherListening] = home?.continueListening ?? [];

  const resolvedDownloadItemId = selectedBook?.libraryItemId ?? selectedBook?.defaultEdition.libraryItemId;
  const selectedEbook = pairedEbook(resolvedDownloadItemId) ?? ebooks.find((item) => item.book.id === selectedBook?.id);
  const playingEbook = pairedEbook(session?.libraryItemId, playbackState.globalTime);

  const readyNoticeItemId = readyNotice?.unstartedGrab?.libraryItemId;
  const readyNoticeControls = readyNotice && readyNoticeItemId && foreground && !playerExpanded && (
    <div className="flex items-center gap-2">
      <button type="button" className="min-h-11 px-2"
        onClick={() => void playLibraryItem(readyNoticeItemId, readyNotice.book)}>
        {readyNotice.book.title} is ready. Play
      </button>
      <button type="button" className="min-h-11 px-2" onClick={() => setReadyNotice(null)}>
        Dismiss
      </button>
    </div>
  );

  return (
    <div
      className="min-h-dvh bg-[var(--bg-app)] text-[var(--text-primary)] transition-colors duration-200"
      style={{ paddingBottom: `calc(${reading && !session ? 12 : session ? 156 : 88}px + env(safe-area-inset-bottom))` }}
    >
      {removing && <ConfirmDialog title="Remove download?" action="Remove file"
        description={`Remove “${removing.book.title}” (${downloadSize(removing.totalBytes)}) from this device? You’ll need a connection to download it again.`}
        onCancel={() => setRemovingDownload(undefined)}
        onConfirm={() => void confirmRemoveDownload(removing.libraryItemId)} />}
      <main inert={playerExpanded} style={reading ? { '--reader-bottom': session ? '156px' : '12px' } as React.CSSProperties : undefined} className="max-w-5xl mx-auto px-4 pt-[calc(env(safe-area-inset-top)+1rem)] space-y-6">
        {needsSignIn && (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--border-subtle)] p-3 text-sm">
            <span>You can keep listening to downloads.</span>
            <button type="button" onClick={onSignIn} className="font-semibold text-[var(--accent)]">
              Sign in to reconnect
            </button>
          </div>
        )}
        {reading ? (
          <EbookReader ref={readerControls} key={JSON.stringify([user.id, reading.item.book.id, reading.item.asset?.revision])} item={reading.item} listenerId={user.id}
            downloadId={copyFor(reading.item)?.item.book.libraryItemId ?? undefined}
            volumes={copyFor(reading.item) ? downloadedBooks : ebooks} onSelectVolume={(item) => void openEbook(item)}
            initialWord={reading.word} syncing={reading.syncing} onPosition={recordReading} onFullscreenChange={setReaderFullscreen}
            onHome={() => handleSelectTab('home')} onListen={reading.item.book.libraryItemId ? listenFromReader : undefined} />
        ) : catalogView ? (
          <CatalogCollectionView
            downloadedIds={downloadedIds}
            onSelectBook={setSelectedBook}
            seriesNotes={seriesNotes}
            onSeriesNotesChanged={handleSeriesNotesChanged}
            grabsByBookId={grabsByBookId}
            onGrabSeries={handleGrabSeries}
            onPlayLibraryItem={(id) => void playLibraryItem(id)}
            type={catalogView.type}
            name={catalogView.name}
            items={catalogItems}
            loading={catalogLoading}
            error={catalogError}
            onBack={() => setCatalogView(null)}
            renderCard={(book) => (
              <CatalogCard
                personalRating={getPersonalRating(book)}
                book={book}
                onClick={(event) => setSelectedBook(book, event.currentTarget)}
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
              <div className="flex items-center gap-2">
                {!nativeListener && !needsSignIn && isAudiobookshelfAdmin(user.type) && (
                  <a href="/setup" aria-label="Dashboard"
                    className="inline-flex min-h-10 items-center gap-1.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 text-sm font-semibold text-[var(--text-secondary)] hover:text-[var(--text-primary)]">
                    <LayoutDashboard className="h-4 w-4" aria-hidden="true" />
                    <span>Dashboard</span>
                  </a>
                )}
                <button
                  type="button"
                  onClick={() => handleSelectTab('browse')}
                  aria-label="Search catalog"
                  className="p-2.5 rounded-xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer"
                >
                  <Search className="w-4 h-4" />
                </button>
              </div>
            </header>

            {loadingHome && !home ? (
              <div className="flex justify-center py-16">
                <Loader2 className="w-7 h-7 animate-spin text-[var(--accent)]" />
              </div>
            ) : (
              <div className="space-y-8">
                {resumeItem && (
                  <section aria-labelledby="continue-listening">
                    <h2 id="continue-listening" className="text-lg font-bold mb-3">
                      Continue Listening
                    </h2>
                    <LibraryCard
                      item={resumeItem}
                      playback={session?.libraryItemId === resumeItem.id ? playbackState : undefined}
                      onClick={(event) => setSelectedBook(libraryItemToCatalogBook(resumeItem), event.currentTarget)}
                      onSelectAuthor={handleSelectAuthor}
                      onSelectSeries={handleSelectSeries}
                      onResume={() => void resumeFromHome()}
                      resuming={resuming}
                    />
                  </section>
                )}

                {[
                  { title: 'In Progress', items: otherListening },
                  { title: 'Listening History', items: home?.listeningHistory ?? [] },
                ].map(({ title, items }) => items.length > 0 && (
                  <section key={title} aria-label={title}>
                    <ShelfStrip title={title} heading={
                      <h2 className="text-lg font-bold text-[var(--text-primary)]">
                        {title}
                      </h2>
                    }>
                      {items.map((item) => (
                        <LibraryCard
                          key={item.id}
                          item={item}
                          onClick={(event) =>
                            setSelectedBook(libraryItemToCatalogBook(item), event.currentTarget)
                          }
                          onSelectAuthor={handleSelectAuthor}
                          onSelectSeries={handleSelectSeries}
                        />
                      ))}
                    </ShelfStrip>
                  </section>
                ))}

                {upcoming.length > 0 && <CatalogShelf
                  title="Upcoming in Your Series"
                  items={upcoming}
                  getBook={book => book}
                  emptyMessage=""
                  onSelectBook={setSelectedBook}
                  onSelectAuthor={handleSelectAuthor}
                  onSelectSeries={handleSelectSeries}
                />}
                <CatalogShelf
                  title="Bookmarked"
                  items={savedItems.filter(item => item.isBookmarked &&
                    (!item.recordingRequest || item.recordingRequest.hidden || item.unstartedGrab)).map(item => item.book)}
                  getBook={book => book}
                  emptyMessage="No bookmarked books yet"
                  onSelectBook={setSelectedBook}
                  onSelectAuthor={handleSelectAuthor}
                  onSelectSeries={handleSelectSeries}
                />
                <CatalogShelf
                  title="Offline Downloads"
                  items={downloads.map(download => download.book)}
                  getBook={book => book}
                  emptyMessage="No offline downloads"
                  onSelectBook={setSelectedBook}
                  onSelectAuthor={handleSelectAuthor}
                  onSelectSeries={handleSelectSeries}
                />
                <CatalogShelf
                  title={`Play Queue (${queue.length})`}
                  items={queue}
                  getBook={item => ({ ...item.book, defaultEdition: item.edition })}
                  emptyMessage="Play queue is empty"
                  onSelectBook={handleSelectQueueItem}
                  onSelectAuthor={handleSelectAuthor}
                  onSelectSeries={handleSelectSeries}
                />
              </div>
            )}
          </>
        )}

        {activeTab === 'browse' && (
          <BrowseView
            getPersonalRating={getPersonalRating}
            query={query}
            onQueryChange={setQuery}
            onRecordingRequested={(item) =>
              setSavedItems((previous) => [item, ...previous.filter(({ id }) => id !== item.id)])
            }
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
            categoryResults={categoryResults}
            loadingCategory={loadingCategory}
            categoryHasMore={categoryHasMore}
            categoryNextOffset={categoryNextOffset}
            loadingMoreCategory={loadingMoreCategory}
            onLoadMoreCategory={handleLoadMoreCategory}
            onSelectCategory={setActiveCategory}
            onSelectBook={setSelectedBook}
            onSelectAuthor={handleSelectAuthor}
            onSelectSeries={handleSelectSeries}
          />
        )}

        {activeTab === 'saved' && (
          <>
            <SavedView
              getPersonalRating={getPersonalRating}
              onTogglePin={item => void handleTogglePin(item)}
              ebooks={readerAvailable ? ebooks : []}
              onRead={(item) => void openEbook(item)}
              onDownloadEbook={isOnline && !needsSignIn && !downloadingItemId
                ? (dl) => void handleDownloadItem(dl.libraryItemId, dl.book) : undefined}
              items={savedItems}
              queue={queue}
              downloads={downloads}
              isOnline={isOnline && !needsSignIn}
              onSelectBook={setSelectedBook}
              onPlayLibraryItem={(id, preferDownload) => void playLibraryItem(id, null, { preferDownload })}
              onToggleSave={(b) => void handleToggleSave(b)}
              onClearRecordingRequests={async (ids) => {
                await api.clearRecordingRequests(ids);
                const cleared = new Set(ids);
                setSavedItems(items => items.map(item => item.recordingRequest && cleared.has(item.recordingRequest.id)
                  ? { ...item, recordingRequest: { ...item.recordingRequest, hidden: true } } : item));
              }}
              onDismissGrab={(item, job) => void handleDismissSavedGrab(item, job)}
              onSelectQueueItem={handleSelectQueueItem}
              onReorderQueue={(next) => void handleReorderQueue(next)}
              onRemoveFromQueue={(id) => void handleRemoveFromQueue(id)}
              onClearQueue={() => void handleClearQueue()}
              onRemoveDownload={(id) => void handleRemoveDownload(id)}
            />
          </>
        )}

        {activeTab === 'settings' && (
          <>
            <SettingsView
              user={user}
              preferences={preferences}
              syncing={syncingPrefs}
              lastSyncedAt={lastSyncedAt}
              syncFailed={syncFailed}
              needsSignIn={needsSignIn}
              downloads={downloads}
              storageUsage={storageUsage}
              isOnline={isOnline}
              pendingSyncCount={pendingSyncCount}
              onUpdatePreferences={(patch) => void handleUpdatePreferences(patch)}
              onSyncNow={() => void performReconnectSync()}
              onRemoveDownload={(id) => void handleRemoveDownload(id)}
              onSignedOut={onLogout}
              onBackupImported={imported => {
                setPreferences(imported.preferences);
                setSavedItems(imported.saved);
                setQueue(imported.queue.items);
                setQueueOverridden(imported.queue.overridden);
                setQueueUpdatedAt(imported.queue.updatedAt);
                setRatings(imported.ratings);
                setSeriesNotes(imported.notes);
                if (imported.bookNotes) void writeOfflineSnapshot(user.id, { bookNotes: imported.bookNotes });
              }}
              onLogout={onLogout}
              playbackReport={session ? {
                title: session.title,
                recording: session.libraryItemId,
                position: playbackState.globalTime,
              } : undefined}
            />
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

      {!selectedBook && readyNoticeControls && (
        <div
          className="fixed left-1/2 -translate-x-1/2 z-40 rounded-full bg-[var(--bg-surface-elevated)] border border-[var(--border-subtle)] px-3 text-sm font-medium text-[var(--text-primary)] shadow-lg"
          style={{ bottom: `calc(${session ? 140 : 76}px + env(safe-area-inset-bottom))` }}
        >
          {readyNoticeControls}
        </div>
      )}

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
          key={bookDetail?.initialBookId}
          book={selectedBook}
          googleBooks={googleBooks[selectedBook.id]}
          initialEdition={bookDetail?.queuedEdition}
          launcher={bookDetail?.launcher}
          activeGrab={activeGrab}
          readyNotice={readyNotice?.id === selectedBook.id ? readyNoticeControls : undefined}
          onClose={() => setSelectedBook(null)}
          onSelectEdition={cancelGrabAutoplay}
          onPlayLibraryItem={(id) => {
            if (selectedQueueItem) {
              handlePlayQueueItem(selectedQueueItem, { libraryItemId: id });
            } else {
              void playLibraryItem(id, selectedBook);
            }
          }}
          onGrabEdition={(title, ed, explicit) => {
            ebookIntent.current = null;
            if (!selectedBook.inLibrary) startCompanion(selectedBook, ed);
            if (selectedQueueItem) {
              handlePlayQueueItem({ ...selectedQueueItem, edition: ed }, { explicitEdition: explicit });
            } else {
              void handleGrabEdition(title, ed, selectedBook, { explicitEdition: explicit });
            }
          }}
          ebook={readerAvailable ? selectedEbook : undefined}
          onImportAndSave={nativeListener ? (title, edition) => {
            if (!savedItems.some((item) => item.id === selectedBook.id && item.isBookmarked)) {
              void handleToggleSave(selectedBook);
            }
            void handleGrabEdition(title, edition, selectedBook, { playOnReady: false });
            setNotice('Importing to Saved...');
            setTimeout(() => setNotice(null), 2500);
          } : undefined}
          onImportAndRead={!readerAvailable ? undefined : (title, edition) => {
            if (selectedEbook?.status === 'ready') { void openEbook(selectedEbook); return; }
            cancelGrabAutoplay();
            ebookIntent.current = selectedBook.id;
            const owned = selectedBook.inLibrary || Boolean(getEditionLibraryItemId(selectedBook, edition));
            if (selectedEbook?.status !== 'searching') startCompanion(selectedBook, edition);
            if (owned) return;
            if (!activeGrab || activeGrab.status === 'failed') {
              void handleGrabEdition(title, edition, selectedBook, { playOnReady: false });
            }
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
          downloadProgress={
            downloadingItemId === resolvedDownloadItemId
              ? downloadProgress
              : resolvedDownloadItemId ? getPausedDownloadProgress(user.id, resolvedDownloadItemId) : 0
          }
          listenerId={user.id}
          isOnline={isOnline && !needsSignIn}
          bookNotesSync={bookNotesSync}
          onCancelDownload={nativeListener ? undefined : handleCancelDownload}
          offlineChapters={downloads.find(d => d.libraryItemId === resolvedDownloadItemId)?.session.chapters}
          offlineTracks={downloads.find(d => d.libraryItemId === resolvedDownloadItemId)?.session.tracks}
          onProgressUpdated={(id, update) => {
            if (update.isFinished) handlePlaybackFinished(id);
            void refreshHome(id);
          }}
          onRemovedFromContinueListening={removeFromHome}
          personalRating={getPersonalRating(selectedBook)}
          onRate={(b, r) => void handleRateBook(b, r)}
        />
      )}

      {session && (
        <AudioPlayer
          key={session.sessionId}
          ref={playerControls}
          bookNotesSync={bookNotesSync}
          book={playingBook}
          liveUpdate={livePlayback?.session === session ? livePlayback.event : undefined}
          onUpdatePreferences={handleUpdatePreferences}
          bookSpeed={bookSpeeds[session.libraryItemId] ?? null}
          onUpdateBookSpeed={handleUpdateBookSpeed}
          theme={resolvedTheme}
          onNearEnd={maybeAutoDownloadNextOnWifi}
          onFinished={handlePlaybackFinished}
          onRestart={async () => {
            await playLibraryItem(session.libraryItemId, playingBook, {
              skipAutoSeries: true, expandPlayer: playerExpanded, resumeTime: 0,
              preferDownload: session.sessionId.startsWith('offline-'),
            });
          }}
          onCancelDownload={nativeListener ? undefined : handleCancelDownload}
          onRemotePosition={position => rememberDownloadedPosition(user.id, session.libraryItemId, position)}
          seriesNotes={seriesNotes}
          onSeriesNotesChanged={handleSeriesNotesChanged}
          pendingSyncCount={pendingSyncCount}
          isOnline={isOnline && !needsSignIn}
          listenerId={user.id}
          session={session}
          autoPlay={sessionAutoPlay}
          preferences={preferences}
          expanded={playerExpanded}
          onExpandedChange={(expanded) => {
            if (!expanded && acquisitionPlayback.current?.sessionId === session.sessionId) {
              cancelGrabAutoplay();
            }
            setPlayerExpanded(expanded);
          }}
          canAutoplay={acquisitionPlayback.current?.sessionId === session.sessionId
            ? acquisitionPlayback.current.acquisition.canAutoplay
            : undefined}
          onAutoplayBlocked={() => {
            const pending = acquisitionPlayback.current?.sessionId === session.sessionId;
            settleAcquisitionPlayback(session.sessionId, false);
            if (pending && nativeListener) {
              void closeUnstartedWebSession(session);
              setSession(null);
              setPlayerExpanded(false);
            }
          }}
          onAudioStarted={() => settleAcquisitionPlayback(session.sessionId, true)}
          expandedNavigation={!nativeListener && playerExpanded ? (
            <BottomNav activeTab={activeTab} onSelectTab={handleSelectTab} expanded
              onOpenNowPlaying={handleOpenNowPlaying} />
          ) : undefined}
          onRead={playingEbook ? () => void openEbook(playingEbook, true) : undefined}
          onPassageCheckpoint={nativeListener ? undefined : (time, timestamp) => {
            const paired = pairedEbook(session.libraryItemId, time);
            if (paired) savePassage(paired, { kind: 'audio', value: time, changedAt: timestamp });
          }}
          onPlaybackStateChange={handlePlaybackStateChange}
          onListeningPosition={recordPlayback}
          queue={queue}
          onAddToQueue={(b, ed) => void handleAddToQueue(b, ed)}
          onReorderQueue={(next) => void handleReorderQueue(next)}
          onRemoveFromQueue={(id) => void handleRemoveFromQueue(id)}
          onClearQueue={() => void handleClearQueue()}
          onSelectQueueItem={handleSelectQueueItem}
          onBookEnded={handleBookEnded}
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
          downloadProgress={
            downloadingItemId === session.libraryItemId
              ? downloadProgress
              : getPausedDownloadProgress(user.id, session.libraryItemId)
          }
          onDownload={(id) => void handleDownloadItem(id)}
          onOfflineProgress={handleOfflineProgress}
          onOfflineClose={handleOfflineClose}
          onClose={() => {
            grabIntent.current = null;
            playingRef.current = false;
            const pending = acquisitionPlayback.current?.sessionId === session.sessionId;
            settleAcquisitionPlayback(session.sessionId, false);
            if (nativeListener) {
              nativeListener.control(session.libraryItemId, 'stop', 0);
              if (pending) void closeUnstartedWebSession(session);
            } else void closeWebPlayback();
            setSession(null);
            setPlayerExpanded(false);
          }}
        />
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

function CatalogShelf<Item>({
  title,
  items,
  getBook,
  emptyMessage,
  onSelectBook,
  onSelectAuthor,
  onSelectSeries,
}: {
  title: string;
  items: Item[];
  getBook: (item: Item) => CatalogBook;
  emptyMessage: string;
  onSelectBook: (item: Item, launcher: HTMLButtonElement) => void;
  onSelectAuthor: (author: string) => void;
  onSelectSeries: (seriesTitle: string) => void;
}) {
  return (
    <section aria-label={title}>
      {!items.length ? (
        <>
          <h2 className="mb-3 text-lg font-bold text-[var(--text-primary)]">{title}</h2>
          <p className="text-sm text-[var(--text-secondary)]">{emptyMessage}</p>
        </>
      ) : (
        <ShelfStrip title={title} heading={<h2 className="text-lg font-bold text-[var(--text-primary)]">{title}</h2>}>
          {items.map((item) => {
            const book = getBook(item);
            return (
              <div key={book.id} className="w-36 sm:w-40 shrink-0">
                <CatalogCard
                  book={book}
                  onClick={(event) => onSelectBook(item, event.currentTarget)}
                  onSelectAuthor={onSelectAuthor}
                  onSelectSeries={onSelectSeries}
                />
              </div>
            );
          })}
        </ShelfStrip>
      )}
    </section>
  );
}

function LibraryCard({
  item,
  playback,
  onClick,
  onSelectAuthor,
  onSelectSeries,
  onResume,
  resuming,
}: {
  item: LibraryItem;
  playback?: ActivePlaybackState;
  onClick: React.MouseEventHandler<HTMLButtonElement>;
  onSelectAuthor?: (author: string) => void;
  onSelectSeries?: (seriesTitle: string) => void;
  onResume?: () => void;
  resuming?: boolean;
}) {
  const currentTime = playback?.playing ? playback.globalTime : item.progress?.currentTime ?? playback?.globalTime ?? 0;
  const pct = item.duration > 0
    ? Math.max(0, Math.min(100, Math.round(currentTime / item.duration * 100)))
    : 0;
  const primarySeries = item.seriesName?.trim()
    ? parseSeriesLabel(item.seriesName.split(',')[0])
    : null;
  const hasKnownAuthor =
    Boolean(item.authorName) && item.authorName !== 'Unknown Author';

  if (onResume) {
    const left = Math.max(0, item.duration - currentTime) / (playback?.speed ?? 1);
    return (
      <div className="resume-card grid grid-cols-[minmax(0,2fr)_minmax(0,3fr)] items-center gap-3 rounded-3xl border border-[var(--border-subtle)] p-3 sm:grid-cols-[minmax(0,13rem)_minmax(0,1fr)] sm:gap-8 sm:p-6">
        <img src={item.coverUrl} alt="" className="aspect-square w-full rounded-xl bg-[var(--bg-app)] object-cover shadow-lg" />
        <div className="min-w-0">
          <button type="button" onClick={onClick} className="block text-left">
            <span className="listening-title line-clamp-2 text-xl leading-tight sm:text-4xl">{item.title}</span>
          </button>
          {hasKnownAuthor && onSelectAuthor && (
            <button type="button" onClick={() => onSelectAuthor(item.authorName)} className="catalog-meta block max-w-full truncate py-1 text-left text-sm text-[var(--text-secondary)] hover:underline">
              {item.authorName}
            </button>
          )}
          {primarySeries && onSelectSeries && (
            <button type="button" onClick={() => onSelectSeries(primarySeries.title)} className="catalog-meta block max-w-full truncate text-left text-xs text-[var(--text-secondary)] hover:underline">
              {primarySeries.title}{primarySeries.seq ? ` #${primarySeries.seq}` : ''}
            </button>
          )}
          <div className="mt-3">
            <div role="progressbar" aria-label="Book progress" aria-valuenow={pct} className="h-0.5 overflow-hidden rounded-full bg-[var(--border-subtle)]">
              <div className="h-full bg-[var(--accent)]" style={{ width: `${pct}%` }} />
            </div>
            <p className="mt-1.5 text-xs tabular-nums text-[var(--text-secondary)]">
              {pct}% listened <span aria-hidden="true">·</span> {formatTimestamp(left)} left
            </p>
          </div>
          <button
            type="button"
            onClick={onResume}
            disabled={resuming}
            aria-label={`${playback?.playing ? 'Open Now Playing for' : 'Resume'} ${item.title}`}
            className="mt-3 inline-flex min-h-12 items-center justify-center gap-2 rounded-full bg-[var(--text-primary)] px-4 text-sm font-semibold text-[var(--bg-app)] disabled:opacity-60"
          >
            {resuming ? <Loader2 className="size-4 animate-spin" /> : <Play className="size-4 fill-current" />}
            {playback?.playing ? 'Now Playing' : 'Resume'}
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="w-36 sm:w-40 shrink-0 text-left group">
      <button
        type="button"
        onClick={onClick}
        className="w-full text-left cursor-pointer"
      >
        <div className="relative aspect-square rounded-2xl overflow-hidden bg-[var(--bg-surface)] border border-[var(--border-subtle)]">
          <img
            src={item.coverUrl}
            alt=""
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
          className="catalog-meta block max-w-full text-xs text-[var(--text-secondary)] hover:text-[var(--accent)] hover:underline truncate text-left cursor-pointer"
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
          className="catalog-meta block max-w-full text-[11px] text-[var(--text-muted)] hover:text-[var(--accent)] hover:underline truncate text-left mt-0.5 cursor-pointer"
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

