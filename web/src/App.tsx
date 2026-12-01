import { useEffect, useRef, useState } from 'react';
import {
  CheckCircle2,
  Headphones,
  Loader2,
  LogOut,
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
} from '@audiostream/shared';
import { api, formatDuration } from './api';
import { AudioPlayer } from './components/AudioPlayer';
import { BookDetailModal } from './components/BookDetailModal';
import { LoginView } from './components/LoginView';

export function App() {
  const [user, setUser] = useState<AuthUser | null>(null);
  const [authChecked, setAuthChecked] = useState(false);

  const [home, setHome] = useState<HomeFeed | null>(null);
  const [loadingHome, setLoadingHome] = useState(false);

  const [query, setQuery] = useState('');
  const [searchResults, setSearchResults] = useState<CatalogBook[] | null>(
    null
  );
  const [searching, setSearching] = useState(false);

  const [selectedBook, setSelectedBook] = useState<CatalogBook | null>(null);
  const [activeGrab, setActiveGrab] = useState<GrabJob | null>(null);
  const [session, setSession] = useState<PlaybackSession | null>(null);

  const eventSourceRef = useRef<EventSource | null>(null);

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
    api
      .home()
      .then(setHome)
      .catch(() => {})
      .finally(() => setLoadingHome(false));
  }, [user]);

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

  async function playLibraryItem(itemId: string) {
    try {
      const res = await api.startPlay(itemId);
      setSession(res.session);
      setSelectedBook(null);
    } catch (err) {
      console.error('Failed to start playback:', err);
    }
  }

  async function handleGrabEdition(title: string, edition: Edition) {
    eventSourceRef.current?.close();
    try {
      const { job } = await api.startGrab(title, edition.asins);
      setActiveGrab(job);

      const es = new EventSource(`/api/jobs/${job.id}/events`, {
        withCredentials: true,
      });
      eventSourceRef.current = es;

      es.onmessage = (ev) => {
        const updated = JSON.parse(ev.data) as GrabJob;
        setActiveGrab(updated);
        if (updated.status === 'ready' && updated.libraryItemId) {
          es.close();
          setActiveGrab(null);
          void playLibraryItem(updated.libraryItemId);
          // Refresh home feed in background so Recently Added stays current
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
    setSession(null);
  }

  if (!authChecked) {
    return (
      <div className="min-h-dvh flex items-center justify-center bg-[#090b10]">
        <Loader2 className="w-7 h-7 animate-spin text-amber-400" />
      </div>
    );
  }

  if (!user) {
    return <LoginView onSuccess={setUser} />;
  }

  return (
    <div className="min-h-dvh bg-[#090b10] text-zinc-100 pb-28">
      {/* Top Bar */}
      <header className="sticky top-0 z-20 pt-[env(safe-area-inset-top)] bg-[#090b10]/90 backdrop-blur-lg border-b border-white/5">
        <div className="max-w-5xl mx-auto px-4 py-3 flex items-center gap-3">
          <div className="flex items-center gap-2 shrink-0">
            <div className="w-8 h-8 rounded-xl bg-amber-500/15 border border-amber-500/30 flex items-center justify-center">
              <Headphones className="w-4 h-4 text-amber-400" />
            </div>
            <span className="font-bold tracking-tight text-white hidden sm:inline">
              AudioStream
            </span>
          </div>

          <div className="relative flex-1">
            <Search className="w-4 h-4 text-zinc-400 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search any audiobook…"
              className="w-full rounded-2xl bg-zinc-900/90 border border-white/10 pl-10 pr-9 py-2.5 text-sm text-white placeholder-zinc-500 focus:outline-none focus:border-amber-500/50"
            />
            {query && (
              <button
                onClick={() => setQuery('')}
                className="absolute right-3 top-1/2 -translate-y-1/2 text-zinc-400 hover:text-white cursor-pointer"
                aria-label="Clear search"
              >
                <X className="w-4 h-4" />
              </button>
            )}
          </div>

          <button
            onClick={() => void handleLogout()}
            className="p-2.5 rounded-xl bg-zinc-900/70 border border-white/5 text-zinc-400 hover:text-white cursor-pointer shrink-0"
            title={`Signed in as ${user.username} — Sign out`}
            aria-label="Sign out"
          >
            <LogOut className="w-4 h-4" />
          </button>
        </div>
      </header>

      <main className="max-w-5xl mx-auto px-4 pt-5 space-y-8">
        {/* Search Results */}
        {searchResults !== null ? (
          <section>
            <div className="flex items-center justify-between mb-4">
              <h2 className="text-base font-bold text-white">
                {searching ? 'Searching…' : `Results (${searchResults.length})`}
              </h2>
            </div>

            {searching && searchResults.length === 0 ? (
              <div className="flex justify-center py-12">
                <Loader2 className="w-6 h-6 animate-spin text-amber-400" />
              </div>
            ) : searchResults.length === 0 ? (
              <p className="text-sm text-zinc-400 py-8 text-center">
                No audiobooks found for "{query}".
              </p>
            ) : (
              <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-4">
                {searchResults.map((book) => (
                  <CatalogCard
                    key={book.id}
                    book={book}
                    onClick={() => setSelectedBook(book)}
                  />
                ))}
              </div>
            )}
          </section>
        ) : loadingHome && !home ? (
          <div className="flex justify-center py-16">
            <Loader2 className="w-7 h-7 animate-spin text-amber-400" />
          </div>
        ) : (
          <>
            {/* Continue Listening */}
            {home && home.continueListening.length > 0 && (
              <section>
                <h2 className="text-lg font-bold text-white mb-3">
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

            {/* Recently Added */}
            {home && home.recentlyAdded.length > 0 && (
              <section>
                <h2 className="text-lg font-bold text-white mb-3">
                  Recently Added
                </h2>
                <div className="flex gap-3.5 overflow-x-auto no-scrollbar pb-2">
                  {home.recentlyAdded.map((item) => (
                    <LibraryCard
                      key={item.id}
                      item={item}
                      onClick={() => void playLibraryItem(item.id)}
                    />
                  ))}
                </div>
              </section>
            )}

            {/* Discover Rows */}
            {home?.discoverRows.map((row) => (
              <section key={row.id}>
                <h2 className="text-lg font-bold text-white mb-3">
                  {row.title}
                </h2>
                <div className="flex gap-3.5 overflow-x-auto no-scrollbar pb-2">
                  {row.items.map((book) => (
                    <div key={book.id} className="w-36 sm:w-40 shrink-0">
                      <CatalogCard
                        book={book}
                        onClick={() => setSelectedBook(book)}
                      />
                    </div>
                  ))}
                </div>
              </section>
            ))}
          </>
        )}
      </main>

      {/* Subtle floating progress notification if modal was closed while grabbing */}
      {activeGrab &&
        !selectedBook &&
        activeGrab.status !== 'ready' && (
          <div className="fixed bottom-20 right-4 left-4 sm:left-auto sm:w-80 z-30 rounded-2xl bg-zinc-900/95 border border-amber-500/40 p-3.5 shadow-2xl backdrop-blur">
            <div className="flex items-center justify-between gap-2 text-xs font-medium text-white">
              <span className="flex items-center gap-2 truncate">
                {activeGrab.status === 'failed' ? (
                  <X className="w-4 h-4 text-red-400 shrink-0" />
                ) : (
                  <Loader2 className="w-4 h-4 animate-spin text-amber-400 shrink-0" />
                )}
                <span className="truncate">{activeGrab.title}</span>
              </span>
              <button
                onClick={() => setActiveGrab(null)}
                className="text-zinc-400 hover:text-white cursor-pointer"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
            <p className="text-[11px] text-zinc-400 mt-1">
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
          onGrabEdition={(title, ed) => void handleGrabEdition(title, ed)}
        />
      )}

      {session && (
        <AudioPlayer session={session} onClose={() => setSession(null)} />
      )}
    </div>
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
      <div className="relative aspect-square rounded-2xl overflow-hidden bg-zinc-900 border border-white/5">
        <img
          src={item.coverUrl}
          alt={item.title}
          loading="lazy"
          className="w-full h-full object-cover group-hover:scale-105 transition duration-300"
        />
        <div className="absolute inset-0 bg-gradient-to-t from-black/70 via-transparent to-transparent flex items-end justify-end p-2.5">
          <span className="w-8 h-8 rounded-full bg-amber-500 text-zinc-950 flex items-center justify-center shadow-lg">
            <Play className="w-4 h-4 fill-current ml-0.5" />
          </span>
        </div>
        {pct > 0 && (
          <div className="absolute bottom-0 inset-x-0 h-1 bg-zinc-800/90">
            <div className="h-full bg-amber-500" style={{ width: `${pct}%` }} />
          </div>
        )}
      </div>
      <p className="text-sm font-semibold text-white mt-2 truncate">
        {item.title}
      </p>
      <p className="text-xs text-zinc-400 truncate">{item.authorName}</p>
      {item.duration > 0 && (
        <p className="text-[11px] text-zinc-500 mt-0.5">
          {formatDuration(item.duration)}
        </p>
      )}
    </button>
  );
}

function CatalogCard({
  book,
  onClick,
}: {
  book: CatalogBook;
  onClick: () => void;
}) {
  return (
    <button onClick={onClick} className="w-full text-left group cursor-pointer">
      <div className="relative aspect-square rounded-2xl overflow-hidden bg-zinc-900 border border-white/5">
        <img
          src={book.coverUrl ?? '/icon.svg'}
          alt={book.title}
          loading="lazy"
          className="w-full h-full object-cover group-hover:scale-105 transition duration-300"
        />
        <div className="absolute top-2 left-2 flex gap-1">
          {book.inLibrary ? (
            <span className="rounded-full bg-emerald-950/90 border border-emerald-500/40 px-2 py-0.5 text-[10px] font-semibold text-emerald-300 flex items-center gap-1 backdrop-blur">
              <CheckCircle2 className="w-2.5 h-2.5" /> Library
            </span>
          ) : (
            <span className="rounded-full bg-zinc-950/85 border border-amber-500/40 px-2 py-0.5 text-[10px] font-semibold text-amber-300 flex items-center gap-1 backdrop-blur">
              <Sparkles className="w-2.5 h-2.5" /> Play
            </span>
          )}
        </div>
        {book.defaultEdition.isGraphicAudio && (
          <span className="absolute bottom-2 left-2 rounded-md bg-purple-950/90 border border-purple-400/40 px-1.5 py-0.5 text-[10px] font-semibold text-purple-200 backdrop-blur">
            GA
          </span>
        )}
      </div>
      <p className="text-sm font-semibold text-white mt-2 truncate">
        {book.title}
      </p>
      <p className="text-xs text-zinc-400 truncate">
        {book.authors[0] ?? 'Unknown Author'}
      </p>
    </button>
  );
}
