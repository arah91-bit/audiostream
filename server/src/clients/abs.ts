import { setTimeout as delay } from 'node:timers/promises';
import {
  isAudiobookshelfAdmin,
  parseSeriesLabel,
  type AudioBookmark,
  type AuthUser,
  type LibraryItem,
  type PlaybackSession,
} from '@audiostream/shared';
import { extractPartInfo, normalizeKey, stripReleaseNoise } from '../services/grouping.js';
import { fillChapterTitles } from './audnexus.js';

export interface AbsUserProgress {
  libraryItemId: string;
  currentTime: number;
  duration: number;
  progress: number;
  isFinished: boolean;
  hideFromContinueListening?: boolean;
  episodeId?: string | null;
  lastUpdate: number;
}

export interface AbsLoginResult {
  token: string;
  refreshToken?: string;
  user: AuthUser;
}

function parseLogin(data: { user: AuthUser & { token?: string; accessToken?: string; refreshToken?: string } }): AbsLoginResult {
  const { id, username, type, accessToken, token, refreshToken } = data.user;
  const credential = accessToken ?? token;
  if (!credential || !id) throw new Error('Invalid Audiobookshelf login response');
  return { token: credential, refreshToken, user: { id, username, type } };
}

export interface AbsProgressUpdate {
  lastUpdate?: number;
  isFinished?: boolean;
  currentTime?: number;
  duration?: number;
  progress?: number;
}

interface AbsSeries {
  id?: string;
  name?: string;
  sequence?: string | number | null;
}

export interface AbsRawMetadata {
  isbn?: string;
  title?: string;
  subtitle?: string | null;
  language?: string | null;
  description?: string | null;
  authorName?: string;
  authors?: { id?: string; name?: string }[];
  narratorName?: string | null;
  narrators?: string[];
  seriesName?: string | null;
  series?: AbsSeries | AbsSeries[];
  asin?: string | null;
  genres?: string[];
  publisher?: string | null;
  publishedYear?: string | null;
  publishedDate?: string | null;
}

export interface AbsRawItem {
  id: string;
  libraryId?: string;
  isMissing?: boolean;
  isInvalid?: boolean;
  path?: string;
  media?: {
    duration?: number;
    metadata?: AbsRawMetadata;
  };
}

interface AbsExpandedBook {
  id?: string;
  libraryId?: string;
  path?: string;
  isMissing?: boolean;
  isInvalid?: boolean;
  media?: {
    duration: number;
    metadata?: AbsRawMetadata;
    chapters?: PlaybackSession['chapters'];
    tracks?: {
      index: number;
      ino?: string;
      startOffset: number;
      duration: number;
      mimeType: string;
      metadata?: { path?: string; size?: number };
    }[];
    audioFiles?: { ino: string; metadata?: { path?: string }; metaTags?: { tagTitle?: string; tagArtist?: string } }[];
  };
  userMediaProgress?: { currentTime: number };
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

