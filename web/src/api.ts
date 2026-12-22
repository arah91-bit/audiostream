import { fetchForListener } from './androidListener';
import type {
  AudioBookmark,
  AuthorCatalogResponse,
  AuthUser,
  BrowseCategoryResponse,
  BrowseFeed,
  CatalogBook,
  CatalogSortOption,
  ConfigurationView,
  EbookChapter,
  ReadingProgress,
  ResumePoint,
  EbookFormat,
  EbookImport,
  Edition,
  GenreCatalogResponse,
  GrabJob,
  HomeFeed,
  NarratorCatalogResponse,
  OwnerEbookImport,
  PlaybackSession,
  PlayQueueItem,
  PlayQueueSource,
  PlayQueueState,
  PublisherCatalogResponse,
  SavedBook,
  SearchCatalogResponse,
  SeriesCatalogResponse,
  SyncReconcileRequest,
  SyncReconcileResponse,
  UserPreferences,
  UserPreferencesPatch,
} from '@audiostream/shared';

export const SESSION_EXPIRED_EVENT = 'audiostream:session-expired';

export interface ServerStatus {
  mode: 'standalone' | 'migration';
  rollout?: boolean;
  libraryReady: boolean;
  spokarr: boolean;
}

export interface OwnerUser {
  id: string;
  username: string;
  disabled: boolean;
  allowExplicit: boolean;
  canEditExplicit: boolean;
  historyUnavailable?: boolean;
  lastSeen: number | null;
  seconds: number;
  seconds30d: number;
  bookCount: number;
  books: { id: string; title: string; author: string; seconds: number; lastPlayed: number | null }[];
}

export interface OwnerAccount {
  id: string;
  username: string;
  status: 'active' | 'pending' | 'disabled';
  admin?: boolean;
}

export interface LibraryReport {
  path: string;
  itemCount: number;
  issues: string[];
}

export class ApiError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

export interface PlaybackProgressResponse {
  ok: boolean;
  isFinished?: boolean;
  applied?: boolean;
  changedAt?: number;
  position?: { currentTime: number; lastUpdate: number; isFinished: boolean };
}

function playbackRequest(payload: object, listenerId?: string): RequestInit {
  return {
    method: 'POST',
    body: JSON.stringify(payload),
    headers: listenerId ? { 'x-audiostream-listener': listenerId } : undefined,
  };
}

async function jsonFetch<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetchForListener(url, {
    ...init,
    credentials: 'include',
    headers: {
      ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
      ...(init?.headers ?? {}),
    },
  });
  if (!res.ok) {
    const err = (await res.json().catch(() => ({}))) as { error?: string };
    if (res.status === 401 && !url.startsWith('/api/auth/')) {
      window.dispatchEvent(new Event(SESSION_EXPIRED_EVENT));
    }
    throw new ApiError(err.error ?? `Request failed (${res.status})`, res.status);
  }
  return (await res.json()) as T;
}

