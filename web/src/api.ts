import type {
  AudioBookmark,
  AudioStreamBackup,
  AuthorCatalogResponse,
  AuthSessionsResponse,
  AuthUser,
  BookNote,
  BookRating,
  BrowseCategoryResponse,
  BrowseFeed,
  CatalogBook,
  CatalogSortOption,
  Edition,
  GenreCatalogResponse,
  GrabJob,
  HomeFeed,
  ItemProgressUpdate,
  LibraryItem,
  ListeningSessionsPage,
  ListeningStats,
  NarratorCatalogResponse,
  PlaybackSession,
  PlayQueueItem,
  PlayQueueSource,
  PlayQueueState,
  PublisherCatalogResponse,
  SavedBook,
  SearchCatalogResponse,
  SeriesCatalogResponse,
  SeriesCharacterNote,
  SyncReconcileRequest,
  SyncReconcileResponse,
  UserPreferences,
  UserPreferencesPatch,
  YearListeningStats,
} from '@audiostream/shared';

export const AUTH_EXPIRED_EVENT = 'audiostream:auth-expired';
export const NETWORK_FAILURE_EVENT = 'audiostream:network-failure';
export const NETWORK_RECOVERED_EVENT = 'audiostream:network-recovered';
export const PLAYBACK_UNAVAILABLE = 'This audiobook could not be played. A compatible audio stream is unavailable.';

function getSupportedAudioTypes() {
  const audio = document.createElement('audio');
  return [
    'audio/mpeg', 'audio/mp4', 'audio/ogg', 'audio/aac', 'audio/flac',
    'audio/x-ms-wma', 'audio/x-aiff', 'audio/webm', 'audio/x-matroska', 'audio/amr-wb', 'audio/x-caf',
  ].filter((type) => audio.canPlayType(type) !== '');
}

export class ApiError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

export async function checkHealth(signal?: AbortSignal): Promise<boolean> {
  try {
    const res = await fetch('/api/health', {
      cache: 'no-store',
      credentials: 'include',
      signal,
    });
    return res.ok;
  } catch {
    return false;
  }
}

async function jsonFetch<T>(url: string, init?: RequestInit): Promise<T> {
  let res: Response;
  try {
    res = await fetch(url, {
      ...init,
      credentials: 'include',
      headers: {
        ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
        ...(init?.headers ?? {}),
      },
    });
  } catch (error) {
    const aborted =
      init?.signal?.aborted ||
      (error instanceof DOMException && error.name === 'AbortError');
    if (!aborted && typeof window !== 'undefined') {
      window.dispatchEvent(new Event(NETWORK_FAILURE_EVENT));
    }
    throw error;
  }
  if (!res.ok) {
    if (res.status >= 502 && res.status <= 504 && typeof window !== 'undefined') {
      window.dispatchEvent(new Event(NETWORK_FAILURE_EVENT));
    }
    const err = (await res.json().catch(() => ({}))) as { error?: string };
    if (res.status === 401 && err.error === 'Audiobookshelf session expired') {
      window.dispatchEvent(new Event(AUTH_EXPIRED_EVENT));
    }
    throw new ApiError(err.error ?? `Request failed (${res.status})`, res.status);
  }
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new Event(NETWORK_RECOVERED_EVENT));
  }
  return (await res.json()) as T;
}

