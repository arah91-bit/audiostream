import {
  HLS_MIME_TYPE,
  isAtPlaybackEnd,
  parseSeriesLabel,
  sortChaptersNaturally,
  type AudioBookmark,
  type AudioTrack,
  type AuthSession,
  type AuthSessionsResponse,
  type AuthUser,
  type Chapter,
  type LibraryItem,
  type ListeningSessionsPage,
  type ListeningStats,
  type PlaybackSession,
  type YearListeningStats,
} from '@audiostream/shared';
import { absAuthContext } from '../lib/auth-guard.js';
import { normalizeKey, stripReleaseNoise } from '../services/grouping.js';

export interface AbsUserProgress {
  episodeId?: string | null;
  finishedAt?: number | null;
  hideFromContinueListening?: boolean;
  libraryItemId: string;
  currentTime: number;
  duration: number;
  progress: number;
  isFinished: boolean;
  lastUpdate: number;
}

export class AbsHttpError extends Error {
  constructor(readonly status: number) {
    super(`Audiobookshelf request failed (${status})`);
  }
}

const AUTH_TIMEOUT_MS = 5000;

export interface AbsLoginResult {
  token: string;
  refreshToken?: string;
  user: AuthUser;
}

export interface AbsProgressUpdate {
  isFinished?: boolean;
  currentTime?: number;
  duration?: number;
  progress?: number;
}

export interface AbsRawMetadata {
  title?: string;
  subtitle?: string | null;
  description?: string | null;
  authorName?: string;
  authors?: { id?: string; name?: string }[];
  narratorName?: string | null;
  narrators?: string[];
  seriesName?: string | null;
  series?: { id?: string; name?: string; sequence?: string | number | null }[];
  asin?: string | null;
  genres?: string[];
  publisher?: string | null;
  publishedYear?: string | null;
  publishedDate?: string | null;
}

export interface AbsRawItem {
  id: string;
  media?: {
    duration?: number;
    metadata?: AbsRawMetadata;
    chapters?: Chapter[];
    tracks?: AbsAudioTrack[];
  };
}

export interface NormalizedAbsMetadata {
  title: string;
  subtitle: string | null;
  authors: string[];
  authorName: string;
  narrators: string[];
  narratorName: string | null;
  series: { title: string; seq: string | null }[];
  seriesName: string | null;
  asin: string | null;
  genres: string[];
  publisher: string | null;
  releaseDate: string | null;
}

/**
 * Normalizes Audiobookshelf metadata across endpoints that return either flattened strings
 * (`/personalized`, `/items`) or structured arrays (`/play`, `/items/:id?expanded=1`, `/search`).
 */
export function normalizeAbsMetadata(
  meta?: AbsRawMetadata,
  fallbackDisplayAuthor?: string | null
): NormalizedAbsMetadata {
  const title = meta?.title?.trim() || 'Untitled';
  const subtitle = meta?.subtitle?.trim() || null;

  const structuredAuthors = (meta?.authors ?? [])
    .map((a) => (typeof a?.name === 'string' ? a.name.trim() : ''))
    .filter(Boolean);
  const rawAuthorStr = meta?.authorName?.trim() || fallbackDisplayAuthor?.trim() || '';
  const authors =
    structuredAuthors.length > 0
      ? structuredAuthors
      : rawAuthorStr
        ? rawAuthorStr
            .split(',')
            .map((a) => a.trim())
            .filter(Boolean)
        : [];
  const authorName = authors.length > 0 ? authors.join(', ') : 'Unknown Author';

  const structuredNarrators = (meta?.narrators ?? [])
    .map((n) => (typeof n === 'string' ? n.trim() : ''))
    .filter(Boolean);
  const rawNarratorStr = meta?.narratorName?.trim() || '';
  const narrators =
    structuredNarrators.length > 0
      ? structuredNarrators
      : rawNarratorStr
        ? rawNarratorStr
            .split(',')
            .map((n) => n.trim())
            .filter(Boolean)
        : [];
  const narratorName = narrators.length > 0 ? narrators.join(', ') : null;

  const structuredSeries = (meta?.series ?? [])
    .filter((s) => typeof s?.name === 'string' && s.name.trim().length > 0)
    .map((s) => ({
      title: s.name!.trim(),
      seq:
        s.sequence != null && String(s.sequence).trim() !== ''
          ? String(s.sequence).trim()
          : null,
    }));
  const rawSeriesStr = meta?.seriesName?.trim() || '';
  const series =
    structuredSeries.length > 0
      ? structuredSeries
      : rawSeriesStr
        ? rawSeriesStr
            .split(',')
            .map((entry) => parseSeriesLabel(entry))
            .filter((s) => s.title.length > 0)
        : [];
  const seriesName =
    rawSeriesStr ||
    (series.length > 0
      ? series
          .map((s) => (s.seq ? `${s.title} #${s.seq}` : s.title))
          .join(', ')
      : null);

  return {
    title,
    subtitle,
    authors,
    authorName,
    narrators,
    narratorName,
    series,
    seriesName,
    asin: meta?.asin?.trim() || null,
    genres: (meta?.genres ?? [])
      .map((g) => (typeof g === 'string' ? g.trim() : ''))
      .filter(Boolean),
    publisher: meta?.publisher?.trim() || null,
    releaseDate:
      meta?.publishedDate?.trim() || meta?.publishedYear?.trim() || null,
  };
}

