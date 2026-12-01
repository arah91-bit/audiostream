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
import type {
  AuthUser,
  BrowseCategory,
  BrowseFeed,
  CatalogBook,
  Edition,
  GrabJob,
  HomeFeed,
  LibraryItem,
  PlaybackSession,
  PlayQueueItem,
  SavedBook,
  UserPreferences,
  UserPreferencesPatch,
} from '@audiostream/shared';
import { api, formatDuration } from './api';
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
import { applyTheme, getStoredTheme } from './theme';

function parseSeriesLabel(raw: string): { title: string; seq: string | null } {
  const trimmed = raw.trim();
  const match = trimmed.match(/^(.*?)\s*#(\d+(?:\.\d+)?)\s*$/);
  if (match) {
    return { title: match[1].trim(), seq: match[2] };
  }
  return { title: trimmed, seq: null };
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

export function App() {
  const [user, setUser] = useState<AuthUser | null>(null);
  const [authChecked, setAuthChecked] = useState(false);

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

  useEffect(() => {
    api
      .me()
      .then((res) => setUser(res.user))
      .catch(() => setUser(null))
      .finally(() => setAuthChecked(true));
  }, []);

  useEffect(() => {
    if (!user) return;
    setLoadingHome(true);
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
      })
      .catch(() => {});
    api
      .home()
      .then(setHome)
      .catch(() => {})
      .finally(() => setLoadingHome(false));
  }, [user, loadPreferencesFromServer]);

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
    const optimistic: UserPreferences = {
      ...preferences,
      ...patch,
      updatedAt: Date.now(),
    };
    setPreferences(optimistic);
    if (patch.theme) {
      applyTheme(patch.theme);
    }

    try {
      const res = await api.updatePreferences(patch);
      setPreferences(res.preferences);
      applyTheme(res.preferences.theme);
    } catch {
      // Keep optimistic state locally if offline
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
    try {
      const res = await api.startPlay(itemId);
      setSession(res.session);
      setPlaybackState({
        playing: false,
        globalTime: res.session.currentTime,
        duration: res.session.duration,
      });
      setSelectedBook(null);
      setSavedItems((prev) =>
        prev.flatMap((item) => {
          if (item.unstartedGrab?.libraryItemId !== itemId) return [item];
          if (!item.isBookmarked) return [];
          return [{ ...item, unstartedGrab: null }];
        })
      );
      if (!options?.skipAutoSeries) {
        void maybeAutoEnqueueSeries(book, options?.seriesName, itemId);
      }
    } catch (err) {
      console.error('Failed to start playback:', err);
    }
  }

  async function handleAddToQueue(book: CatalogBook, edition: Edition) {
    const alreadyInQueue = queueRef.current.some((q) => q.book.id === book.id);
    setQueueOverridden(true);
    if (!alreadyInQueue) {
      const item: PlayQueueItem = {
        book,
        edition,
        addedAt: Date.now(),
        source: 'manual',
      };
      setQueue((prev) => [...prev, item]);
    }
    setNotice('Added to Play Queue.');
    setTimeout(() => setNotice(null), 2000);
    try {
      const state = await api.addToQueue(book, edition, 'manual');
      setQueue(state.items);
      setQueueOverridden(state.overridden);
    } catch {
      // Keep optimistic state if offline
    }
  }

  async function handleReorderQueue(nextQueue: PlayQueueItem[]) {
    setQueue(nextQueue);
    setQueueOverridden(true);
    try {
      const state = await api.replaceQueue(nextQueue, true);
      setQueue(state.items);
      setQueueOverridden(state.overridden);
    } catch {
      // Keep optimistic state if offline
    }
  }

  async function handleRemoveFromQueue(bookId: string) {
    setQueue((prev) => prev.filter((item) => item.book.id !== bookId));
    setQueueOverridden(true);
    try {
      const state = await api.removeFromQueue(bookId, false);
      setQueue(state.items);
      setQueueOverridden(state.overridden);
    } catch {
      // Keep optimistic state if offline
    }
  }

  async function handleClearQueue() {
    setQueue([]);
    setQueueOverridden(true);
    try {
      const state = await api.clearQueue();
      setQueue(state.items);
      setQueueOverridden(state.overridden);
    } catch {
      // Keep optimistic state if offline
    }
  }

  function handlePlayQueueItem(item: PlayQueueItem) {
    setQueue((prev) => prev.filter((q) => q.book.id !== item.book.id));
    void api.removeFromQueue(item.book.id, true).catch(() => {});

    const resolvedId = item.book.libraryItemId ?? item.edition.libraryItemId;
    if (resolvedId) {
      void playLibraryItem(resolvedId, item.book, { skipAutoSeries: true });
    } else {
      void handleGrabEdition(item.book.title, item.edition, item.book, {
        playOnReady: true,
        forcePlay: true,
      });
    }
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
      nextItem.book.defaultEdition,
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

    if (currentlySaved) {
      setSavedItems((prev) =>
        prev.flatMap((item) => {
          if (item.id !== book.id) return [item];
          if (item.unstartedGrab) {
            return [{ ...item, isBookmarked: false }];
          }
          return [];
        })
      );
      try {
        const res = await api.unsaveBook(book.id);
        setSavedItems((prev) => {
          const rest = prev.filter((item) => item.id !== book.id);
          return res.item ? [res.item, ...rest] : rest;
        });
      } catch {
        // Keep optimistic state if offline
      }
      return;
    }

    const now = Date.now();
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

    try {
      const res = await api.saveBook(book);
      setSavedItems((prev) => [
        res.item,
        ...prev.filter((item) => item.id !== book.id),
      ]);
    } catch {
      // Keep optimistic state if offline
    }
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

  async function handleGrabEdition(
    title: string,
    edition: Edition,
    book?: CatalogBook,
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

  async function handleLogout() {
    await api.logout().catch(() => {});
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
            onSelectBook={setSelectedBook}
            onPlayLibraryItem={(id) => void playLibraryItem(id)}
            onToggleSave={(b) => void handleToggleSave(b)}
          />
        )}

        {activeTab === 'settings' && (
          <SettingsView
            user={user}
            preferences={preferences}
            syncing={syncingPrefs}
            onUpdatePreferences={(patch) => void handleUpdatePreferences(patch)}
            onSyncNow={() => void loadPreferencesFromServer()}
            onLogout={() => void handleLogout()}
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

      {/* Subtle floating progress notification if modal was closed while grabbing */}
      {activeGrab &&
        !selectedBook &&
        activeGrab.status !== 'ready' && (
          <div className="fixed bottom-24 right-4 left-4 sm:left-auto sm:w-80 z-30 rounded-2xl bg-[var(--bg-surface-elevated)] border border-[var(--accent)]/40 p-3.5 shadow-2xl backdrop-blur">
            <div className="flex items-center justify-between gap-2 text-xs font-medium text-[var(--text-primary)]">
              <span className="flex items-center gap-2 truncate">
                {activeGrab.status === 'failed' ? (
                  <X className="w-4 h-4 text-red-400 shrink-0" />
                ) : (
                  <Loader2 className="w-4 h-4 animate-spin text-[var(--accent)] shrink-0" />
                )}
                <span className="truncate">{activeGrab.title}</span>
              </span>
              <button
                onClick={() => setActiveGrab(null)}
                className="text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
            <p className="text-[11px] text-[var(--text-secondary)] mt-1">
              {activeGrab.message}
            </p>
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
          onProgressUpdated={() => void refreshHome()}
        />
      )}

      {session && (
        <AudioPlayer
          session={session}
          preferences={preferences}
          expanded={playerExpanded}
          onExpandedChange={setPlayerExpanded}
          hideMiniPlayer
          onPlaybackStateChange={setPlaybackState}
          queue={queue}
          onReorderQueue={(next) => void handleReorderQueue(next)}
          onRemoveFromQueue={(id) => void handleRemoveFromQueue(id)}
          onClearQueue={() => void handleClearQueue()}
          onPlayQueueItem={handlePlayQueueItem}
          onNearEnd={handleNearEnd}
          onBookEnded={handleBookEnded}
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