  // A series-filtered library listing returns the matching series as a single object.
  const entries = meta?.series ?? [];
  const structuredSeries = (Array.isArray(entries) ? entries : [entries])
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
    private readonly initialBaseUrl: string,
    private readonly initialLibraryId: string,
    private readonly settings?: () => Readonly<Record<string, string>>,
  ) {}

  private get baseUrl(): string {
    return this.settings?.().absUrl ?? this.initialBaseUrl;
  }

  private get libraryId(): string {
    return this.settings?.().absLibraryId ?? this.initialLibraryId;
  }

  private headers(token: string, extra?: Record<string, string>) {
    return {
      Authorization: `Bearer ${token}`,
      ...extra,
    };
  }

  async login(username: string, password: string): Promise<AbsLoginResult> {
    const res = await fetch(`${this.baseUrl}/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-return-tokens': 'true' },
      body: JSON.stringify({ username, password }),
    });
    if (!res.ok) {
      throw new Error(`ABS login failed (${res.status})`);
    }
    return parseLogin(await res.json());
  }

  async refreshSession(refreshToken: string): Promise<AbsLoginResult | null> {
    const response = await fetch(`${this.baseUrl}/auth/refresh`, {
      method: 'POST',
      headers: { 'x-refresh-token': refreshToken },
      signal: AbortSignal.timeout(5000),
    });
    if (response.status === 401 || response.status === 403) return null;
    if (!response.ok) throw new Error(`ABS session refresh failed (${response.status})`);
    return parseLogin(await response.json());
  }

  async sessionIsAdmin(token: string, userId: string): Promise<boolean> {
    const response = await fetch(`${this.baseUrl}/api/me`, {
      headers: this.headers(token),
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 401 || response.status === 403) return false;
      throw new Error(`ABS session verification failed (${response.status})`);
    }
    const user: AuthUser = await response.json();
    return user?.id === userId && isAudiobookshelfAdmin(user.type);
  }

  async sessionIsValid(token: string): Promise<boolean> {
    const response = await fetch(`${this.baseUrl}/api/me`, {
      headers: this.headers(token),
      signal: AbortSignal.timeout(5000),
    });
    await response.body?.cancel();
    if (response.status === 401 || response.status === 403) return false;
    if (!response.ok) throw new Error(`ABS session verification failed (${response.status})`);
    return true;
  }

  async logout(refreshToken: string): Promise<void> {
    await fetch(`${this.baseUrl}/logout`, {
      method: 'POST',
      headers: { 'x-refresh-token': refreshToken },
      signal: AbortSignal.timeout(3000),
    });
  }

  async getListeningSeconds(token: string): Promise<Map<string, number>> {
    type Session = {
      id: string; libraryItemId: string; mediaType: string; timeListening: number;
      startedAt?: number; updatedAt?: number;
    };
    const sessions = new Map<string, Session>();
    for (let page = 0; ; page++) {
      const response = await fetch(
        `${this.baseUrl}/api/me/listening-sessions?page=${page}&itemsPerPage=500`,
        { headers: this.headers(token) },
      );
      if (!response.ok) throw new Error(`Listening sessions unavailable (${response.status})`);
      const data = await response.json() as { sessions: Session[]; numPages: number };
      for (const session of data.sessions) {
        if (!session.id || !session.libraryItemId || session.mediaType !== 'book' ||
            !Number.isFinite(session.timeListening) || session.timeListening <= 0) continue;
        // Reports for the same session are cumulative, including page overlap.
        if (session.timeListening > (sessions.get(session.id)?.timeListening ?? 0)) {
          sessions.set(session.id, session);
        }
      }
      if (!data.sessions.length || page + 1 >= data.numPages || !Number.isFinite(data.numPages)) break;
    }
    const seconds = new Map<string, number>();
    let previousEnd = -Infinity;
    const ordered = [...sessions.values()].sort((a, b) =>
      (a.startedAt ?? 0) - (b.startedAt ?? 0) || b.timeListening - a.timeListening || a.id.localeCompare(b.id));
    for (const session of ordered) {
      const { startedAt, updatedAt } = session;
      let credit = session.timeListening;
      if (typeof startedAt === 'number' && typeof updatedAt === 'number' && updatedAt > startedAt) {
        // ABS reports elapsed playback within this wall-clock window, without pause boundaries.
        // Discount any shared window conservatively across devices and across books.
        const overlap = Math.max(0, Math.min(previousEnd, updatedAt) - startedAt) / 1000;
        credit = Math.max(0, Math.min(credit, (updatedAt - startedAt) / 1000) - overlap);
        previousEnd = Math.max(previousEnd, updatedAt);
      }
      seconds.set(session.libraryItemId, (seconds.get(session.libraryItemId) ?? 0) + credit);
    }
    return seconds;
  }

  async getMeProgress(token: string, requireSuccess = false): Promise<Map<string, AbsUserProgress>> {
    const res = await fetch(`${this.baseUrl}/api/me`, {
      headers: this.headers(token),
    });
    if (!res.ok && requireSuccess) throw new Error(`Listening progress unavailable (${res.status})`);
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

  private availableInLibrary(item: AbsRawItem): boolean {
    return (!item.libraryId || item.libraryId === this.libraryId) && !item.isMissing && !item.isInvalid;
  }

  async getHomeShelves(token: string): Promise<{
    continueListening: LibraryItem[];
    progress: Map<string, AbsUserProgress>;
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
    return {
      continueListening: continueRaw.filter((item) => this.availableInLibrary(item))
        .map((item) => mapAbsItem(item, progressMap)),
      progress: progressMap,
    };
  }

  async searchLibrary(
    token: string,
    query: string,
    { include }: { include?: 'author' | 'series' } = {},
  ): Promise<AbsRawItem[]> {
    const library = `${this.baseUrl}/api/libraries/${this.libraryId}`;
    const init = { headers: this.headers(token) };
    const res = await fetch(`${library}/search?q=${encodeURIComponent(query)}&limit=25`, init);
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      throw new Error(`Library search unavailable (${res.status})`);
    }
    const data = (await res.json()) as {
      book?: { libraryItem: AbsRawItem }[];
      series?: { series: AbsSeries }[];
      authors?: { id: string; name: string }[];
    };
    const books = (data.book ?? []).map(b => b.libraryItem).filter(Boolean);
    const key = normalizeKey(query);
    if (!include || !key) return books;

    if (include === 'author') {
      const authors = (data.authors ?? []).filter(a => normalizeKey(a.name) === key);
      const groups = await Promise.allSettled(authors.map(async author => {
        const response = await fetch(this.baseUrl + '/api/authors/' + encodeURIComponent(author.id) + '?include=items', init);
        if (!response.ok) return [];
        const { libraryItems = [] } = await response.json() as { libraryItems?: AbsRawItem[] };
        return libraryItems;
      }));
      const items = groups.flatMap(group => group.status === 'fulfilled' ? group.value : []);
      return [...new Map([...books, ...items].map(book => [book.id, book])).values()];
    }

    // Search embeds incomplete books without authors or positions. Fetch the
    // matching series in this listener's library to get the full metadata.
    const seriesIds = new Set((data.series ?? []).flatMap(({ series }) =>
      series?.id && normalizeKey(series.name ?? '') === key ? [series.id] : []
    ));
    if (!seriesIds.size) return books;
    const groups = await Promise.allSettled([...seriesIds].map(async id => {
      const filter = encodeURIComponent('series.' + Buffer.from(id).toString('base64'));
      const response = await fetch(`${library}/items?filter=${filter}&minified=1`, init);
      if (!response.ok) return [];
      const { results = [] } = await response.json() as { results?: AbsRawItem[] };
      return results;
    }));
    const belongs = (item: AbsRawItem) => normalizeAbsMetadata(item.media?.metadata).series
      .some(entry => normalizeKey(entry.title) === key);
    const unique = new Map(books.map(book => [book.id, book]));
    for (const group of groups) {
      if (group.status === 'rejected') continue;
      for (const item of group.value) {
        const existing = unique.get(item.id);
        if (belongs(item) && !(existing && belongs(existing))) unique.set(item.id, item);
      }
    }
    return [...unique.values()];
  }

  /**
   * Triggers a fast incremental Audiobookshelf scan (without `force=1`) so
   * newly imported folders are indexed without re-reading all existing books.
   */
  async triggerScan(token: string, signal?: AbortSignal): Promise<boolean> {
    try {
      const res = await fetch(
        `${this.baseUrl}/api/libraries/${this.libraryId}/scan`,
        {
          method: 'POST',
          headers: this.headers(token),
          signal,
        }
      );
      return res.ok;
    } catch {
      return false;
    }
  }

  /**
   * Looks up a newly imported library item by exact ASIN first, falling back
   * to normalized author and title while preserving any required part identity.
   */
  async findItemByAsinOrTitle(
    token: string,
    asin: string,
    title: string,
    authors: string[] = [],
    requirePartOne = false
  ): Promise<string | null> {
    const query = stripReleaseNoise(title) || title;
    const candidates = await this.searchLibrary(token, query).catch(() => []);
    const targetAsin = asin.trim().toUpperCase();
    const exact = (item: AbsRawItem) => normalizeAbsMetadata(item.media?.metadata).asin?.toUpperCase() === targetAsin;
    const titleHit = candidates.find(exact);
    if (titleHit) return titleHit.id;
    if (/^[A-Z0-9]{10}$/.test(targetAsin) && query.toUpperCase() !== targetAsin) {
      const hits = await this.searchLibrary(token, targetAsin).catch(() => []);
      const asinHit = hits.find(exact);
      if (asinHit) return asinHit.id;
    }

    const targetTitleKey = normalizeKey(stripReleaseNoise(title));
    const targetAuthorKeys = new Set(
      authors.map((a) => normalizeKey(a)).filter(Boolean)
    );
    if (!targetTitleKey || targetAuthorKeys.size === 0) {
      return null;
    }

    const targetPart = extractPartInfo(title);
    const targetPartNumber = requirePartOne ? 1 : targetPart?.partNumber;

    for (const item of candidates) {
      const norm = normalizeAbsMetadata(item.media?.metadata);
      if (norm.asin && targetAsin && norm.asin.toUpperCase() !== targetAsin) continue;
      const itemPart = extractPartInfo(norm.title);
      if (itemPart?.partNumber !== targetPartNumber) continue;
      if (targetPart && itemPart?.totalParts !== targetPart.totalParts) continue;
      const itemTitleKey = normalizeKey(stripReleaseNoise(norm.title));
      if (itemTitleKey !== targetTitleKey) continue;
      if (norm.authors.some((a) => targetAuthorKeys.has(normalizeKey(a)))) {
        return item.id;
      }
    }

    return null;
  }

  async getLibrary(token: string, libraryId: string, signal?: AbortSignal): Promise<{
    id: string;
    mediaType: string;
    folders: { path?: string; fullPath?: string }[];
  }> {
    const res = await fetch(`${this.baseUrl}/api/libraries/${encodeURIComponent(libraryId)}`, {
      headers: this.headers(token),
      signal,
    });
    if (!res.ok) throw new Error(`ABS library fetch failed (${res.status})`);
    const payload = await res.json();
    return payload.library ?? payload;
  }

  async getLibraryItems(token: string, pageSize = 500, signal?: AbortSignal, requireSuccess = false): Promise<AbsRawItem[]> {
    const items = new Map<string, AbsRawItem>();
    for (let page = 0; ; page += 1) {
      const res = await fetch(
        `${this.baseUrl}/api/libraries/${this.libraryId}/items?limit=${pageSize}&page=${page}`,
        { headers: this.headers(token), signal }
      );
      if (!res.ok && requireSuccess) throw new Error(`Library items unavailable (${res.status})`);
      if (!res.ok) return [...items.values()];
      const { results = [], total } = (await res.json()) as {
        results?: AbsRawItem[];
        total?: number;
      };
      const previousSize = items.size;
      for (const item of results) items.set(item.id, item);
      if (!pageSize || items.size === previousSize ||
          (total === undefined ? results.length < pageSize : items.size >= total)) {
        return [...items.values()];
      }
    }
  }

  async getItem(
    token: string, itemId: string, progress?: Map<string, AbsUserProgress>, { libraryOnly = false } = {},
  ): Promise<LibraryItem | null> {
    const [res, progressMap] = await Promise.all([
      fetch(`${this.baseUrl}/api/items/${itemId}?expanded=1`, {
        headers: this.headers(token),
      }),
      progress ?? this.getMeProgress(token),
    ]);
    if (!res.ok) return null;
    const raw = (await res.json()) as AbsRawItem;
    if (libraryOnly && !this.availableInLibrary(raw)) return null;
    return mapAbsItem(raw, progressMap);
  }

  async fetchAttachedEbook(token: string, itemId: string, title: string): Promise<Response | null> {
    const signal = AbortSignal.timeout(15_000);
    const itemUrl = `${this.baseUrl}/api/items/${encodeURIComponent(itemId)}`;
    const headers = this.headers(token);
    const res = await fetch(`${itemUrl}?expanded=1`, { headers, signal });
    if (!res.ok) {
      if (res.status === 404) return null;
      throw new Error('Could not inspect the Audiobookshelf item');
    }
    const item = await res.json() as {
      media?: { ebookFile?: { ino?: string; ebookFormat?: string } };
      libraryFiles?: { ino?: string; metadata?: { filename?: string } }[];
    };
    const file = item.media?.ebookFile;
    let ino = file?.ino && /^(epub|pdf)$/i.test(file.ebookFormat ?? '') ? file.ino : null;
    if (!ino) {
      const exact = (item.libraryFiles ?? []).flatMap((candidate) => {
        const parts = /^(.*)\.(epub|pdf)$/i.exec(candidate.metadata?.filename ?? '');
        return parts && candidate.ino && normalizeKey(parts[1]) === normalizeKey(title)
          ? [{ ino: candidate.ino, format: parts[2].toLowerCase() }] : [];
      });
      const epubs = exact.filter((candidate) => candidate.format === 'epub');
      const preferred = epubs.length ? epubs : exact;
      // Supplementary PDFs may be workbooks or bonus material; require the work's title.
      if (preferred.length === 1) ino = preferred[0].ino;
    }
    if (!ino) return null;
    return fetch(`${itemUrl}/file/${encodeURIComponent(ino)}`, { headers, signal });
  }

  async getDownloadSession(token: string, itemId: string): Promise<PlaybackSession> {
    const { session, asin } = await this.getAudioManifest(token, itemId);
    session.chapters = await fillChapterTitles(this.settings?.(), asin, session.chapters, session.title, session.authorName);
    return session;
  }

  async getAudioManifest(token: string, itemId: string, signal?: AbortSignal) {
    const itemSegment = encodeURIComponent(itemId);
    const res = await fetch(`${this.baseUrl}/api/items/${itemSegment}?expanded=1&include=progress`, {
      headers: this.headers(token),
      signal,
    });
    if (!res.ok) throw new Error(`ABS item fetch failed (${res.status})`);

    const item = (await res.json()) as AbsExpandedBook;
    const { media, userMediaProgress } = item;
    if (item.isMissing || item.isInvalid) throw new Error('Audiobookshelf item is unavailable');
    if (!media || !Array.isArray(media.chapters)) {
      throw new Error('Audiobookshelf did not provide chapter information');
    }
    if (!Array.isArray(media.tracks) || media.tracks.length === 0) {
      throw new Error('Audiobookshelf did not provide audio tracks');
    }
    const norm = normalizeAbsMetadata(media.metadata);
    const tracks = media.tracks.map(({ index, ino: trackIno, startOffset, duration, mimeType, metadata }) => {
      // Older Audiobookshelf versions expose the inode only on the matching audio file.
      const path = metadata?.path;
      const ino = trackIno || (path && media.audioFiles?.find((file) => file.metadata?.path === path)?.ino);
      if (!ino) throw new Error('Audiobookshelf did not provide the audio track file identifier');
      return {
        index,
        ino,
        startOffset,
        duration,
        mimeType,
        streamUrl: `/api/player/stream/${itemSegment}/${encodeURIComponent(ino)}`,
      };
    });

    const session: PlaybackSession = {
      sessionId: `offline-${itemId}`,
      libraryItemId: itemId,
      title: media.metadata?.title?.trim() || 'Audiobook',
      authorName: norm.authorName,
      authors: norm.authors,
      narratorName: norm.narratorName,
      seriesName: norm.seriesName,
      series: norm.series,
      coverUrl: `/api/covers/${itemSegment}`,
      duration: media.duration,
      currentTime: userMediaProgress?.currentTime ?? 0,
      chapters: media.chapters,
      tracks,
    };
    return {
      id: item.id, libraryId: item.libraryId, path: item.path, asin: norm.asin, narrators: norm.narrators, session,
      ...(norm.publisher && { publisher: norm.publisher }),
      ...(media.audioFiles && { trackArtists: tracks.map(t => media.audioFiles?.find(f => f.ino === t.ino)?.metaTags?.tagArtist),
        trackTitle: media.audioFiles.find(file => file.ino === tracks[0].ino)?.metaTags?.tagTitle }),
      language: media.metadata?.language, trackSizes: media.tracks.map(track => track.metadata?.size),
      trackPaths: media.tracks.map((track) => track.metadata?.path),
    };
  }

  async startPlayback(
    token: string,
    itemId: string,
    supportedMimeTypes = ['audio/mp4', 'audio/mpeg', 'audio/aac', 'audio/flac', 'audio/ogg', 'audio/webm'],
  ): Promise<PlaybackSession> {
    const res = await fetch(`${this.baseUrl}/api/items/${encodeURIComponent(itemId)}/play`, {
      method: 'POST',
      headers: this.headers(token, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        deviceInfo: {
          clientName: 'AudioStream',
          deviceId: 'audiostream-pwa',
        },
        supportedMimeTypes,
        mediaPlayer: 'html5',
      }),
    });
    if (!res.ok) {
      throw new Error(`ABS play failed (${res.status})`);
    }
    const data = (await res.json()) as {
      id: string;
      playMethod?: number;
      libraryItemId: string;
      duration: number;
      currentTime: number;
      displayTitle?: string;
      displayAuthor?: string;
      mediaMetadata?: AbsRawMetadata;
      chapters?: PlaybackSession['chapters'];
      audioTracks?: {
        index: number;
        ino?: string;
        contentUrl?: string;
        startOffset: number;
        duration: number;
        mimeType: string;
      }[];
    };

    const norm = normalizeAbsMetadata(data.mediaMetadata, data.displayAuthor);

    // ABS PlayMethod.TRANSCODE returns one HLS track on the playback session's timeline.
    const transcoded = data.playMethod === 2;
    if (transcoded && (
      !/^[a-zA-Z0-9_-]+$/.test(data.id) ||
      data.audioTracks?.length !== 1 ||
      data.audioTracks[0].contentUrl !== `/hls/${data.id}/output.m3u8`
    )) {
      throw new Error('ABS returned an invalid transcode playlist');
    }

    return {
      sessionId: data.id,
      ...(transcoded ? { playbackMethod: 'hls' } : {}),
      libraryItemId: data.libraryItemId,
      title: data.mediaMetadata?.title?.trim() || data.displayTitle?.trim() || 'Audiobook',
      authorName: norm.authorName,
      authors: norm.authors,
      narratorName: norm.narratorName,
      seriesName: norm.seriesName,
      series: norm.series,
      coverUrl: `/api/covers/${data.libraryItemId}`,
      duration: data.duration ?? 0,
      currentTime: data.currentTime ?? 0,
      chapters: await fillChapterTitles(this.settings?.(), norm.asin, Array.isArray(data.chapters) ? data.chapters : [], norm.title || data.displayTitle, norm.authorName),
      tracks: (data.audioTracks ?? []).map((t) => ({
        index: t.index,
        ino: transcoded ? data.id : t.ino ?? '',
        startOffset: t.startOffset,
        duration: t.duration,
        mimeType: t.mimeType,
        streamUrl: transcoded
          ? `/hls/${data.id}/output.m3u8`
          : `/api/player/stream/${encodeURIComponent(data.libraryItemId)}/${encodeURIComponent(t.ino ?? '')}`,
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
    const res = await fetch(`${this.baseUrl}/api/session/${encodeURIComponent(sessionId)}/sync`, {
      method: 'POST',
      headers: this.headers(token, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({ currentTime, timeListened, duration }),
    });
    if (!res.ok) throw new Error(`ABS session sync failed (${res.status})`);
  }

  async closeSession(
    token: string,
    sessionId: string,
    checkpoint?: { currentTime: number; timeListened: number; duration: number }
  ): Promise<boolean> {
    const res = await fetch(`${this.baseUrl}/api/session/${encodeURIComponent(sessionId)}/close`, {
      method: 'POST',
      headers: this.headers(token, { 'Content-Type': 'application/json' }),
      body: JSON.stringify(checkpoint ?? {}),
    });
    if (res.status === 404) return false;
    if (!res.ok) {
      throw new Error(`ABS session close failed (${res.status})`);
    }
    return true;
  }

  async fetchHlsFile(
    token: string, sessionId: string, file: string, signal: AbortSignal, range?: string,
  ): Promise<Response> {
    const url = `${this.baseUrl}/hls/${encodeURIComponent(sessionId)}/${encodeURIComponent(file)}`;
    const headers = this.headers(token, {
      'Accept-Encoding': 'identity',
      ...(range && { Range: range }),
    });
    // ABS can publish the playlist before FFmpeg has produced the requested segment.
    const retries = file.endsWith('.ts') ? 8 : 0;
    for (let attempt = 0; ; attempt++) {
      const response = await fetch(url, { headers, redirect: 'manual', signal });
      if (response.status !== 404 || attempt === retries) return response;
      await response.body?.cancel();
      await delay(200, undefined, { signal });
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
    rangeHeader?: string,
    ifRangeHeader?: string,
    signal?: AbortSignal,
  ): Promise<Response> {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`,
    };
    if (rangeHeader) {
      headers.Range = rangeHeader;
      if (ifRangeHeader) headers['If-Range'] = ifRangeHeader;
    }
    return fetch(`${this.baseUrl}/api/items/${encodeURIComponent(itemId)}/file/${encodeURIComponent(ino)}`, {
      headers,
      signal,
    });
  }

  async getItemProgress(token: string, itemId: string, signal?: AbortSignal): Promise<AbsUserProgress | null> {
    const res = await fetch(
      `${this.baseUrl}/api/me/progress/${encodeURIComponent(itemId)}`,
      { headers: this.headers(token), signal }
    );
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`ABS progress fetch failed (${res.status})`);
    return (await res.json()) as AbsUserProgress;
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