export const api = {
  me: () => jsonFetch<{ user: AuthUser }>('/api/auth/me'),
  login: (username: string, password: string) =>
    jsonFetch<{ user: AuthUser }>('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ username, password }),
    }),
  logout: (allDevices = false) =>
    jsonFetch<{ ok: boolean }>(
      `/api/auth/logout${allDevices ? '?allDevices=1' : ''}`,
      { method: 'POST' }
    ),
  authSessions: () => jsonFetch<AuthSessionsResponse>('/api/auth/sessions'),
  revokeAuthSession: (id: string) =>
    jsonFetch<{ signedOut: boolean }>(
      `/api/auth/sessions/${encodeURIComponent(id)}`,
      { method: 'DELETE' }
    ),
  listeningStats: (signal: AbortSignal) =>
    jsonFetch<ListeningStats>('/api/stats/listening', { signal, cache: 'no-store' }),
  yearListeningStats: (year: number, signal: AbortSignal) =>
    jsonFetch<YearListeningStats>(`/api/stats/year/${year}`, { signal, cache: 'no-store' }),
  itemListeningSessions: (itemId: string, page: number, signal: AbortSignal) =>
    jsonFetch<ListeningSessionsPage>(
      `/api/stats/items/${encodeURIComponent(itemId)}/sessions?page=${page}`,
      { signal, cache: 'no-store' }
    ),
  home: () => jsonFetch<HomeFeed>('/api/home'),
  browse: () => jsonFetch<BrowseFeed>('/api/browse'),
  browseCategory: (
    categoryId: string,
    offset = 0,
    sort: CatalogSortOption = 'featured'
  ) => {
    const params = new URLSearchParams();
    if (offset > 0) params.set('offset', String(offset));
    if (sort !== 'featured') params.set('sort', sort);
    const qs = params.toString();
    return jsonFetch<BrowseCategoryResponse>(
      `/api/browse/categories/${encodeURIComponent(categoryId)}${qs ? `?${qs}` : ''}`
    );
  },
  search: (q: string, offset = 0, sort: CatalogSortOption = 'featured') => {
    const params = new URLSearchParams({ q });
    if (offset > 0) params.set('offset', String(offset));
    if (sort !== 'featured') params.set('sort', sort);
    return jsonFetch<SearchCatalogResponse>(`/api/search?${params.toString()}`);
  },
  author: (name: string) =>
    jsonFetch<AuthorCatalogResponse>(
      `/api/authors/${encodeURIComponent(name)}`
    ),
  series: (title: string) =>
    jsonFetch<SeriesCatalogResponse>(
      `/api/series/${encodeURIComponent(title)}`
    ),
  narrator: (name: string) =>
    jsonFetch<NarratorCatalogResponse>(
      `/api/narrators/${encodeURIComponent(name)}`
    ),
  publisher: (name: string) =>
    jsonFetch<PublisherCatalogResponse>(
      `/api/publishers/${encodeURIComponent(name)}`
    ),
  genre: (name: string) =>
    jsonFetch<GenreCatalogResponse>(
      `/api/genres/${encodeURIComponent(name)}`
    ),
  getItem: (itemId: string, signal?: AbortSignal) =>
    jsonFetch<{ item: LibraryItem }>(
      `/api/items/${encodeURIComponent(itemId)}`,
      { signal }
    ),
  startGrab: (title: string, asins: string[], book?: CatalogBook) =>
    jsonFetch<{ job: GrabJob }>('/api/jobs/grab', {
      method: 'POST',
      body: JSON.stringify({ title, asins, ...(book ? { book } : {}) }),
    }),
  grabSeries: (series: string, bookIds?: string[]) =>
    jsonFetch<{ jobs: { book: CatalogBook; job: GrabJob }[] }>(
      '/api/jobs/grab-series',
      {
        method: 'POST',
        body: JSON.stringify({
          series,
          ...(bookIds !== undefined ? { bookIds } : {}),
        }),
      }
    ),
  getJob: (jobId: string) =>
    jsonFetch<{ job: GrabJob }>(`/api/jobs/${encodeURIComponent(jobId)}`),
  getSaved: () => jsonFetch<{ items: SavedBook[] }>('/api/saved'),
  saveBook: (book: CatalogBook) =>
    jsonFetch<{ item: SavedBook }>('/api/saved', {
      method: 'POST',
      body: JSON.stringify({ book }),
    }),
  unsaveBook: (bookId: string) =>
    jsonFetch<{ ok: boolean; item: SavedBook | null }>(
      `/api/saved/${encodeURIComponent(bookId)}`,
      { method: 'DELETE' }
    ),
  pinSavedBook: (bookId: string, pinned: boolean) =>
    jsonFetch<{ item: SavedBook }>(
      `/api/saved/${encodeURIComponent(bookId)}/pin`,
      {
        method: 'PATCH',
        body: JSON.stringify({ pinned }),
      }
    ),
  startPlay: (itemId: string, forceTranscode = false) =>
    jsonFetch<{ session: PlaybackSession }>(`/api/player/${encodeURIComponent(itemId)}/play`, {
      method: 'POST',
      body: JSON.stringify({ supportedMimeTypes: getSupportedAudioTypes(), forceTranscode }),
    }),
  getDownloadSession: (itemId: string, signal?: AbortSignal) =>
    jsonFetch<{ session: PlaybackSession }>(
      `/api/player/${encodeURIComponent(itemId)}/download-session`,
      { signal }
    ),
  syncSession: (
    sessionId: string,
    currentTime: number,
    timeListened: number,
    duration: number,
    keepalive = false,
    finishedLibraryItemId?: string
  ) =>
    jsonFetch<{ ok: boolean }>(`/api/player/session/${encodeURIComponent(sessionId)}/sync`, {
      method: 'POST',
      body: JSON.stringify({ currentTime, timeListened, duration, finishedLibraryItemId }),
      keepalive,
    }),
  closeSession: (
    sessionId: string,
    progress: {
      currentTime: number;
      timeListened: number;
      duration: number;
      finishedLibraryItemId?: string;
    } | { preserveProgress: true }
  ) =>
    jsonFetch<{ ok: boolean }>(`/api/player/session/${encodeURIComponent(sessionId)}/close`, {
      method: 'POST',
      body: JSON.stringify(progress),
      keepalive: true,
    }),
  getItemProgress: (itemId: string, signal?: AbortSignal) =>
    jsonFetch<{ progress: LibraryItem['progress'] }>(
      `/api/items/${encodeURIComponent(itemId)}/progress`, { cache: 'no-store', signal }
    ),
  syncItemProgressBatch: (items: ItemProgressUpdate[], signal?: AbortSignal) =>
    jsonFetch<{ updatedItemIds: string[] }>('/api/progress/batch', {
      method: 'POST',
      body: JSON.stringify({ items }),
      signal,
    }),
  syncItemProgress: (
    itemId: string,
    currentTime: number,
    duration: number,
    isFinished = false
  ) =>
    jsonFetch<{ ok: boolean; isFinished: boolean }>(
      `/api/items/${encodeURIComponent(itemId)}/progress`,
      {
        method: 'POST',
        body: JSON.stringify({ currentTime, duration, isFinished }),
      }
    ),
  sync: (payload: SyncReconcileRequest) =>
    jsonFetch<SyncReconcileResponse>('/api/sync', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  getPreferences: () =>
    jsonFetch<{ preferences: UserPreferences }>('/api/preferences'),
  updatePreferences: (patch: UserPreferencesPatch) =>
    jsonFetch<{ preferences: UserPreferences }>('/api/preferences', {
      method: 'PUT',
      body: JSON.stringify(patch),
    }),
  getBookSettings: () =>
    jsonFetch<{ bookSpeeds?: Record<string, number> }>('/api/book-settings'),
  setBookSpeed: (itemId: string, speed: number | null) =>
    jsonFetch<{ libraryItemId: string; speed: number | null; updatedAt: number; bookSpeeds?: Record<string, number> }>(
      `/api/book-settings/${encodeURIComponent(itemId)}`,
      {
        method: 'PUT',
        body: JSON.stringify({ speed }),
      }
    ),
  markFinished: (itemId: string) =>
    jsonFetch<{ ok: boolean; isFinished: boolean }>(
      `/api/items/${encodeURIComponent(itemId)}/progress/finish`,
      { method: 'POST' }
    ),
  resetProgress: (itemId: string) =>
    jsonFetch<{ ok: boolean; isFinished: boolean }>(
      `/api/items/${encodeURIComponent(itemId)}/progress/reset`,
      { method: 'POST' }
    ),
  removeFromContinueListening: (itemId: string) =>
    jsonFetch<{ ok: boolean }>(
      `/api/items/${encodeURIComponent(itemId)}/progress/remove-from-continue-listening`,
      { method: 'POST' }
    ),
  listBookmarks: (itemId: string) =>
    jsonFetch<{ bookmarks: AudioBookmark[] }>(
      `/api/items/${encodeURIComponent(itemId)}/bookmarks`
    ),
  createBookmark: (itemId: string, title: string, time: number) =>
    jsonFetch<{ bookmark: AudioBookmark }>(
      `/api/items/${encodeURIComponent(itemId)}/bookmarks`,
      {
        method: 'POST',
        body: JSON.stringify({ title, time }),
      }
    ),
  renameBookmark: (itemId: string, time: number, title: string) =>
    jsonFetch<{ bookmark: AudioBookmark }>(
      `/api/items/${encodeURIComponent(itemId)}/bookmarks/${encodeURIComponent(String(time))}`,
      { method: 'PATCH', body: JSON.stringify({ title }) }
    ),
  deleteBookmark: (itemId: string, time: number) =>
    jsonFetch<{ ok: boolean }>(
      `/api/items/${encodeURIComponent(itemId)}/bookmarks/${encodeURIComponent(String(time))}`,
      { method: 'DELETE' }
    ),
  getBookNote: (bookId: string, signal?: AbortSignal) =>
    jsonFetch<{ note: BookNote | null }>(`/api/book-notes?bookId=${encodeURIComponent(bookId)}`, { signal }),
  saveBookNote: (bookId: string, text: string) =>
    jsonFetch<{ note: BookNote }>(`/api/book-notes?bookId=${encodeURIComponent(bookId)}`, {
      method: 'PUT', body: JSON.stringify({ text }),
    }),
  deleteBookNote: (bookId: string) =>
    jsonFetch<{ ok: boolean }>(`/api/book-notes?bookId=${encodeURIComponent(bookId)}`, { method: 'DELETE' }),
  getQueue: () => jsonFetch<PlayQueueState>('/api/queue'),
  addToQueue: (
    book: CatalogBook,
    edition?: Edition,
    source: PlayQueueSource = 'manual'
  ) =>
    jsonFetch<PlayQueueState>('/api/queue', {
      method: 'POST',
      body: JSON.stringify({ book, edition, source }),
    }),
  replaceQueue: (items: PlayQueueItem[], overridden = true) =>
    jsonFetch<PlayQueueState>('/api/queue', {
      method: 'PUT',
      body: JSON.stringify({ items, overridden }),
    }),
  removeFromQueue: (bookId: string, advance = false) =>
    jsonFetch<{ ok: boolean } & PlayQueueState>(
      `/api/queue/${encodeURIComponent(bookId)}${advance ? '?advance=true' : ''}`,
      { method: 'DELETE' }
    ),
  clearQueue: () =>
    jsonFetch<{ ok: boolean } & PlayQueueState>('/api/queue', {
      method: 'DELETE',
    }),
  getRatings: () =>
    jsonFetch<{ ratings: BookRating[] }>('/api/ratings'),
  setRating: (bookId: string, rating: number) =>
    jsonFetch<{ rating: BookRating }>(
      `/api/ratings/${encodeURIComponent(bookId)}`,
      {
        method: 'PUT',
        body: JSON.stringify({ rating }),
      }
    ),
  deleteRating: (bookId: string) =>
    jsonFetch<{ ok: boolean }>(
      `/api/ratings/${encodeURIComponent(bookId)}`,
      { method: 'DELETE' }
    ),
  listSeriesNotes: (seriesName?: string) => {
    const qs = seriesName ? `?series=${encodeURIComponent(seriesName)}` : '';
    return jsonFetch<{ notes: SeriesCharacterNote[] }>(`/api/series-notes${qs}`);
  },
  createSeriesNote: (input: {
    seriesName: string;
    name: string;
    role?: string;
    notes: string;
  }) =>
    jsonFetch<{ note: SeriesCharacterNote }>('/api/series-notes', {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  updateSeriesNote: (
    id: string,
    patch: { name?: string; role?: string; notes?: string }
  ) =>
    jsonFetch<{ note: SeriesCharacterNote }>(
      `/api/series-notes/${encodeURIComponent(id)}`,
      {
        method: 'PUT',
        body: JSON.stringify(patch),
      }
    ),
  deleteSeriesNote: (id: string) =>
    jsonFetch<{ ok: boolean }>(
      `/api/series-notes/${encodeURIComponent(id)}`,
      { method: 'DELETE' }
    ),
  exportBackup: () => jsonFetch<AudioStreamBackup>('/api/backup'),
  importBackup: (backup: AudioStreamBackup) =>
    jsonFetch<{
      ok: boolean;
      importedAt: number;
      preferences: UserPreferences;
      saved: SavedBook[];
      queue: PlayQueueState;
      ratings: BookRating[];
      notes: SeriesCharacterNote[];
      bookNotes?: BookNote[];
    }>('/api/backup/import', {
      method: 'POST',
      body: JSON.stringify(backup),
    }),
};

export function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return '0m';
  const hrs = Math.floor(seconds / 3600);
  const mins = Math.floor((seconds % 3600) / 60);
  if (hrs > 0) return `${hrs}h ${mins}m`;
  return `${mins}m`;
}

export function formatTimestamp(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '0:00';
  const total = Math.floor(seconds);
  const hrs = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  if (hrs > 0) {
    return `${hrs}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  return `${mins}:${String(secs).padStart(2, '0')}`;
}
