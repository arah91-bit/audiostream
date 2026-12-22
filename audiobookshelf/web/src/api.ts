import { fetchForListener } from './androidListener';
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
  ConfigurationView,
  Edition,
  EbookChapter,
  EbookFormat,
  EbookImport,
  PassagePosition,
  PassageProjection,
  GenreCatalogResponse,
  GroupingBook,
  GroupingCorrection,
  GrabJob,
  HomeFeed,
  ItemProgressUpdate,
  LibraryItem,
  ListeningSessionsPage,
  ListeningStats,
  NarratorCatalogResponse,
  OwnerEbookImport,
  PlaybackSession,
  PlayQueueItem,
  PlayQueueSource,
  PlayQueueState,
  PublisherCatalogResponse,
  QualityProfiles,
  RecordingRequest,
  RecordingRequestInput,
  RecordingRequestRetry,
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

export const SESSION_EXPIRED_EVENT = 'audiostream:session-expired';
export const NETWORK_FAILURE_EVENT = 'audiostream:network-failure';
export const NETWORK_RECOVERED_EVENT = 'audiostream:network-recovered';
export const PLAYBACK_UNAVAILABLE = 'This audiobook could not be played. A compatible audio stream is unavailable.';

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

export async function checkHealth(signal?: AbortSignal): Promise<boolean> {
  try {
    const res = await fetchForListener('/api/health', {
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
    res = await fetchForListener(url, {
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
    if (res.status === 401 && !url.startsWith('/api/auth/')) {
      window.dispatchEvent(new Event(SESSION_EXPIRED_EVENT));
    }
    throw new ApiError(err.error ?? `Request failed (${res.status})`, res.status);
  }
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(NETWORK_RECOVERED_EVENT));
  return (await res.json()) as T;
}

interface OwnerGrab {
  id: string; title: string; status: string; message: string | null; updated: number;
}

export const api = {
  submitReport: (body: {title: string; recording: string; position?: number; message: string}) =>
    jsonFetch('/api/reports', { method: 'POST', body: JSON.stringify(body) }),
  ownerReports: (signal?: AbortSignal) => jsonFetch<{
    id: number; title: string; recording: string; position: number | null; message: string; version: string; created_at: number;
  }[]>('/api/owner/reports', {signal}),
  resolveReport: (id: number) => jsonFetch('/api/owner/reports/' + id, {method: 'PATCH'}),
  searchSources: (signal?:AbortSignal) => jsonFetch<{
    route:string; enabled:boolean; status:string; indexers:{id:number; name:string; protocol:string; enabled:boolean; priority:number}[]
  }[]>('/api/owner/search-sources',{signal}),
  enableSearchSource: (route:string,id:number,enabled:boolean) => jsonFetch('/api/owner/search-sources',{
    method:'PUT',body:JSON.stringify({route,id,enabled}),
  }),
  indexerPriorities: (signal?: AbortSignal) => jsonFetch<{ route: string; id: number; priority: number }[]>('/api/owner/indexer-priorities', { signal }),
  saveIndexerPriority: (route: string, id: number, priority: number) => jsonFetch('/api/owner/indexer-priorities', {
    method: 'PUT', body: JSON.stringify({ route, id, priority }),
  }),
  ownerActivity: (signal: AbortSignal) =>
    jsonFetch<{ stats: { listeners: number; books: number; seconds: number }; grabs: OwnerGrab[]; history: OwnerGrab[] }>('/api/owner/activity', { signal }),
  version: (signal: AbortSignal) =>
    jsonFetch<{ version: string }>('/api/version', { signal }),
  assignedProfiles: (signal?: AbortSignal) => jsonFetch<{
    id:string; title:string; language?:string; assignedAt:number; profile:QualityProfiles['profiles'][number];
  }[]>('/api/owner/assigned-profiles', {signal}),
  assignProfile: (id:string, profileId:string) => jsonFetch('/api/owner/assigned-profiles/' + encodeURIComponent(id), {
    method:'PUT', body: JSON.stringify({profileId}),
  }),
  ownerQualityProfiles: (signal: AbortSignal) =>
    jsonFetch<QualityProfiles>('/api/owner/quality-profiles', { signal }),
  updateOwnerQualityProfiles: (profiles: QualityProfiles) =>
    jsonFetch<QualityProfiles>('/api/owner/quality-profiles', {
      method: 'PUT',
      body: JSON.stringify(profiles),
    }),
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
  login: (username: string, password: string) =>
    jsonFetch<{ user: AuthUser }>('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ username, password }),
    }),
  logout: (allDevices = false) =>
    jsonFetch<{ ok: boolean }>(
      `/api/auth/logout${allDevices ? '?allDevices=1' : ''}`,
      { method: 'POST', signal: AbortSignal.timeout(5000) }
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
  upcoming: (signal: AbortSignal) => jsonFetch<{ items: CatalogBook[] }>('/api/home/upcoming', { signal }),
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
  search: (
    q: string,
    offset = 0,
    sort: CatalogSortOption = 'featured',
    scope?: 'library'
  ) => {
    const params = new URLSearchParams({ q });
    if (offset > 0) params.set('offset', String(offset));
    if (sort !== 'featured') params.set('sort', sort);
    if (scope) params.set('scope', scope);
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
  getItem: (itemId: string, signal?: AbortSignal) =>
    jsonFetch<{ item: LibraryItem }>(
      `/api/items/${encodeURIComponent(itemId)}`,
      { signal }
    ),
  startGrab: (title: string, asins: string[], book?: CatalogBook, source?: GrabJob['source'], play = true, allowLanguageFallback = false) =>
    jsonFetch<{ job: GrabJob; resolvedBook?: CatalogBook }>('/api/jobs/grab', {
      method: 'POST',
      body: JSON.stringify({ title, asins, allowLanguageFallback, ...(!play ? { play } : {}), ...(book ? { book } : {}), ...(source ? { source } : {}) }),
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
  requestRecording: (input: RecordingRequestInput) =>
    jsonFetch<{ request: RecordingRequest; item: SavedBook }>('/api/recording-requests', {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  searchGroupingBooks: (q: string, compare: string) =>
    jsonFetch<{ items: GroupingBook[]; libraryAvailable: boolean }>(
      `/api/owner/grouping?${new URLSearchParams(compare ? { q, compare } : { q })}`,
    ),
  correctBookGrouping: (correction: GroupingCorrection) =>
    jsonFetch<{ ok: true }>('/api/owner/grouping', {
      method: 'POST', body: JSON.stringify(correction),
    }),
  ownerRecordingRequests: (signal?: AbortSignal) =>
    jsonFetch<{ requests: RecordingRequest[] }>('/api/owner/recording-requests', { signal }),
  searchRequestLibrary: (q: string) =>
    jsonFetch<{ items: CatalogBook[] }>(`/api/owner/recording-requests/library?${new URLSearchParams({ q })}`),
  retryRecordingRequest: (id: string) =>
    jsonFetch<{ outcome: RecordingRequestRetry }>(`/api/owner/recording-requests/${encodeURIComponent(id)}/retry`, { method: 'POST' }),
  linkRecordingRequest: (id: string, libraryItemId: string) =>
    jsonFetch<{ ok: true }>(`/api/owner/recording-requests/${encodeURIComponent(id)}/link`, {
      method: 'POST', body: JSON.stringify({ libraryItemId }),
    }),
  dismissRecordingRequest: (id: string) =>
    jsonFetch<{ ok: true }>(`/api/owner/recording-requests/${encodeURIComponent(id)}/dismiss`, { method: 'POST' }),
  resendRecordingRequest: (id: string) =>
    jsonFetch<{ request: RecordingRequest }>(`/api/owner/recording-requests/${encodeURIComponent(id)}/resend`, {
      method: 'POST',
    }),
  ebooks: (signal?: AbortSignal) => jsonFetch<{ items: EbookImport[]; enabled?: boolean }>('/api/ebooks', { signal }),
  attachedEbook: (itemId: string, signal: AbortSignal) =>
    jsonFetch<{ item: EbookImport | null }>(`/api/ebooks/attached?itemId=${encodeURIComponent(itemId)}`, { signal }),
  startEbook: (book: CatalogBook, asin: string) =>
    jsonFetch<{ item: EbookImport }>('/api/ebooks', { method: 'POST', body: JSON.stringify({ book, asin }) }),
  retryEbook: (id: string) =>
    jsonFetch<{ item: EbookImport }>(`/api/ebooks/retry?id=${encodeURIComponent(id)}`, { method: 'POST' }),
  ebookChapters: (id: string, signal: AbortSignal) =>
    jsonFetch<{ chapters: EbookChapter[] }>(`/api/ebooks/chapters?id=${encodeURIComponent(id)}`, { signal }),
  offlinePassages: (id: string, revision: string) =>
    jsonFetch<{ anchors: import('@audiostream/shared').PassageAnchor[]; position: PassagePosition | null;
      itemId: string; duration: number; tracks: (string | number)[][] }>('/api/passages/resolve', {
      method: 'POST', body: JSON.stringify({ id, revision, target: 'text', offline: true }), signal: AbortSignal.timeout(8000),
    }),
  passageCheckpoint: (id: string, revision: string, position: PassagePosition, mirror = false, listenerId?: string) =>
    jsonFetch<{ position: PassagePosition; retryMirror?: boolean }>('/api/passages/checkpoint', {
      headers: listenerId ? { 'x-audiostream-listener': listenerId } : undefined,
      method: 'POST', body: JSON.stringify({ id, revision, position, mirror }), keepalive: true,
    }),
  resolvePassage: (id: string, revision: string, target: 'text' | 'audio', position?: PassagePosition, timeout = 16_000) =>
    jsonFetch<PassageProjection>('/api/passages/resolve', {
      method: 'POST', body: JSON.stringify({ id, revision, target, position }), signal: AbortSignal.timeout(timeout),
    }),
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
  claimReadyNotice: (bookId: string, jobId: string, started = false) =>
    jsonFetch<{ claimed: boolean }>(
      `/api/saved/${encodeURIComponent(bookId)}/imports/${encodeURIComponent(jobId)}/ready-notice`,
      { method: 'POST', body: JSON.stringify({ started }), keepalive: started },
    ),
  clearRecordingRequests: (requestIds: string[]) =>
    jsonFetch<{ ok: true }>('/api/saved/recording-requests/clear', { method: 'POST', body: JSON.stringify({ requestIds }) }),
  dismissSavedGrab: (bookId: string, jobId: string) =>
    jsonFetch<{ ok: boolean }>(
      `/api/saved/${encodeURIComponent(bookId)}/imports/${encodeURIComponent(jobId)}`,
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
  startPlay: (itemId: string, supportedMimeTypes?: string[], deferReadyAcknowledgement = false, signal?: AbortSignal, forceTranscode = false) =>
    jsonFetch<{ session: PlaybackSession }>(`/api/player/${encodeURIComponent(itemId)}/play`, {
      method: 'POST',
      signal,
      ...((supportedMimeTypes || deferReadyAcknowledgement || forceTranscode) && {
        body: JSON.stringify({ supportedMimeTypes, ...(forceTranscode && { forceTranscode }), ...(deferReadyAcknowledgement && { deferReadyAcknowledgement }) }),
      }),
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
    playback: { libraryItemId: string; changedAt: number; listenerId?: string; keepalive?: boolean; finishedLibraryItemId?: string }
  ) =>
    jsonFetch<PlaybackProgressResponse>(
      `/api/player/session/${encodeURIComponent(sessionId)}/sync`,
      {
        ...playbackRequest({
          currentTime, timeListened, duration,
          libraryItemId: playback.libraryItemId, changedAt: playback.changedAt, finishedLibraryItemId: playback.finishedLibraryItemId,
        }, playback.listenerId),
        keepalive: playback.keepalive,
      }
    ),
  closeSession: (
    sessionId: string,
    listenerId?: string,
    checkpoint?: { libraryItemId: string; currentTime: number; timeListened: number; duration: number; changedAt: number; finishedLibraryItemId?: string } | { preserveProgress: true }
  ) =>
    jsonFetch<PlaybackProgressResponse>(
      `/api/player/session/${encodeURIComponent(sessionId)}/close`,
      { ...playbackRequest(checkpoint ?? {}, listenerId), keepalive: true }
    ),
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
    changedAt: number,
    listenerId?: string,
    keepalive?: boolean,
  ) =>
    jsonFetch<PlaybackProgressResponse>(
      `/api/items/${encodeURIComponent(itemId)}/progress`,
      { ...playbackRequest({ currentTime, duration, changedAt }, listenerId), keepalive }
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
