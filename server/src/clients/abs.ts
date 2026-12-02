import type {
  AudioBookmark,
  AudioTrack,
  AuthUser,
  LibraryItem,
  PlaybackSession,
} from '@audiostream/shared';

export interface AbsUserProgress {
  libraryItemId: string;
  currentTime: number;
  duration: number;
  progress: number;
  isFinished: boolean;
  lastUpdate: number;
}

export interface AbsLoginResult {
  token: string;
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

type AbsAudioTrack = Omit<AudioTrack, 'streamUrl'>;

function mapAudioTracks(itemId: string, tracks: AbsAudioTrack[]): AudioTrack[] {
  return tracks.map(({ index, ino, startOffset, duration, mimeType }) => ({
    index,
    ino,
    startOffset,
    duration,
    mimeType,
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

  async login(username: string, password: string): Promise<AbsLoginResult> {
    const res = await fetch(`${this.baseUrl}/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password }),
    });
    if (!res.ok) {
      throw new Error(`ABS login failed (${res.status})`);
    }
    const data = (await res.json()) as {
      user: { id: string; username: string; type: string; token: string };
    };
    return {
      token: data.user.token,
      user: {
        id: data.user.id,
        username: data.user.username,
        type: data.user.type,
      },
    };
  }

  async getMeProgress(token: string): Promise<Map<string, AbsUserProgress>> {
    const res = await fetch(`${this.baseUrl}/api/me`, {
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
      fetch(`${this.baseUrl}/api/libraries/${this.libraryId}/personalized`, {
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
    const res = await fetch(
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
    const res = await fetch(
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
      fetch(`${this.baseUrl}/api/items/${itemId}?expanded=1`, {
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
    const res = await fetch(`${this.baseUrl}/api/items/${itemId}/play`, {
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
      audioTracks?: AbsAudioTrack[];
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
      tracks: mapAudioTracks(data.libraryItemId, data.audioTracks ?? []),
    };
  }

  async getDownloadManifest(token: string, itemId: string): Promise<PlaybackSession> {
    const res = await fetch(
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
      userMediaProgress?: Pick<AbsUserProgress, 'currentTime' | 'isFinished'>;
    };
    const { title, authorName, narratorName, coverUrl, duration } = mapAbsItem(data);
    if (!data.media?.tracks?.length) {
      throw new Error('ABS item has no downloadable audio tracks');
    }
    return {
      sessionId: `offline-${data.id}`,
      libraryItemId: data.id,
      title,
      authorName,
      narratorName,
      coverUrl,
      duration,
      currentTime: data.userMediaProgress?.isFinished
        ? 0
        : (data.userMediaProgress?.currentTime ?? 0),
      chapters: data.media.chapters ?? [],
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
    progress: { currentTime: number; timeListened: number; duration: number }
  ): Promise<void> {
    await this.sendSessionProgress(token, sessionId, 'close', progress);
  }

  private async sendSessionProgress(
    token: string,
    sessionId: string,
    action: 'sync' | 'close',
    progress: { currentTime: number; timeListened: number; duration: number }
  ): Promise<void> {
    const response = await fetch(
      `${this.baseUrl}/api/session/${encodeURIComponent(sessionId)}/${action}`,
      {
        method: 'POST',
        headers: this.headers(token, { 'Content-Type': 'application/json' }),
        body: JSON.stringify(progress),
      }
    );
    if (!response.ok) {
      throw new Error(`ABS session ${action} failed (${response.status})`);
    }
  }

  async fetchCover(token: string, itemId: string): Promise<Response> {
    return fetch(`${this.baseUrl}/api/items/${itemId}/cover?width=600`, {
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
    return fetch(`${this.baseUrl}/api/items/${itemId}/file/${ino}`, {
      headers,
    });
  }

  async updateProgress(
    token: string,
    itemId: string,
    update: AbsProgressUpdate
  ): Promise<void> {
    const res = await fetch(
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
    const res = await fetch(`${this.baseUrl}/api/me`, {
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
    const res = await fetch(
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
    const res = await fetch(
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
