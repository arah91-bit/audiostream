import { useCallback, useEffect, useRef, useState } from 'react';
import {
  CheckCircle2,
  Headphones,
  Loader2,
  Play,
  Search,
  Sparkles,
  X,
} from 'lucide-react';
import type {
  AuthUser,
  CatalogBook,
  Edition,
  GrabJob,
  HomeFeed,
  LibraryItem,
  PlaybackSession,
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
import { LoginView } from './components/LoginView';
import { SavedView } from './components/SavedView';
import { SettingsView } from './components/SettingsView';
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

  const [activeTab, setActiveTab] = useState<NavTab>('home');
  const [preferences, setPreferences] = useState<UserPreferences>(
    makeDefaultPreferences
  );
  const [syncingPrefs, setSyncingPrefs] = useState(false);

  const [home, setHome] = useState<HomeFeed | null>(null);
  const [loadingHome, setLoadingHome] = useState(false);

  const [query, setQuery] = useState('');
  const [searchResults, setSearchResults] = useState<CatalogBook[] | null>(
    null
  );
  const [searching, setSearching] = useState(false);

  const [selectedBook, setSelectedBook] = useState<CatalogBook | null>(null);
  const [savedItems, setSavedItems] = useState<SavedBook[]>([]);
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
  const selectedBookRef = useRef<CatalogBook | null>(null);
  selectedBookRef.current = selectedBook;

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
      .home()
      .then(setHome)
      .catch(() => {})
      .finally(() => setLoadingHome(false));
  }, [user, loadPreferencesFromServer]);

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

  async function playLibraryItem(itemId: string) {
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
    } catch (err) {
      console.error('Failed to start playback:', err);
    }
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
    book?: CatalogBook
  ) {
    eventSourceRef.current?.close();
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
      setActiveGrab(job);
      upsertSavedGrab(targetBook, job);

      const es = new EventSource(`/api/jobs/${job.id}/events`, {
        withCredentials: true,
      });
      eventSourceRef.current = es;

      es.onmessage = (ev) => {
        const updated = JSON.parse(ev.data) as GrabJob;
        setActiveGrab(updated);
        upsertSavedGrab(targetBook, updated);
        if (updated.status === 'ready' && updated.libraryItemId) {
          es.close();
          setActiveGrab(null);
          if (selectedBookRef.current?.id === targetBook.id) {
            void playLibraryItem(updated.libraryItemId);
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

  async function handleLogout() {
    await api.logout().catch(() => {});
    setUser(null);
    setHome(null);
    setSavedItems([]);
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
                          onClick={() => void playLibraryItem(item.id)}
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
          <div className="space-y-6">
            <h1 className="text-2xl font-bold tracking-tight text-[var(--text-primary)]">
              Browse
            </h1>

            <div className="relative">
              <Search className="w-4 h-4 text-[var(--text-secondary)] absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="search"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Search any audiobook…"
                className="w-full rounded-2xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] pl-10 pr-9 py-3 text-sm text-[var(--text-primary)] placeholder-[var(--text-muted)] focus:outline-none focus:border-[var(--accent)]"
              />
              {query && (
                <button
                  type="button"
                  onClick={() => setQuery('')}
                  className="absolute right-3 top-1/2 -translate-y-1/2 text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer"
                  aria-label="Clear search"
                >
                  <X className="w-4 h-4" />
                </button>
              )}
            </div>

            {searchResults !== null ? (
              <section>
                <div className="flex items-center justify-between mb-4">
                  <h2 className="text-base font-bold text-[var(--text-primary)]">
                    {searching
                      ? 'Searching…'
                      : `Results (${searchResults.length})`}
                  </h2>
                </div>

                {searching && searchResults.length === 0 ? (
                  <div className="flex justify-center py-12">
                    <Loader2 className="w-6 h-6 animate-spin text-[var(--accent)]" />
                  </div>
                ) : searchResults.length === 0 ? (
                  <p className="text-sm text-[var(--text-secondary)] py-8 text-center">
                    No audiobooks found for "{query}".
                  </p>
                ) : (
                  <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-4">
                    {searchResults.map((book) => (
                      <CatalogCard
                        key={book.id}
                        book={book}
                        onClick={() => setSelectedBook(book)}
                        onSelectAuthor={handleSelectAuthor}
                        onSelectSeries={handleSelectSeries}
                      />
                    ))}
                  </div>
                )}
              </section>
            ) : (
              <div className="space-y-8">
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
          </div>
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
          onPlayLibraryItem={(id) => void playLibraryItem(id)}
          onGrabEdition={(title, ed) =>
            void handleGrabEdition(title, ed, selectedBook)
          }
          onSelectAuthor={handleSelectAuthor}
          onSelectSeries={handleSelectSeries}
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

function CatalogCard({
  book,
  onClick,
  onSelectAuthor,
  onSelectSeries,
}: {
  book: CatalogBook;
  onClick: () => void;
  onSelectAuthor?: (author: string) => void;
  onSelectSeries?: (seriesTitle: string) => void;
}) {
  const primaryAuthor = book.authors[0];
  const primarySeries = book.series[0];

  return (
    <div className="w-full text-left group">
      <button
        type="button"
        onClick={onClick}
        className="w-full text-left cursor-pointer"
      >
        <div className="relative aspect-square rounded-2xl overflow-hidden bg-[var(--bg-surface)] border border-[var(--border-subtle)]">
          <img
            src={book.coverUrl ?? '/icon.svg'}
            alt={book.title}
            loading="lazy"
            className="w-full h-full object-cover group-hover:scale-105 transition duration-300"
          />
          <div className="absolute top-2 left-2 flex flex-wrap gap-1">
            {book.inLibrary ? (
              <span
                aria-label="In Library"
                title="In Library"
                className="rounded-full bg-emerald-950/90 border border-emerald-500/40 px-2 py-0.5 text-[10px] font-semibold text-emerald-300 flex items-center gap-1 backdrop-blur"
              >
                <CheckCircle2 className="w-2.5 h-2.5" /> Library
              </span>
            ) : (
              <span className="rounded-full bg-zinc-950/85 border border-amber-500/40 px-2 py-0.5 text-[10px] font-semibold text-amber-300 flex items-center gap-1 backdrop-blur">
                <Sparkles className="w-2.5 h-2.5" /> Play
              </span>
            )}
            {book.progress?.isFinished && (
              <span className="rounded-full bg-sky-950/90 border border-sky-400/40 px-2 py-0.5 text-[10px] font-semibold text-sky-200 backdrop-blur">
                Finished
              </span>
            )}
          </div>
          {book.defaultEdition.isGraphicAudio && (
            <span className="absolute bottom-2 left-2 rounded-md bg-purple-950/90 border border-purple-400/40 px-1.5 py-0.5 text-[10px] font-semibold text-purple-200 backdrop-blur">
              GA
            </span>
          )}
        </div>
        <p className="text-sm font-semibold text-[var(--text-primary)] mt-2 truncate">
          {book.title}
        </p>
      </button>
      {primaryAuthor ? (
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            onSelectAuthor?.(primaryAuthor);
          }}
          className="block max-w-full text-xs text-[var(--text-secondary)] hover:text-[var(--accent)] hover:underline truncate text-left cursor-pointer"
        >
          {primaryAuthor}
        </button>
      ) : (
        <p className="text-xs text-[var(--text-secondary)] truncate">
          Unknown Author
        </p>
      )}
      {primarySeries && (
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
    </div>
  );
}