export const api = {
  status: (signal: AbortSignal) => jsonFetch<ServerStatus>('/api/status', { signal }),
  ownerLibrary: (signal: AbortSignal) => jsonFetch<LibraryReport>('/api/owner/library', { signal }),
  scanLibrary: () => jsonFetch<LibraryReport>('/api/owner/library/scan', { method: 'POST' }),
  ownerUsers: (signal: AbortSignal) =>
    jsonFetch<{ users: OwnerUser[]; canCreate?: boolean; source: 'audiostream' | 'audiobookshelf' | 'both' }>(
      '/api/owner/users', { signal, cache: 'no-store' },
    ),
  createOwnerUser: (username: string, password: string, allowExplicit: boolean) =>
    jsonFetch<{ ok: true }>('/api/owner/users', {
      method: 'POST', body: JSON.stringify({ username, password, allowExplicit }),
    }),
  setUserExplicit: (id: string, allowExplicit: boolean) =>
    jsonFetch<{ allowExplicit: boolean }>(`/api/owner/users/${encodeURIComponent(id)}/explicit`, {
      method: 'PATCH', body: JSON.stringify({ allowExplicit }),
    }),
  ownerRollout: (signal: AbortSignal) => jsonFetch<{
    startedAt: number;
    reviewAt: number;
    sourceMatches: boolean;
    listeners: { username: string; restricted: boolean; disabled: boolean; devices: number; lastSeen: number | null }[];
  }>('/api/owner/rollout', { signal, cache: 'no-store' }),
  ownerAccounts: (signal?: AbortSignal) =>
    jsonFetch<{ accounts: OwnerAccount[] }>('/api/owner/accounts', { signal }),
  createAccount: (username: string) =>
    jsonFetch<{ code: string }>('/api/owner/accounts', { method: 'POST', body: JSON.stringify({ username }) }),
  issueRecoveryCode: (id: string) =>
    jsonFetch<{ code: string }>(`/api/owner/accounts/${encodeURIComponent(id)}/recovery`, { method: 'POST' }),
  version: (signal: AbortSignal) =>
    jsonFetch<{ version: string }>('/api/version', { signal }),
  ownerConfiguration: (signal: AbortSignal) =>
    jsonFetch<ConfigurationView>('/api/owner/configuration', { signal }),
  ownerEbooks: (signal: AbortSignal) =>
    jsonFetch<{ items: OwnerEbookImport[] }>('/api/owner/ebooks', { signal }),
  importOwnerEbook: ({ userId, bookId, updatedAt }: OwnerEbookImport, url: string) =>
    jsonFetch<{ format: EbookFormat }>('/api/owner/ebooks/import', {
      method: 'POST',
      body: JSON.stringify({ userId, bookId, updatedAt, url }),
    }),
  listOwnerAudiobookLibraries: (absUrl: string, absApiKey: string) =>
    jsonFetch<{ libraries: { id: string; name: string }[] }>('/api/owner/configuration/audiobookshelf/libraries', {
      method: 'POST',
      body: JSON.stringify({ absUrl, absApiKey }),
    }),
  updateOwnerConfiguration: (settings: Record<string, string>) =>
    jsonFetch<ConfigurationView>('/api/owner/configuration', {
      method: 'PATCH',
      body: JSON.stringify(settings),
    }),
  me: (signal?: AbortSignal) => jsonFetch<{ user: AuthUser }>('/api/auth/me', { signal }),
  authMode: (signal: AbortSignal) =>
    jsonFetch<{ standalone: boolean; claimable: boolean }>('/api/auth/mode', { signal }),
  claim: (listenerId: string, password: string, newPassword?: string) =>
    jsonFetch<{ user: AuthUser }>('/api/auth/claim', {
      method: 'POST',
      headers: { 'x-audiostream-listener': listenerId },
      body: JSON.stringify({ password, newPassword }),
    }),
  recover: (username: string, code: string, password: string) =>
    jsonFetch<{ user: AuthUser }>('/api/auth/recover', {
      method: 'POST',
      body: JSON.stringify({ username, code, password }),
    }),
  login: (username: string, password: string) =>
    jsonFetch<{ user: AuthUser }>('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ username, password }),
    }),
  logout: () =>
    jsonFetch<{ ok: boolean }>('/api/auth/logout', {
      method: 'POST',
      signal: AbortSignal.timeout(5000),
    }),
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
    return jsonFetch<SearchCatalogResponse>(`/api/search?${params.toString()}`, {
      signal: AbortSignal.timeout(20_000),
    });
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
  startGrab: (title: string, asins: string[], book?: CatalogBook) =>
    jsonFetch<{ job: GrabJob }>('/api/jobs/grab', {
      method: 'POST',
      body: JSON.stringify({ title, asins, ...(book ? { book } : {}) }),
    }),
  getJob: (jobId: string) =>
    jsonFetch<{ job: GrabJob }>(`/api/jobs/${encodeURIComponent(jobId)}`),
  ebooks: (signal?: AbortSignal) => jsonFetch<{ items: EbookImport[] }>('/api/ebooks', { signal }),
  startEbook: (book: CatalogBook, asin: string) =>
    jsonFetch<{ item: EbookImport }>('/api/ebooks', {
      method: 'POST',
      body: JSON.stringify({ book, asin }),
    }),
  retryEbook: (id: string) =>
    jsonFetch<{ item: EbookImport }>(`/api/ebooks/retry?id=${encodeURIComponent(id)}`, { method: 'POST' }),
  readingProgress: (id: string, revision: string, listener: string, point?: ResumePoint, signal?: AbortSignal) =>
    jsonFetch<ReadingProgress>(`/api/ebooks/progress?id=${encodeURIComponent(id)}&revision=${encodeURIComponent(revision)}`, {
      ...(point ? playbackRequest(point, listener) : { headers: { 'x-audiostream-listener': listener } }), signal,
    }),
  ebookChapters: (id: string, signal: AbortSignal) =>
    jsonFetch<{ chapters: EbookChapter[] }>(`/api/ebooks/chapters?id=${encodeURIComponent(id)}`, { signal }),
  getSaved: () => jsonFetch<{ items: SavedBook[] }>('/api/saved'),
  saveBook: (book: CatalogBook, queueOnRelease?: { asin: string; releaseAt: number }) =>
    jsonFetch<{ item: SavedBook }>('/api/saved', {
      method: 'POST',
      body: JSON.stringify({ book, queueOnRelease }),
    }),
  unsaveBook: (bookId: string) =>
    jsonFetch<{ ok: boolean; item: SavedBook | null }>(
      `/api/saved/${encodeURIComponent(bookId)}`,
      { method: 'DELETE' }
    ),
  dismissSavedGrab: (bookId: string, jobId: string) =>
    jsonFetch<{ ok: boolean }>(
      `/api/saved/${encodeURIComponent(bookId)}/imports/${encodeURIComponent(jobId)}`,
      { method: 'DELETE' }
    ),
  startPlay: (itemId: string, keepSaved = false, listenerId?: string, signal?: AbortSignal) =>
    jsonFetch<{ session: PlaybackSession }>(`/api/player/${encodeURIComponent(itemId)}/play`, {
      method: 'POST',
      signal,
      ...(listenerId ? { headers: { 'x-audiostream-listener': listenerId } } : {}),
      ...(keepSaved ? { body: JSON.stringify({ keepSaved }) } : {}),
    }),
  getDownloadSession: (itemId: string) =>
    jsonFetch<{ session: PlaybackSession }>(
      `/api/player/${encodeURIComponent(itemId)}/download-session`
    ),
  syncSession: (
    sessionId: string,
    currentTime: number,
    timeListened: number,
    duration: number,
    playback: { libraryItemId: string; changedAt: number; listenerId?: string; keepalive?: boolean; listening?: { changedAt:number; seconds:number }[] }
  ) =>
    jsonFetch<PlaybackProgressResponse>(
      `/api/player/session/${encodeURIComponent(sessionId)}/sync`,
      {
        ...playbackRequest({
          currentTime, timeListened, duration, listening: playback.listening,
          libraryItemId: playback.libraryItemId, changedAt: playback.changedAt,
        }, playback.listenerId),
        keepalive: playback.keepalive,
      }
    ),
  syncItemProgress: (
    itemId: string,
    currentTime: number,
    duration: number,
    changedAt: number,
    listenerId?: string,
    keepalive?: boolean,
    timeListened?: number,
    listening?: { changedAt:number; seconds:number }[],
  ) =>
    jsonFetch<PlaybackProgressResponse>(
      `/api/items/${encodeURIComponent(itemId)}/progress`,
      { ...playbackRequest({ currentTime, duration, changedAt, timeListened, listening }, listenerId), keepalive }
    ),
  sync: (payload: SyncReconcileRequest, listenerId?: string) =>
    jsonFetch<SyncReconcileResponse>('/api/sync', playbackRequest(payload, listenerId)),
  getPreferences: () =>
    jsonFetch<{ preferences: UserPreferences }>('/api/preferences'),
  updatePreferences: (patch: UserPreferencesPatch) =>
    jsonFetch<{ preferences: UserPreferences }>('/api/preferences', {
      method: 'PUT',
      body: JSON.stringify(patch),
    }),
  markFinished: (itemId: string, changedAt = Date.now(), listenerId?: string) =>
    jsonFetch<PlaybackProgressResponse>(
      `/api/items/${encodeURIComponent(itemId)}/progress/finish`,
      playbackRequest({ changedAt }, listenerId)
    ),
  resetProgress: (itemId: string, changedAt = Date.now(), listenerId?: string) =>
    jsonFetch<PlaybackProgressResponse>(
      `/api/items/${encodeURIComponent(itemId)}/progress/reset`,
      playbackRequest({ changedAt }, listenerId)
    ),
  listBookmarks: (itemId: string, listener?: string) =>
    jsonFetch<{ bookmarks: AudioBookmark[] }>(
      `/api/items/${encodeURIComponent(itemId)}/bookmarks`,
      { headers: listener ? { 'x-audiostream-listener': listener } : {} }
    ),
  createBookmark: (itemId: string, title: string, time: number, listener?: string) =>
    jsonFetch<{ bookmark: AudioBookmark }>(
      `/api/items/${encodeURIComponent(itemId)}/bookmarks`,
      {
        method: 'POST',
        headers: listener ? { 'x-audiostream-listener': listener } : {},
        body: JSON.stringify({ title, time }),
      }
    ),
  deleteBookmark: (itemId: string, time: number, listener?: string) =>
    jsonFetch<{ ok: boolean }>(
      `/api/items/${encodeURIComponent(itemId)}/bookmarks/${encodeURIComponent(String(time))}`,
      { method: 'DELETE', headers: listener ? { 'x-audiostream-listener': listener } : {} }
    ),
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