export function mapAbsItem(
  raw: AbsRawItem,
  progressMap?: Map<string, AbsUserProgress>
): LibraryItem {
  const meta = raw.media?.metadata;
  const norm = normalizeAbsMetadata(meta);
  const description = meta?.description?.trim() || null;
  const chapters = raw.media?.chapters;
  const tracks = raw.media?.tracks;
  const prog = progressMap?.get(raw.id) ?? null;
  return {
    id: raw.id,
    title: norm.title,
    subtitle: norm.subtitle,
    authorName: norm.authorName,
    narratorName: norm.narratorName,
    seriesName: norm.seriesName,
    duration: raw.media?.duration ?? 0,
    coverUrl: `/api/covers/${raw.id}`,
    ...(norm.genres.length > 0 ? { genres: norm.genres } : {}),
    ...(norm.publisher ? { publisher: norm.publisher } : {}),
    ...(norm.releaseDate ? { releaseDate: norm.releaseDate } : {}),
    ...(norm.asin ? { asin: norm.asin } : {}),
    ...(description ? { description } : {}),
    ...(chapters && chapters.length > 0 ? { chapters } : {}),
    ...(tracks && tracks.length > 0 ? { tracks: mapAudioTracks(raw.id, tracks) } : {}),
    progress: prog
      ? {
          currentTime: prog.currentTime,
          duration: prog.duration,
          progress: prog.progress,
          isFinished: prog.isFinished,
          lastUpdate: prog.lastUpdate,
        }
      : null,
  };
}

type AbsAudioTrack = Omit<AudioTrack, 'streamUrl' | 'sizeBytes'> & {
  contentUrl?: string;
  metadata?: { size?: number } | null;
};

interface PlaybackOptions {
  supportedMimeTypes?: string[];
  forceTranscode?: boolean;
}

function mapAudioTracks(itemId: string, tracks: AbsAudioTrack[]): AudioTrack[] {
  return tracks.map(({ index, ino, startOffset, duration, mimeType, metadata }) => ({
    index,
    ino,
    startOffset,
    duration,
    mimeType,
    sizeBytes: metadata?.size,
    streamUrl: `/api/player/stream/${encodeURIComponent(itemId)}/${encodeURIComponent(ino)}`,
  }));
}

export class AbsClient {
  constructor(
    private readonly baseUrl: string,
    private readonly libraryId: string
  ) {}

  private headers(token: string, extra?: Record<string, string>) {
    return {
      Authorization: `Bearer ${token}`,
      ...extra,
    };
  }

