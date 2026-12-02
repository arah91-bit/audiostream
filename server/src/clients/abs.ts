import type {
  AudioBookmark,
  AuthSession,
  AuthSessionsResponse,
  AuthUser,
  LibraryItem,
  PlaybackSession,
} from '@audiostream/shared';
import { absAuthContext } from '../lib/auth-guard.js';

export interface AbsUserProgress {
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

export interface AbsRawItem {
  id: string;
  media?: {
    duration?: number;
    metadata?: {
      title?: string;
      subtitle?: string | null;
      authorName?: string;
      narratorName?: string | null;
      seriesName?: string | null;
      asin?: string | null;
    };
  };
}

export function mapAbsItem(
  raw: AbsRawItem,
  progressMap?: Map<string, AbsUserProgress>
): LibraryItem {
  const meta = raw.media?.metadata ?? {};
  const prog = progressMap?.get(raw.id) ?? null;
  return {
    id: raw.id,
    title: meta.title ?? 'Untitled',
    subtitle: meta.subtitle ?? null,
    authorName: meta.authorName ?? 'Unknown Author',
    narratorName: meta.narratorName ?? null,
    seriesName: meta.seriesName ?? null,
    duration: raw.media?.duration ?? 0,
    coverUrl: `/api/covers/${raw.id}`,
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
    const headers = new Headers(init.headers);
    if (!context || !session || headers.get('authorization') !== `Bearer ${session.absToken}`) {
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

  async getMeProgress(token: string): Promise<Map<string, AbsUserProgress>> {
    const res = await this.authorizedFetch(`${this.baseUrl}/api/me`, {
      headers: this.headers(token),
    });
    if (!res.ok) return new Map();
    const data = (await res.json()) as {
      mediaProgress?: AbsUserProgress[];
    };
    const map = new Map<string, AbsUserProgress>();
    for (const p of data.mediaProgress ?? []) {
      map.set(p.libraryItemId, p);
    }
    return map;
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
      continueListening: continueRaw.map((item) =>
        mapAbsItem(item, progressMap)
      ),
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
    itemId: string
  ): Promise<PlaybackSession> {
    const res = await this.authorizedFetch(`${this.baseUrl}/api/items/${itemId}/play`, {
      method: 'POST',
      headers: this.headers(token, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        deviceInfo: {
          clientName: 'AudioStream',
          deviceId: 'audiostream-pwa',
        },
        supportedMimeTypes: [
          'audio/mp4',
          'audio/mpeg',
          'audio/aac',
          'audio/flac',
          'audio/ogg',
          'audio/webm',
        ],
        mediaPlayer: 'html5',
      }),
    });
    if (!res.ok) {
      throw new Error(`ABS play failed (${res.status})`);
    }
    const data = (await res.json()) as {
      id: string;
      libraryItemId: string;
      duration: number;
      currentTime: number;
      mediaMetadata?: {
        title?: string;
        authorName?: string;
        narratorName?: string | null;
      };
      chapters?: { id: number; start: number; end: number; title: string }[];
      audioTracks?: {
        index: number;
        ino: string;
        startOffset: number;
        duration: number;
        mimeType: string;
      }[];
    };

    return {
      sessionId: data.id,
      libraryItemId: data.libraryItemId,
      title: data.mediaMetadata?.title ?? 'Audiobook',
      authorName: data.mediaMetadata?.authorName ?? 'Unknown Author',
      narratorName: data.mediaMetadata?.narratorName ?? null,
      coverUrl: `/api/covers/${data.libraryItemId}`,
      duration: data.duration ?? 0,
      currentTime: data.currentTime ?? 0,
      chapters: data.chapters ?? [],
      tracks: (data.audioTracks ?? []).map((t) => ({
        index: t.index,
        ino: t.ino,
        startOffset: t.startOffset,
        duration: t.duration,
        mimeType: t.mimeType,
        streamUrl: `/api/player/stream/${data.libraryItemId}/${t.ino}`,
      })),
    };
  }

  async syncSession(
    token: string,
    sessionId: string,
    currentTime: number,
    timeListened: number,
    duration: number
  ): Promise<void> {
    await this.authorizedFetch(`${this.baseUrl}/api/session/${sessionId}/sync`, {
      method: 'POST',
      headers: this.headers(token, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({ currentTime, timeListened, duration }),
    });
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

  async listBookmarks(token: string, itemId: string): Promise<AudioBookmark[]> {
    const res = await this.authorizedFetch(`${this.baseUrl}/api/me`, {
      headers: this.headers(token),
    });
    if (!res.ok) {
      throw new Error(`ABS list bookmarks failed (${res.status})`);
    }
    const data = (await res.json()) as {
      bookmarks?: AudioBookmark[];
    };
    return (data.bookmarks ?? [])
      .filter((b) => b.libraryItemId === itemId)
      .sort((a, b) => a.time - b.time);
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