  async login(
    username: string,
    password: string,
    userAgent?: string
  ): Promise<AbsLoginResult> {
    const res = await fetch(`${this.baseUrl}/login`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-return-tokens': 'true',
        ...(userAgent ? { 'User-Agent': userAgent } : {}),
      },
      signal: AbortSignal.timeout(AUTH_TIMEOUT_MS),
      body: JSON.stringify({ username, password }),
    });
    if (!res.ok) {
      throw new AbsHttpError(res.status);
    }
    const data = (await res.json()) as {
      user: AuthUser & { token?: string; accessToken?: string; refreshToken?: string };
    };
    const { accessToken, refreshToken } = data.user;
    const token = accessToken && refreshToken ? accessToken : data.user.token;
    if (!token) throw new Error('Audiobookshelf did not return login credentials');
    return {
      token,
      refreshToken: accessToken && refreshToken ? refreshToken : undefined,
      user: {
        id: data.user.id,
        username: data.user.username,
        type: data.user.type,
      },
    };
  }

  private async refreshSession(refreshToken: string) {
    const res = await fetch(`${this.baseUrl}/auth/refresh`, {
      method: 'POST',
      headers: { 'x-refresh-token': refreshToken, 'x-return-tokens': 'true' },
      signal: AbortSignal.timeout(AUTH_TIMEOUT_MS),
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      throw new AbsHttpError(res.status);
    }
    const { user } = (await res.json()) as {
      user?: { accessToken?: string; refreshToken?: string };
    };
    if (!user?.accessToken || !user.refreshToken) {
      throw new Error('Audiobookshelf did not return refreshed credentials');
    }
    return { absToken: user.accessToken, absRefreshToken: user.refreshToken };
  }

  private async authorizedFetch(
    url: string,
    init: RequestInit
  ): Promise<Response> {
    const context = absAuthContext.getStore();
    const session = context?.session;
    if (!context || !session?.absRefreshToken) return fetch(url, init);

    const headers = new Headers(init.headers);
    if (headers.get('authorization') !== `Bearer ${session.absToken}`) {
      return fetch(url, init);
    }
    const current = context.latest(session);
    const applyCredentials = (credentials: typeof session) => {
      headers.set('authorization', `Bearer ${credentials.absToken}`);
      if (headers.has('x-refresh-token') && credentials.absRefreshToken) {
        headers.set('x-refresh-token', credentials.absRefreshToken);
      }
    };
    applyCredentials(current);
    const res = await fetch(url, { ...init, headers });
    if (res.status !== 401) return res;
    if (!current.absRefreshToken) {
      return res;
    }

    await res.body?.cancel().catch(() => {});
    let next;
    try {
      const refreshToken = current.absRefreshToken;
      await context.rotate(refreshToken, () => this.refreshSession(refreshToken));
      next = context.latest(current);
    } catch (error) {
      context.failure = error instanceof AbsHttpError && error.status === 401
        ? 'expired'
        : 'unavailable';
      throw error;
    }
    applyCredentials(next);
    const retry = await fetch(url, { ...init, headers });
    if (retry.status === 401) context.failure = 'expired';
    return retry;
  }

  async checkSession(token: string): Promise<void> {
    const res = await this.authorizedFetch(`${this.baseUrl}/api/me`, {
      headers: this.headers(token),
      signal: AbortSignal.timeout(AUTH_TIMEOUT_MS),
    });
    await res.body?.cancel().catch(() => {});
    if (!res.ok) {
      const context = absAuthContext.getStore();
      if (res.status === 401 && context?.session) context.failure = 'expired';
      throw new AbsHttpError(res.status);
    }
  }

  async listAuthSessions(token: string, refreshToken: string): Promise<AuthSessionsResponse> {
    const sessions: AuthSession[] = [];
    let page = 0;
    let numPages = 1;
    while (page < numPages) {
      const res = await this.authorizedFetch(
        `${this.baseUrl}/api/me/sessions?page=${page}&itemsPerPage=50`,
        {
          headers: this.headers(token, { 'x-refresh-token': refreshToken }),
          signal: AbortSignal.timeout(AUTH_TIMEOUT_MS),
        }
      );
      if (!res.ok) {
        await res.body?.cancel().catch(() => {});
        if (res.status === 404) return { supported: false, sessions: [] };
        throw new AbsHttpError(res.status);
      }
      const data = (await res.json()) as {
        numPages?: number;
        sessions: Array<{
          id: string;
          deviceInfo?: { model?: string; osName?: string; browserName?: string } | null;
          userAgent?: string | null;
          ipAddress?: string | null;
          updatedAt?: number | null;
          current?: boolean;
        }>;
      };
      for (const session of data.sessions) {
        const device = [
          session.deviceInfo?.model,
          session.deviceInfo?.osName,
          session.deviceInfo?.browserName,
        ].filter(Boolean).join(' · ');
        sessions.push({
          id: session.id,
          device: device || session.userAgent || 'Unknown device',
          ipAddress: session.ipAddress ?? null,
          updatedAt: session.updatedAt ?? null,
          current: session.current === true,
        });
      }
      numPages = data.numPages ?? 1;
      page++;
    }
    return { supported: true, sessions };
  }

  async revokeAuthSession(token: string, id: string): Promise<void> {
    const res = await this.authorizedFetch(
      `${this.baseUrl}/api/me/sessions/${encodeURIComponent(id)}`,
      {
        method: 'DELETE',
        headers: this.headers(token),
        signal: AbortSignal.timeout(AUTH_TIMEOUT_MS),
      }
    );
    await res.body?.cancel().catch(() => {});
    if (!res.ok && res.status !== 404) throw new AbsHttpError(res.status);
  }

  async logout(refreshToken: string, allDevices: boolean): Promise<void> {
    const res = await fetch(`${this.baseUrl}/logout${allDevices ? '?allDevices=1' : ''}`, {
      method: 'POST',
      headers: { 'x-refresh-token': refreshToken, 'x-return-tokens': 'true' },
      signal: AbortSignal.timeout(AUTH_TIMEOUT_MS),
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      throw new AbsHttpError(res.status);
    }
    if (!allDevices) {
      await res.body?.cancel().catch(() => {});
      return;
    }
    // Also close the current session if the upstream rotates it on all-device logout.
    const body = (await res.json().catch(() => null)) as {
      refreshToken?: string;
      user?: { refreshToken?: string };
    } | null;
    const rotated = body?.user?.refreshToken ?? body?.refreshToken ??
      res.headers.getSetCookie().find((cookie) => cookie.startsWith('refresh_token='))
        ?.match(/^refresh_token=([^;]+)/)?.[1];
    if (rotated) await this.logout(rotated, false);
  }

  private async fetchJson<T>(token: string, path: string, init?: RequestInit): Promise<T> {
    const res = await this.authorizedFetch(`${this.baseUrl}${path}`, {
      ...init,
      headers: this.headers(token, init?.body ? { 'Content-Type': 'application/json' } : undefined),
      signal: AbortSignal.timeout(AUTH_TIMEOUT_MS),
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      throw new AbsHttpError(res.status);
    }
    return (await res.json()) as T;
  }

  async getListeningStats(token: string): Promise<ListeningStats> {
    const [stats, mediaProgress] = await Promise.all([
      this.fetchJson<{
        totalTime: number;
        days: Record<string, number>;
        items: Record<string, { mediaMetadata?: AbsRawMetadata }>;
      }>(token, '/api/me/listening-stats'),
      this.getUserProgress(token),
    ]);
    const finishedBooks = mediaProgress.flatMap((progress) => {
      const { libraryItemId, episodeId, isFinished, finishedAt = null } = progress;
      if (!libraryItemId || episodeId || !isFinished) return [];
      return [{
        libraryItemId,
        title: stats.items[libraryItemId]?.mediaMetadata?.title ?? null,
        finishedAt,
      }];
    }).sort((a, b) => (b.finishedAt ?? 0) - (a.finishedAt ?? 0));

    const missingTitles = finishedBooks.filter((book) => !book.title);
    if (missingTitles.length > 0) {
      const libraryItems = await this.getItems(
        token, missingTitles.map((book) => book.libraryItemId)
      ).catch(() => []);
      const titles = new Map(libraryItems.map((item) => [item.id, item.media?.metadata?.title]));
      for (const book of missingTitles) {
        book.title = titles.get(book.libraryItemId) ?? null;
      }
    }

    return { totalTime: stats.totalTime, days: stats.days, finishedBooks };
  }

  getYearListeningStats(token: string, year: number): Promise<YearListeningStats> {
    return this.fetchJson(token, `/api/me/stats/year/${year}`);
  }

  getListeningSessions(token: string, page: number, itemId?: string): Promise<ListeningSessionsPage> {
    const path = itemId
      ? `/api/me/item/listening-sessions/${encodeURIComponent(itemId)}`
      : '/api/me/listening-sessions';
    return this.fetchJson(token, `${path}?page=${page}`);
  }

  async getMeProgress(token: string): Promise<Map<string, AbsUserProgress>> {
    const progress = await this.getUserProgress(token).catch((error) => {
      if (!(error instanceof AbsHttpError)) throw error;
      return [];
    });
    const map = new Map<string, AbsUserProgress>();
    for (const p of progress) {
      map.set(p.libraryItemId, p);
    }
    return map;
  }

  async getItemProgress(
    token: string,
    itemId: string
  ): Promise<AbsUserProgress | null> {
    const res = await this.authorizedFetch(
      `${this.baseUrl}/api/me/progress/${encodeURIComponent(itemId)}`,
      { headers: this.headers(token), signal: AbortSignal.timeout(AUTH_TIMEOUT_MS) }
    );
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      if (res.status === 404) return null;
      throw new AbsHttpError(res.status);
    }
    return (await res.json()) as AbsUserProgress;
  }

  async getHomeShelves(token: string): Promise<{
    continueListening: LibraryItem[];
    recentlyAdded: LibraryItem[];
  }> {
    const [shelvesRes, progressMap] = await Promise.all([
      this.authorizedFetch(`${this.baseUrl}/api/libraries/${this.libraryId}/personalized`, {
        headers: this.headers(token),
      }),
      this.getMeProgress(token),
    ]);

    if (!shelvesRes.ok) {
      throw new Error(`ABS personalized failed (${shelvesRes.status})`);
    }
    const shelves = (await shelvesRes.json()) as {
      id: string;
      entities?: AbsRawItem[];
    }[];

    const continueRaw =
      shelves.find((s) => s.id === 'continue-listening')?.entities ?? [];
    const recentRaw =
      shelves.find((s) => s.id === 'recently-added')?.entities ?? [];

    return {
      continueListening: continueRaw
        .filter((item) => {
          const prog = progressMap.get(item.id);
          return !prog?.isFinished && !prog?.hideFromContinueListening;
        })
        .map((item) => mapAbsItem(item, progressMap)),
      recentlyAdded: recentRaw.map((item) => mapAbsItem(item, progressMap)),
    };
  }

  async searchLibrary(token: string, query: string): Promise<AbsRawItem[]> {
    const res = await this.authorizedFetch(
      `${this.baseUrl}/api/libraries/${this.libraryId}/search?q=${encodeURIComponent(query)}&limit=25`,
      { headers: this.headers(token) }
    );
    if (!res.ok) return [];
    const data = (await res.json()) as {
      book?: { libraryItem: AbsRawItem }[];
    };
    return (data.book ?? []).map((b) => b.libraryItem).filter(Boolean);
  }

  /**
   * Triggers a fast incremental Audiobookshelf scan (without `force=1`) so
   * newly imported folders are indexed without re-reading all existing books.
   */
  async triggerScan(token: string): Promise<boolean> {
    try {
      const res = await this.authorizedFetch(
        `${this.baseUrl}/api/libraries/${this.libraryId}/scan`,
        {
          method: 'POST',
          headers: this.headers(token),
        }
      );
      return res.ok;
    } catch {
      return false;
    }
  }

  /**
   * Looks up a newly imported library item by exact ASIN first, falling back
   * to normalized `(primaryAuthor, baseTitle)` when an author is known.
   */
  async findItemByAsinOrTitle(
    token: string,
    asin: string,
    title: string,
    authors: string[] = []
  ): Promise<string | null> {
    const query = stripReleaseNoise(title) || title;
    const candidates = await this.searchLibrary(token, query).catch(() => []);
    if (candidates.length === 0) return null;

    const targetAsin = asin.trim().toUpperCase();
    for (const item of candidates) {
      const norm = normalizeAbsMetadata(item.media?.metadata);
      if (norm.asin && norm.asin.toUpperCase() === targetAsin) {
        return item.id;
      }
    }

    const targetTitleKey = normalizeKey(stripReleaseNoise(title));
    const targetAuthorKeys = new Set(
      authors.map((a) => normalizeKey(a)).filter(Boolean)
    );
    if (!targetTitleKey || targetAuthorKeys.size === 0) {
      return null;
    }

    for (const item of candidates) {
      const norm = normalizeAbsMetadata(item.media?.metadata);
      const itemTitleKey = normalizeKey(stripReleaseNoise(norm.title));
      if (itemTitleKey !== targetTitleKey) continue;
      if (norm.authors.some((a) => targetAuthorKeys.has(normalizeKey(a)))) {
        return item.id;
      }
    }

    return null;
  }

  async getLibraryItems(token: string, limit = 500): Promise<AbsRawItem[]> {
    const res = await this.authorizedFetch(
      `${this.baseUrl}/api/libraries/${this.libraryId}/items?limit=${limit}`,
      { headers: this.headers(token) }
    );
    if (!res.ok) return [];
    const data = (await res.json()) as {
      results?: AbsRawItem[];
    };
    return data.results ?? [];
  }

  async getItems(token: string, libraryItemIds: string[]): Promise<AbsRawItem[]> {
    const { libraryItems } = await this.fetchJson<{ libraryItems: AbsRawItem[] }>(
      token, '/api/items/batch/get', {
        method: 'POST',
        body: JSON.stringify({ libraryItemIds }),
      }
    );
    return libraryItems;
  }

  async getItem(token: string, itemId: string): Promise<LibraryItem | null> {
    const [res, progressMap] = await Promise.all([
      this.authorizedFetch(`${this.baseUrl}/api/items/${itemId}?expanded=1`, {
        headers: this.headers(token),
      }),
      this.getMeProgress(token),
    ]);
    if (!res.ok) return null;
    const raw = (await res.json()) as AbsRawItem;
    return mapAbsItem(raw, progressMap);
  }

  async startPlayback(
    token: string,
    itemId: string,
    options: PlaybackOptions = {}
  ): Promise<PlaybackSession> {
    const res = await this.authorizedFetch(`${this.baseUrl}/api/items/${encodeURIComponent(itemId)}/play`, {
      method: 'POST',
      headers: this.headers(token, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        deviceInfo: {
          clientName: 'AudioStream',
          deviceId: 'audiostream-pwa',
        },
        forceTranscode: options.forceTranscode,
        supportedMimeTypes: options.supportedMimeTypes ?? [
          'audio/mp4',
          'audio/mpeg',
          'audio/aac',
          'audio/flac',
          'audio/ogg',
          'audio/webm',
        ],
        mediaPlayer: 'html5',
      }),
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      throw new Error(`ABS play failed (${res.status})`);
    }
    const data = (await res.json()) as {
      id: string;
      libraryItemId: string;
      duration: number;
      currentTime: number;
      displayTitle?: string;
      displayAuthor?: string;
      mediaMetadata?: AbsRawMetadata;
      chapters?: { id: number; start: number; end: number; title: string }[];
      audioTracks?: AbsAudioTrack[];
    };

    const tracks = data.audioTracks ?? [];
    const isHls = tracks[0]?.mimeType === HLS_MIME_TYPE;
    const hlsPath = `/hls/${data.id}/output.m3u8`;
    if ((options.forceTranscode && !isHls) ||
      (isHls && (!/^[\w-]+$/.test(data.id) || tracks.length !== 1 || tracks[0].contentUrl !== hlsPath))) {
      await this.closeSession(token, data.id, {}).catch(() => {});
      throw new Error('ABS did not provide a playable HLS stream');
    }
    const duration = data.duration ?? 0;
    let currentTime = data.currentTime ?? 0;
    let positionUpdatedAt: number | undefined;
    if (currentTime > 0) {
      const atEnd = isAtPlaybackEnd(currentTime, duration);
      const progress = atEnd
        ? null
        : await this.getItemProgress(token, itemId).catch(() => null);
      positionUpdatedAt = progress?.lastUpdate;
      if (atEnd || progress?.isFinished) {
        await this.updateProgress(token, itemId, {
          isFinished: false,
          currentTime: 0,
          progress: 0,
        });
        currentTime = 0;
        positionUpdatedAt = Date.now();
      }
    }
    const norm = normalizeAbsMetadata(data.mediaMetadata, data.displayAuthor);

    return {
      sessionId: data.id,
      libraryItemId: data.libraryItemId,
      title: data.mediaMetadata?.title?.trim() || data.displayTitle?.trim() || 'Audiobook',
      authorName: norm.authorName,
      authors: norm.authors,
      narratorName: norm.narratorName,
      seriesName: norm.seriesName,
      series: norm.series,
      coverUrl: `/api/covers/${data.libraryItemId}`,
      duration,
      currentTime,
      positionUpdatedAt,
      chapters: sortChaptersNaturally(data.chapters ?? []),
      tracks: isHls ? [{
        index: 1,
        ino: data.id,
        startOffset: 0,
        duration,
        mimeType: HLS_MIME_TYPE,
        streamUrl: hlsPath,
      }] : mapAudioTracks(data.libraryItemId, tracks),
    };
  }

  async getDownloadManifest(token: string, itemId: string): Promise<PlaybackSession> {
    const res = await this.authorizedFetch(
      `${this.baseUrl}/api/items/${encodeURIComponent(itemId)}?expanded=1&include=progress`,
      { headers: this.headers(token) }
    );
    if (!res.ok) {
      throw new Error(`ABS item metadata failed (${res.status})`);
    }
    const data = (await res.json()) as AbsRawItem & {
      media?: {
        chapters?: PlaybackSession['chapters'];
        tracks?: AbsAudioTrack[];
      };
      userMediaProgress?: Pick<AbsUserProgress, 'currentTime' | 'isFinished' | 'lastUpdate'>;
    };
    const { title, authorName, authors, narratorName, seriesName, series } =
      normalizeAbsMetadata(data.media?.metadata);
    if (!data.media?.tracks?.length) {
      throw new Error('ABS item has no downloadable audio tracks');
    }
    return {
      sessionId: `offline-${data.id}`,
      libraryItemId: data.id,
      title,
      authorName,
      authors,
      narratorName,
      seriesName,
      series,
      coverUrl: `/api/covers/${encodeURIComponent(data.id)}`,
      duration: data.media.duration ?? 0,
      currentTime: data.userMediaProgress?.isFinished
        ? 0
        : (data.userMediaProgress?.currentTime ?? 0),
      positionUpdatedAt: data.userMediaProgress?.lastUpdate,
      chapters: sortChaptersNaturally(data.media.chapters ?? []),
      tracks: mapAudioTracks(data.id, data.media.tracks),
    };
  }

  async syncSession(
    token: string,
    sessionId: string,
    currentTime: number,
    timeListened: number,
    duration: number
  ): Promise<void> {
    await this.sendSessionProgress(token, sessionId, 'sync', {
      currentTime, timeListened, duration,
    });
  }

  async closeSession(
    token: string,
    sessionId: string,
    progress: { currentTime: number; timeListened: number; duration: number } | Record<string, never>
  ): Promise<void> {
    await this.sendSessionProgress(token, sessionId, 'close', progress);
  }

  private async sendSessionProgress(
    token: string,
    sessionId: string,
    action: 'sync' | 'close',
    progress: { currentTime: number; timeListened: number; duration: number } | Record<string, never>
  ): Promise<void> {
    const response = await this.authorizedFetch(
      `${this.baseUrl}/api/session/${encodeURIComponent(sessionId)}/${action}`,
      {
        method: 'POST',
        headers: this.headers(token, { 'Content-Type': 'application/json' }),
        body: JSON.stringify(progress),
      }
    );
    if (!response.ok) {
      if (response.status === 404) throw new AbsHttpError(404);
      throw new Error(`ABS session ${action} failed (${response.status})`);
    }
  }

  async fetchCover(token: string, itemId: string): Promise<Response> {
    return this.authorizedFetch(`${this.baseUrl}/api/items/${itemId}/cover?width=600`, {
      headers: this.headers(token),
    });
  }

  async fetchAudioStream(
    token: string,
    itemId: string,
    ino: string,
    rangeHeader?: string
  ): Promise<Response> {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`,
    };
    if (rangeHeader) {
      headers.Range = rangeHeader;
    }
    return this.authorizedFetch(`${this.baseUrl}/api/items/${itemId}/file/${ino}`, {
      headers,
    });
  }

  fetchHlsFile(token: string, sessionId: string, file: string, range: string | undefined, signal: AbortSignal) {
    return this.authorizedFetch(`${this.baseUrl}/hls/${encodeURIComponent(sessionId)}/${encodeURIComponent(file)}`, {
      headers: this.headers(token, { 'Accept-Encoding': 'identity', ...(range ? { Range: range } : {}) }),
      signal,
    });
  }

  async removeFromContinueListening(
    token: string,
    itemId: string
  ): Promise<void> {
    const res = await this.authorizedFetch(
      `${this.baseUrl}/api/me/progress/${encodeURIComponent(itemId)}/remove-from-continue-listening`,
      {
        method: 'GET',
        headers: this.headers(token),
        signal: AbortSignal.timeout(AUTH_TIMEOUT_MS),
      }
    );
    await res.body?.cancel().catch(() => {});
    if (!res.ok) {
      throw new AbsHttpError(res.status);
    }
  }

  async updateProgress(
    token: string,
    itemId: string,
    update: AbsProgressUpdate
  ): Promise<void> {
    const res = await this.authorizedFetch(
      `${this.baseUrl}/api/me/progress/${encodeURIComponent(itemId)}`,
      {
        method: 'PATCH',
        headers: this.headers(token, { 'Content-Type': 'application/json' }),
        body: JSON.stringify(update),
      }
    );
    if (!res.ok) {
      throw new Error(`ABS progress update failed (${res.status})`);
    }
  }

  async updateProgressBatch(
    token: string,
    items: (AbsProgressUpdate & { libraryItemId: string })[]
  ): Promise<void> {
    const res = await this.authorizedFetch(`${this.baseUrl}/api/me/progress/batch/update`, {
      method: 'PATCH',
      headers: this.headers(token, { 'Content-Type': 'application/json' }),
      body: JSON.stringify(items),
      signal: AbortSignal.timeout(AUTH_TIMEOUT_MS),
    });
    await res.body?.cancel().catch(() => {});
    if (!res.ok) throw new AbsHttpError(res.status);
  }

  async listBookmarks(token: string, itemId: string): Promise<AudioBookmark[]> {
    const data = await this.fetchUserData<{ bookmarks?: AudioBookmark[] }>(
      token, `/api/me/bookmarks/${encodeURIComponent(itemId)}`
    );
    return (data.bookmarks ?? [])
      .filter((b) => b.libraryItemId === itemId)
      .sort((a, b) => a.time - b.time);
  }

  private async getUserProgress(token: string): Promise<AbsUserProgress[]> {
    const { mediaProgress } = await this.fetchUserData<{ mediaProgress?: AbsUserProgress[] }>(
      token, '/api/me/progress'
    );
    return mediaProgress ?? [];
  }

  private async fetchUserData<T>(token: string, path: string): Promise<T> {
    try {
      return await this.fetchJson<T>(token, path);
    } catch (error) {
      if (!(error instanceof AbsHttpError) || ![404, 405, 501].includes(error.status)) throw error;
      return this.fetchJson<T>(token, '/api/me');
    }
  }

  async createBookmark(
    token: string,
    itemId: string,
    title: string,
    time: number
  ): Promise<AudioBookmark> {
    const res = await this.authorizedFetch(
      `${this.baseUrl}/api/me/item/${encodeURIComponent(itemId)}/bookmark`,
      {
        method: 'POST',
        headers: this.headers(token, { 'Content-Type': 'application/json' }),
        body: JSON.stringify({ title, time }),
      }
    );
    if (!res.ok) {
      throw new Error(`ABS create bookmark failed (${res.status})`);
    }
    return (await res.json()) as AudioBookmark;
  }

  async renameBookmark(token: string, itemId: string, time: number, title: string): Promise<AudioBookmark> {
    const res = await this.authorizedFetch(
      `${this.baseUrl}/api/me/item/${encodeURIComponent(itemId)}/bookmark`,
      {
        method: 'PATCH',
        headers: this.headers(token, { 'Content-Type': 'application/json' }),
        body: JSON.stringify({ time, title }),
      }
    );
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      throw new AbsHttpError(res.status);
    }
    return (await res.json()) as AudioBookmark;
  }

  async deleteBookmark(
    token: string,
    itemId: string,
    time: number
  ): Promise<void> {
    const res = await this.authorizedFetch(
      `${this.baseUrl}/api/me/item/${encodeURIComponent(itemId)}/bookmark/${encodeURIComponent(String(time))}`,
      {
        method: 'DELETE',
        headers: this.headers(token),
      }
    );
    if (!res.ok) {
      throw new Error(`ABS delete bookmark failed (${res.status})`);
    }
  }
}
