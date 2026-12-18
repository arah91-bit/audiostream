export * from './passage-map.js';
export { catalogBookKey, normalizeKey, stripReleaseNoise } from './catalog-identity.js';

export interface AuthSession {
  id: string;
  device: string;
  ipAddress: string | null;
  updatedAt: number | null;
  current: boolean;
}

export interface AuthSessionsResponse {
  supported: boolean;
  sessions: AuthSession[];
}

export interface AuthUser {
  id: string;
  username: string;
  type: string;
}

export function isAudiobookshelfAdmin(type: string): boolean {
  return type === 'admin' || type === 'root';
}

export type CatalogRecordingSource =
  | { provider: 'audiobookdb'; workId: string; recordingId: string }
  | { provider: 'hardcover'; workId: string; recordingId: string }
  | { provider: 'librivox'; recordingId: string }
  | { provider: 'audnexus'; recordingId: string };

export function isWorkRecording(source?: CatalogRecordingSource): source is Extract<CatalogRecordingSource, { workId: string }> {
  return source?.provider === 'audiobookdb' || source?.provider === 'hardcover';
}

export const qualityRuleIds = ['graphicAudio', 'newest', 'bitrate', 'm4b'] as const;
export type QualityRuleId = (typeof qualityRuleIds)[number];

export const rankedAudioFormats = ['m4b','mp3','m4a','flac','ogg','opus','aac','wav','unknown'] as const;
export type RankedAudioFormat = typeof rankedAudioFormats[number];

export interface QualityProfile {
  formatPriorities?: Partial<Record<RankedAudioFormat, number>>;
  preferUnabridged?: boolean;
  productionPreference?: 'either' | 'standard' | 'dramatized';
  preferredBitrateKbps?: number;
  preferredLanguage?: string;
  languageRanks?: Record<string,number>;
  fallbackLanguage?: string;
  inferTitleLanguage?: boolean;
  preferredNarrator?: string;
  id: string;
  name: string;
  preferInstantPlayback: boolean;
  rules: { id: QualityRuleId; enabled: boolean }[];
}

export interface QualityProfiles {
  activeProfileId: string;
  profiles: QualityProfile[];
}

export interface Edition {
  /** Stable AudioStream recording identity. Older client data may omit this field. */
  id?: string;
  sources?: CatalogRecordingSource[];
  language?: string | null;
  /** Ordered ASINs (1 for standard editions, N for multi-part GraphicAudio splits). */
  asins: string[];
  /** Known part numbers in the same order as asins. */
  partNumbers?: number[];
  bitrateKbps?: number | null;
  audioFormat?: string | null;
  primaryAsin: string;
  title: string;
  narrators: string[];
  isGraphicAudio: boolean;
  isUnabridged: boolean;
  abridgmentKnown?: boolean;
  isUsaRegion: boolean;
  releaseDate: string | null;
  minutes: number | null;
  partCount: number;
  coverUrl: string | null;
  publisher?: string | null;
  /** Non-null if Part 1 (or the full edition) is already in Audiobookshelf. */
  libraryItemId: string | null;
}

export interface CatalogBook {
  /** Normalized grouping key: `${normalizedAuthor}::${normalizedTitle}` */
  id: string;
  title: string;
  subtitle: string | null;
  authors: string[];
  series: { title: string; seq: string | null }[];
  summary: string | null;
  coverUrl: string | null;
  publisher?: string | null;
  genres?: string[];
  rating?: number | null;
  /** True if at least one edition has a playable start in Audiobookshelf. */
  inLibrary: boolean;
  libraryItemId: string | null;
  /** Edition selected for the main Play action. */
  defaultEdition: Edition;
  /** All grouped editions in ranked order. */
  editions: Edition[];
  /** Optional ABS user listening progress / completion state when inLibrary. */
  progress?: LibraryItem['progress'];
}

export interface GroupingBook {
  id: string;
  title: string;
  subtitle: string | null;
  authors: string[];
  recordings: { keys: string[]; edition: Edition }[];
}

export interface GroupingCorrection {
  operation: 'combine' | 'separate';
  left: string[];
  right: string[];
}

export function isSameEdition(a: Edition, b: Edition): boolean {
  return a.id && b.id ? a.id === b.id : a.primaryAsin === b.primaryAsin;
}

export type EbookFormat = 'epub' | 'pdf';

export interface EbookTextLocation {
  paragraph: number;
  word: number;
}

export interface EbookEpubSection {
  path: string;
  label: string;
  anchors: { fragment: string; position: EbookTextLocation }[];
  links: { position: EbookTextLocation; path: string; fragment: string; label: string }[];
  images: { paragraph: number; path: string; alt: string }[];
}

export interface EbookChapter {
  title: string;
  paragraphs: string[];
  epub?: EbookEpubSection;
}

export interface EbookVolume {
  parentId: string;
  number: number;
  total: number;
  start: number;
  end: number;
}

export interface EbookImport {
  volume?: EbookVolume;
  book: CatalogBook;
  status: 'searching' | 'ready' | 'unavailable' | 'needs-review' | 'failed';
  asset?: { format: EbookFormat; revision: string; source: string };
}

export interface OwnerEbookImport {
  userId: string;
  bookId: string;
  title: string;
  authors: string[];
  asin: string;
  status: Exclude<EbookImport['status'], 'searching' | 'ready'>;
  updatedAt: number;
}

export interface PassagePosition {
  kind: 'audio' | 'text';
  value: number;
  changedAt: number;
}

export interface PassageProjection {
  position: PassagePosition | null;
  word: number | null;
  time: number | null;
  accuracy: 'exact' | 'coarse' | 'index' | 'speech' | 'model';
}

export function getEditionLibraryItemId(book: CatalogBook, edition: Edition): string | null {
  if (edition.libraryItemId || (edition.isGraphicAudio && edition.partCount > 1) ||
      edition.sources?.some((source) => source.provider === 'librivox' ||
        (isWorkRecording(source) && edition.asins.length === 0))) {
    return edition.libraryItemId;
  }
  return isSameEdition(edition, book.defaultEdition) ? book.libraryItemId : null;
}

export function grabMatchesEdition(job: GrabJob, edition: Edition): boolean {
  const source = job.source;
  return source
    ? edition.sources?.some((candidate) => candidate.provider === source.provider &&
        candidate.recordingId === source.recordingId &&
        (!isWorkRecording(source) || (isWorkRecording(candidate) &&
          candidate.workId === source.workId))) ?? false
    : edition.primaryAsin === job.asins[0];
}

export function applyReadyGrabToBook(book: CatalogBook, job: GrabJob | null): CatalogBook {
  if (job?.status !== 'ready' || !job.libraryItemId) return book;

  const libraryItemId = job.libraryItemId;
  const markEditionReady = (edition: Edition): Edition =>
    grabMatchesEdition(job, edition) ? { ...edition, libraryItemId } : edition;

  return {
    ...book,
    inLibrary: true,
    libraryItemId: book.libraryItemId ?? libraryItemId,
    defaultEdition: markEditionReady(book.defaultEdition),
    editions: book.editions.map(markEditionReady),
  };
}

export function upcomingReleaseDate(book: CatalogBook, today: string): string | null {
  const editions = book.editions.length ? book.editions : [book.defaultEdition];
  let earliest: string | null = null;
  for (const edition of editions) {
    const release = edition.releaseDate;
    if (!release || !/^\d{4}-\d{2}-\d{2}(?:$|T)/.test(release)) continue;
    const date = release.slice(0, 10);
    const parsed = Date.parse(date);
    if (!Number.isFinite(parsed) || new Date(parsed).toISOString().slice(0, 10) !== date) continue;
    if (earliest === null || date < earliest) earliest = date;
  }
  return earliest && earliest > today ? earliest : null;
}

export function canGrabSeriesBook(book: CatalogBook, today: string): boolean {
  const asins = book.defaultEdition.asins;
  return !book.inLibrary && !book.libraryItemId &&
    asins.length > 0 && asins.every((asin) => /^[A-Z0-9]{10}$/i.test(asin)) &&
    upcomingReleaseDate(book, today) === null;
}

export interface AuthorCatalogResponse {
  author: string;
  items: CatalogBook[];
}

export interface SeriesCatalogResponse {
  series: string;
  items: CatalogBook[];
}

export interface PlaybackPosition {
  currentTime: number;
  lastUpdate: number;
}

export type ListeningEvent =
  | { type: 'resync' }
  | { type: 'library' }
  | ({ type: 'progress'; libraryItemId: string; isFinished: boolean; sessionId?: string } & PlaybackPosition);

export function shouldPullServer(local: PlaybackPosition, remote: PlaybackPosition | null): boolean {
  return remote !== null && remote.lastUpdate > local.lastUpdate &&
    local.currentTime - remote.currentTime <= 30;
}

export function shouldAdoptServerAtCachedStart(
  local: PlaybackPosition,
  remote: (PlaybackPosition & { isFinished?: boolean }) | null
): boolean {
  return remote !== null && !remote.isFinished && remote.lastUpdate > local.lastUpdate &&
    remote.currentTime - local.currentTime > 5;
}

export interface ItemProgressUpdate {
  libraryItemId: string;
  currentTime: number;
  duration: number;
  isFinished: boolean;
}

export interface NarratorCatalogResponse {
  narrator: string;
  items: CatalogBook[];
}

export interface PublisherCatalogResponse {
  publisher: string;
  items: CatalogBook[];
}

export interface GenreCatalogResponse {
  genre: string;
  items: CatalogBook[];
}

export type CatalogCollectionType =
  | 'author'
  | 'series'
  | 'narrator'
  | 'publisher'
  | 'genre';

export type CatalogSortOption =
  | 'featured'
  | 'rating-desc'
  | 'length-desc'
  | 'length-asc'
  | 'release-desc'
  | 'title-asc'
  | 'in-library';

export const CATALOG_SORT_VALUES: readonly CatalogSortOption[] = [
  'featured',
  'rating-desc',
  'length-desc',
  'length-asc',
  'release-desc',
  'title-asc',
  'in-library',
] as const;

export function parseCatalogSortOption(
  raw: string | undefined | null
): CatalogSortOption {
  if (raw && (CATALOG_SORT_VALUES as readonly string[]).includes(raw)) {
    return raw as CatalogSortOption;
  }
  return 'featured';
}

function getCatalogBookMinutes(book: CatalogBook): number | null {
  const m = book.defaultEdition?.minutes ?? book.editions[0]?.minutes ?? null;
  return typeof m === 'number' && Number.isFinite(m) && m > 0 ? m : null;
}

function getCatalogBookRating(book: CatalogBook): number | null {
  return typeof book.rating === 'number' && Number.isFinite(book.rating)
    ? book.rating
    : null;
}

function getCatalogBookReleaseTimestamp(book: CatalogBook): number | null {
  const raw = (
    book.defaultEdition?.releaseDate ??
    book.editions[0]?.releaseDate ??
    ''
  ).trim();
  if (!raw) return null;
  if (/^\d{4}$/.test(raw)) {
    return Date.UTC(Number(raw), 0, 1);
  }
  const ts = Date.parse(raw);
  return Number.isNaN(ts) ? null : ts;
}

const NATURAL_COLLATOR = new Intl.Collator(undefined, {
  numeric: true,
  sensitivity: 'base',
});

/**
 * Compares two strings using natural numeric ordering so `"Book 2"` precedes
 * `"Book 10"` and `"Chapter 2"` precedes `"Chapter 10"`.
 */
export function compareNatural(a: string, b: string): number {
  const cmp = NATURAL_COLLATOR.compare(a, b);
  if (cmp !== 0) return cmp;
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

/**
 * Orders audiobook chapters chronologically by start offset, breaking ties
 * (or ordering untimed chapters) by natural numeric title order.
 */
export function sortChaptersNaturally(chapters: readonly Chapter[]): Chapter[] {
  if (chapters.length <= 1) return [...chapters];
  return [...chapters].sort((a, b) => {
    if (a.start !== b.start) return a.start - b.start;
    const titleCmp = compareNatural(a.title, b.title);
    if (titleCmp !== 0) return titleCmp;
    return a.id - b.id;
  });
}

/**
 * Stably sorts a list of CatalogBook items by the requested option, placing
 * items missing the sorted field at the end rather than at the top.
 */
export function sortCatalogBooks(
  items: CatalogBook[],
  sort: CatalogSortOption
): CatalogBook[] {
  if (sort === 'featured' || items.length <= 1) {
    return items;
  }

  const indexed = items.map((book, idx) => ({ book, idx }));

  indexed.sort((a, b) => {
    switch (sort) {
      case 'rating-desc': {
        const rA = getCatalogBookRating(a.book);
        const rB = getCatalogBookRating(b.book);
        if (rA === null && rB === null) return a.idx - b.idx;
        if (rA === null) return 1;
        if (rB === null) return -1;
        if (rB !== rA) return rB - rA;
        return a.idx - b.idx;
      }
      case 'length-desc': {
        const mA = getCatalogBookMinutes(a.book);
        const mB = getCatalogBookMinutes(b.book);
        if (mA === null && mB === null) return a.idx - b.idx;
        if (mA === null) return 1;
        if (mB === null) return -1;
        if (mB !== mA) return mB - mA;
        return a.idx - b.idx;
      }
      case 'length-asc': {
        const mA = getCatalogBookMinutes(a.book);
        const mB = getCatalogBookMinutes(b.book);
        if (mA === null && mB === null) return a.idx - b.idx;
        if (mA === null) return 1;
        if (mB === null) return -1;
        if (mA !== mB) return mA - mB;
        return a.idx - b.idx;
      }
      case 'release-desc': {
        const tA = getCatalogBookReleaseTimestamp(a.book);
        const tB = getCatalogBookReleaseTimestamp(b.book);
        if (tA === null && tB === null) return a.idx - b.idx;
        if (tA === null) return 1;
        if (tB === null) return -1;
        if (tB !== tA) return tB - tA;
        return a.idx - b.idx;
      }
      case 'title-asc': {
        const cmp = compareNatural(a.book.title, b.book.title);
        return cmp !== 0 ? cmp : a.idx - b.idx;
      }
      case 'in-library': {
        if (a.book.inLibrary !== b.book.inLibrary) {
          return a.book.inLibrary ? -1 : 1;
        }
        return a.idx - b.idx;
      }
      default:
        return a.idx - b.idx;
    }
  });

  return indexed.map((entry) => entry.book);
}

export type LibraryStatusFilter =
  | 'all'
  | 'in-progress'
  | 'unstarted'
  | 'finished'
  | 'downloaded';

export type LibrarySortOption =
  | 'featured'
  | 'last-played'
  | 'recently-added'
  | 'title'
  | 'author'
  | 'progress'
  | 'duration';

export type LibraryLayoutMode = 'grid' | 'list';

export function getCatalogBookLibraryItemIds(book: CatalogBook): string[] {
  const ids = new Set<string>();
  if (book.libraryItemId) ids.add(book.libraryItemId);
  if (book.defaultEdition?.libraryItemId) {
    ids.add(book.defaultEdition.libraryItemId);
  }
  for (const ed of book.editions) {
    if (ed.libraryItemId) ids.add(ed.libraryItemId);
  }
  return [...ids];
}

export function isCatalogBookDownloaded(
  book: CatalogBook,
  downloadedIds?: ReadonlySet<string>
): boolean {
  if (!downloadedIds || downloadedIds.size === 0) return false;
  return getCatalogBookLibraryItemIds(book).some((id) => downloadedIds.has(id));
}

export function getCatalogBookProgressRatio(book: CatalogBook): number {
  const p = book.progress;
  if (!p) return 0;
  if (p.isFinished) return 1;
  if (typeof p.progress === 'number' && Number.isFinite(p.progress) && p.progress > 0) {
    return Math.min(1, p.progress);
  }
  if (p.duration > 0 && p.currentTime > 0) {
    return Math.min(1, p.currentTime / p.duration);
  }
  return 0;
}

export function matchesLibraryStatusFilter(
  book: CatalogBook,
  filter: LibraryStatusFilter,
  downloadedIds?: ReadonlySet<string>
): boolean {
  switch (filter) {
    case 'all':
      return true;
    case 'downloaded':
      return isCatalogBookDownloaded(book, downloadedIds);
    case 'finished':
      return book.progress?.isFinished === true;
    case 'in-progress':
      return (
        book.progress != null &&
        !book.progress.isFinished &&
        (book.progress.currentTime > 0 || book.progress.progress > 0)
      );
    case 'unstarted':
      return (
        !book.progress ||
        (!book.progress.isFinished &&
          book.progress.currentTime <= 0 &&
          book.progress.progress <= 0)
      );
  }
}

export interface SortLibraryItemsOptions<T> {
  sortBy: LibrarySortOption;
  reversed?: boolean;
  getBook: (item: T) => CatalogBook;
  getAddedAt?: (item: T) => number | null;
  isPinnedFirst?: (item: T) => boolean;
  getPinnedAt?: (item: T) => number | null;
}

function getBookDurationMinutes(book: CatalogBook): number | null {
  const mins = getCatalogBookMinutes(book);
  if (mins !== null) return mins;
  const durSec = book.progress?.duration ?? 0;
  return durSec > 0 ? durSec / 60 : null;
}

function compareNullableNumber(
  a: number | null,
  b: number | null,
  direction: 1 | -1
): number {
  if (a === null && b === null) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return direction === 1 ? a - b : b - a;
}

/**
 * Stably sorts SavedBook or CatalogBook collections by library sort mode and direction,
 * always keeping pinned items first when `isPinnedFirst` is provided.
 */
export function sortLibraryItems<T>(
  items: readonly T[],
  options: SortLibraryItemsOptions<T>
): T[] {
  if (items.length <= 1) return [...items];

  const {
    sortBy,
    reversed = false,
    getBook,
    getAddedAt,
    isPinnedFirst,
    getPinnedAt,
  } = options;

  const indexed = items.map((item, idx) => ({ item, idx }));

  indexed.sort((left, right) => {
    if (isPinnedFirst) {
      const pinLeft = isPinnedFirst(left.item) ? 1 : 0;
      const pinRight = isPinnedFirst(right.item) ? 1 : 0;
      if (pinLeft !== pinRight) return pinRight - pinLeft;
    }

    if (sortBy === 'featured') {
      return reversed ? right.idx - left.idx : left.idx - right.idx;
    }

    const bookA = getBook(left.item);
    const bookB = getBook(right.item);
    let cmp = 0;

    switch (sortBy) {
      case 'last-played': {
        const tA = bookA.progress?.lastUpdate && bookA.progress.lastUpdate > 0
          ? bookA.progress.lastUpdate
          : null;
        const tB = bookB.progress?.lastUpdate && bookB.progress.lastUpdate > 0
          ? bookB.progress.lastUpdate
          : null;
        cmp = compareNullableNumber(tA, tB, reversed ? 1 : -1);
        break;
      }
      case 'recently-added': {
        const aA = getAddedAt?.(left.item) ?? getCatalogBookReleaseTimestamp(bookA);
        const aB = getAddedAt?.(right.item) ?? getCatalogBookReleaseTimestamp(bookB);
        cmp = compareNullableNumber(aA, aB, reversed ? 1 : -1);
        break;
      }
      case 'title': {
        cmp = reversed
          ? compareNatural(bookB.title, bookA.title)
          : compareNatural(bookA.title, bookB.title);
        break;
      }
      case 'author': {
        const authA = bookA.authors[0]?.trim() || null;
        const authB = bookB.authors[0]?.trim() || null;
        if (authA === null && authB === null) cmp = 0;
        else if (authA === null) cmp = 1;
        else if (authB === null) cmp = -1;
        else {
          cmp = reversed
            ? compareNatural(authB, authA)
            : compareNatural(authA, authB);
        }
        break;
      }
      case 'progress': {
        const pA = getCatalogBookProgressRatio(bookA);
        const pB = getCatalogBookProgressRatio(bookB);
        cmp = reversed ? pA - pB : pB - pA;
        break;
      }
      case 'duration': {
        const dA = getBookDurationMinutes(bookA);
        const dB = getBookDurationMinutes(bookB);
        cmp = compareNullableNumber(dA, dB, reversed ? 1 : -1);
        break;
      }
    }

    if (cmp !== 0) return cmp;
    if (isPinnedFirst && getPinnedAt && isPinnedFirst(left.item) && isPinnedFirst(right.item)) {
      const pCmp = (getPinnedAt(right.item) ?? 0) - (getPinnedAt(left.item) ?? 0);
      if (pCmp !== 0) return pCmp;
    }
    return left.idx - right.idx;
  });

  return indexed.map((entry) => entry.item);
}

/**
 * Splits a hierarchical genre label such as
 * `"Science Fiction & Fantasy > Fantasy > Epic"` into individual genre segments.
 */
export function splitGenreSegments(raw: string): string[] {
  return raw
    .split(/\s*>\s*/)
    .map((segment) => segment.trim())
    .filter(Boolean);
}

export interface LibraryItem {
  id: string;
  title: string;
  subtitle: string | null;
  authorName: string;
  narratorName: string | null;
  seriesName: string | null;
  duration: number;
  coverUrl: string;
  genres?: string[];
  publisher?: string | null;
  releaseDate?: string | null;
  asin?: string | null;
  description?: string | null;
  chapters?: Chapter[];
  tracks?: AudioTrack[];
  progress: {
    currentTime: number;
    duration: number;
    progress: number;
    isFinished: boolean;
    lastUpdate: number;
  } | null;
}

export interface HomeRow {
  id: string;
  title: string;
  items: CatalogBook[];
}

export interface HomeFeed {
  continueListening: LibraryItem[];
  listeningHistory: LibraryItem[];
  discoverRows: HomeRow[];
}

export type GrabJobStatus =
  | 'queued'
  | 'searching'
  | 'downloading'
  | 'processing'
  | 'ready'
  | 'failed';

export interface GrabJob {
  source?: CatalogRecordingSource;
  id: string;
  title: string;
  asins: string[];
  status: GrabJobStatus;
  queuedForDownload?: boolean;
  progress: number;
  message: string | null;
  libraryItemId: string | null;
  seriesGrabOrder?: number;
  /** Stable identifier for a queued subscription while the acquisition route is selected. */
  seriesGrabId?: string;
}

export interface Chapter {
  id: number;
  start: number;
  end: number;
  title: string;
}

export const HLS_MIME_TYPE = 'application/vnd.apple.mpegurl';

export interface AudioTrack {
  index: number;
  ino: string;
  startOffset: number;
  duration: number;
  mimeType: string;
  streamUrl: string;
  sizeBytes?: number;
}

export interface PlaybackSession {
  /** One-time seek for a reader handoff. Never persist as ordinary audio progress. */
  passageTime?: number;
  sessionId: string;
  playbackMethod?: 'hls';
  libraryItemId: string;
  title: string;
  authorName: string;
  authors?: string[];
  narratorName: string | null;
  seriesName?: string | null;
  series?: { title: string; seq: string | null }[];
  coverUrl: string;
  duration: number;
  currentTime: number;
  positionChangedAt?: number;
  positionLastUpdate?: number;
  positionUpdatedAt?: number;
  partCount?: number;
  chapters: Chapter[];
  tracks: AudioTrack[];
}

export type ThemeMode = 'dark' | 'light' | 'system';

export function isThemeMode(value: unknown): value is ThemeMode {
  return value === 'dark' || value === 'light' || value === 'system';
}

export function isAtPlaybackEnd(currentTime: number, duration: number): boolean {
  return currentTime > 0 && duration > 0 && duration - currentTime <= 2;
}

export interface BedtimeSchedule {
  start: string;
  end: string;
  durationMinutes: number;
}

export interface SleepTimerPreferences {
  presetsMinutes: readonly number[];
  rewindSeconds: number;
  shakeToReset: boolean;
  bedtime: BedtimeSchedule | null;
}

export const DEFAULT_SLEEP_TIMER_PREFERENCES: SleepTimerPreferences = {
  presetsMinutes: [15, 30, 45, 60],
  rewindSeconds: 0,
  shakeToReset: false,
  bedtime: null,
};

export const VOICE_EQ_PRESETS = ['off', 'voice-clarity', 'reduce-bass', 'treble-boost'] as const;

export type VoiceEqPreset = (typeof VOICE_EQ_PRESETS)[number];

export function isVoiceEqPreset(value: unknown): value is VoiceEqPreset {
  return VOICE_EQ_PRESETS.some((preset) => preset === value);
}

export interface AudioProcessingSettings {
  volumeBoost: boolean;
  loudnessLeveling: boolean;
  voiceEq: VoiceEqPreset;
}

export interface AudioProcessingPreferences {
  defaults: AudioProcessingSettings;
  overrides: Record<string, AudioProcessingSettings>;
}

export const DEFAULT_AUDIO_PROCESSING: AudioProcessingSettings = {
  volumeBoost: false,
  loudnessLeveling: false,
  voiceEq: 'off',
};

export const PLAYER_TOOLBAR_ACTIONS = [
  'speed',
  'audio',
  'sleep',
  'chapters',
  'bookmarks',
  'queue',
  'characters',
  'download',
] as const;

export type PlayerToolbarAction = (typeof PLAYER_TOOLBAR_ACTIONS)[number];

export const DEFAULT_PLAYER_TOOLBAR_ACTIONS: readonly PlayerToolbarAction[] = [
  'chapters',
  'bookmarks',
  'queue',
  'characters',
  'speed',
  'audio',
  'sleep',
  'download',
];

export function isPlayerToolbarAction(value: unknown): value is PlayerToolbarAction {
  return PLAYER_TOOLBAR_ACTIONS.some((action) => action === value);
}

export interface AutoRewindPreferences {
  enabled: boolean;
  minRewindSeconds: number;
  maxRewindSeconds: number;
  activationDelaySeconds: number;
  chapterBarrier: boolean;
}

export const DEFAULT_AUTO_REWIND_PREFERENCES: AutoRewindPreferences = {
  enabled: true,
  minRewindSeconds: 2,
  maxRewindSeconds: 30,
  activationDelaySeconds: 5,
  chapterBarrier: true,
};

const AUTO_REWIND_SATURATION_SECONDS = 1800;

export interface AutoRewindInput {
  currentTime: number;
  pauseDurationMs: number;
  preferences: AutoRewindPreferences;
  chapterStart?: number | null;
  manualSeekWhilePaused?: boolean;
}

export interface AutoRewindResult {
  rewindSeconds: number;
  targetTime: number;
}

/**
 * Computes the smart auto-rewind interval and clamped target position when resuming playback.
 */
export function computeAutoRewind({
  currentTime,
  pauseDurationMs,
  preferences,
  chapterStart,
  manualSeekWhilePaused = false,
}: AutoRewindInput): AutoRewindResult {
  const safeCurrent = Number.isFinite(currentTime) ? Math.max(0, currentTime) : 0;
  if (
    !preferences.enabled ||
    manualSeekWhilePaused ||
    !Number.isFinite(pauseDurationMs) ||
    pauseDurationMs <= 0
  ) {
    return { rewindSeconds: 0, targetTime: safeCurrent };
  }

  const pauseSeconds = pauseDurationMs / 1000;
  const delaySeconds = Math.max(0, preferences.activationDelaySeconds);
  if (pauseSeconds < delaySeconds) {
    return { rewindSeconds: 0, targetTime: safeCurrent };
  }

  const minRewind = Math.max(0, preferences.minRewindSeconds);
  const maxRewind = Math.max(minRewind, preferences.maxRewindSeconds);
  const elapsedPastDelay = Math.max(0, pauseSeconds - delaySeconds);
  const factor = Math.min(
    1,
    Math.log1p(elapsedPastDelay) / Math.log1p(AUTO_REWIND_SATURATION_SECONDS)
  );
  const rawRewind = minRewind + (maxRewind - minRewind) * factor;
  const floor =
    preferences.chapterBarrier &&
    chapterStart !== null &&
    chapterStart !== undefined &&
    Number.isFinite(chapterStart) &&
    safeCurrent >= chapterStart
      ? Math.max(0, chapterStart)
      : 0;
  const targetTime = Math.max(floor, safeCurrent - rawRewind);
  return {
    rewindSeconds: Math.max(0, safeCurrent - targetTime),
    targetTime,
  };
}

export interface UserPreferences {
  theme: ThemeMode;
  defaultSpeed: number;
  skipForwardSeconds: number;
  skipBackSeconds: number;
  autoFinishNearEnd?: boolean;
  autoDownloadNextOnWifi?: boolean;
  autoRemoveFinishedDownload?: boolean;
  adjustRemainingTimeForSpeed?: boolean;
  sleepTimer?: SleepTimerPreferences;
  audioProcessing?: AudioProcessingPreferences;
  playerToolbarActions?: PlayerToolbarAction[];
  autoRewind?: AutoRewindPreferences;
  updatedAt: number;
}

export type UserPreferencesPatch = Partial<
  Pick<
    UserPreferences,
    | 'theme'
    | 'defaultSpeed'
    | 'skipForwardSeconds'
    | 'skipBackSeconds'
    | 'autoFinishNearEnd'
    | 'autoDownloadNextOnWifi'
    | 'autoRemoveFinishedDownload'
    | 'adjustRemainingTimeForSpeed'
    | 'sleepTimer'
    | 'audioProcessing'
    | 'playerToolbarActions'
    | 'autoRewind'
  >
>;

export type RecordingRequestDelivery = 'pending' | 'delivered' | 'failed' | 'unavailable';

export type RecordingRequestRetry = 'fulfilled' | 'acquiring' | 'open';

export interface RecordingRequestInput {
  query: string;
  title: string;
  author: string;
  performance: string;
}

export interface RecordingRequest extends RecordingRequestInput {
  id: string;
  deliveryStatus: RecordingRequestDelivery;
}

export interface SavedBook {
  id: string;
  book: CatalogBook;
  isBookmarked: boolean;
  isPinned?: boolean;
  pinnedAt?: number | null;
  unstartedGrab: GrabJob | null;
  recordingRequest?: Pick<RecordingRequest, 'id' | 'performance' | 'deliveryStatus'> & {
    hidden?: boolean;
    status?: 'open' | 'closed' | 'fulfilled' | 'unavailable';
  };
  bookmarkUpdatedAt?: number;
  savedAt: number;
  updatedAt: number;
}

export interface BookNote {
  bookId: string;
  text: string;
  updatedAt: number;
}

export interface AudioBookmark {
  libraryItemId: string;
  title: string;
  time: number;
  createdAt: number;
}

export interface BrowseCategory {
  id: string;
  label: string;
  query: string;
}

export function genreBrowseCategory(genre: string): BrowseCategory {
  return { id: `genre:${genre}`, label: genre, query: genre };
}

export interface BrowseSection {
  kind?: 'discovery' | 'personalized';
  id: string;
  title: string;
  reason?: string;
  items: CatalogBook[];
}

export interface BrowseFeed {
  categories: BrowseCategory[];
  sections: BrowseSection[];
}

export interface BrowseCategoryResponse {
  category: BrowseCategory;
  items: CatalogBook[];
  total?: number;
  hasMore?: boolean;
  nextOffset?: number;
}

export interface GoogleBooksMetadata {
  volumeId: string;
  description: string | null;
}

export interface SearchCatalogResponse {
  /** Sources that failed on this request. A successful empty result omits this field. */
  unavailable?: ('library' | 'catalog' | 'additional')[];
  googleBooks?: Record<string, GoogleBooksMetadata>;
  items: CatalogBook[];
  total?: number;
  hasMore?: boolean;
  nextOffset?: number;
}

export type PlayQueueSource = 'manual' | 'series';

export interface PlayQueueItem {
  book: CatalogBook;
  edition: Edition;
  addedAt: number;
  source: PlayQueueSource;
}

export interface PlayQueueState {
  items: PlayQueueItem[];
  overridden: boolean;
  updatedAt: number;
}

export interface SavedSyncDeletion {
  bookId: string;
  deletedAt: number;
}

export interface SavedGrabDismissal {
  bookId: string;
  jobId: string;
}

export interface BookSpeedSyncEntry {
  libraryItemId: string;
  speed: number | null;
  updatedAt: number;
}

export type BookNoteSyncEntry = Omit<BookNote, 'text'> & { text: string | null };

export interface SyncReconcileRequest {
  preferences?: UserPreferences;
  queue?: PlayQueueState;
  saved?: {
    items: SavedBook[];
    deleted?: SavedSyncDeletion[];
    dismissedGrabs?: SavedGrabDismissal[];
  };
  bookSpeeds?: BookSpeedSyncEntry[];
  bookNotes?: BookNoteSyncEntry[];
}

export interface SyncReconcileResponse {
  preferences: UserPreferences;
  queue: PlayQueueState;
  saved: SavedBook[];
  bookSpeeds?: Record<string, number>;
  bookNotes?: BookNoteSyncEntry[];
  syncedAt: number;
}

export interface DownloadedEbook {
  item: EbookImport;
  anchors: import('./passage-map.js').PassageAnchor[];
}

export interface OfflineDownloadRecord {
  ebooks?: DownloadedEbook[];
  libraryItemId: string;
  book: CatalogBook;
  session: PlaybackSession;
  trackUrls: string[];
  totalBytes: number;
  downloadedAt: number;
}

/**
 * Parses a series label like "The Stormlight Archive #1" into its base title and sequence number.
 */
export function parseSeriesLabel(raw: string): {
  title: string;
  seq: string | null;
} {
  const trimmed = raw.trim();
  const match = trimmed.match(/^(.*?)\s*#(\d+(?:\.\d+)?)\s*$/);
  if (match) {
    return { title: match[1].trim(), seq: match[2] };
  }
  return { title: trimmed, seq: null };
}

export type { ConfigurationDiagnostic, ConfigurationView, InstallationConnectionStatus } from './installation.js';

export { passageSections } from './passage-text.js';
export interface FinishedBook {
  libraryItemId: string;
  title: string | null;
  finishedAt: number | null;
}

export interface ListeningStats {
  totalTime: number;
  days: Record<string, number>;
  finishedBooks: FinishedBook[];
}

export interface YearListeningStats {
  totalListeningTime: number;
  numBooksFinished: number;
  numBooksListened: number;
  topAuthors: { name: string; time: number }[];
}

export interface BookRating {
  bookId: string;
  rating: number;
  updatedAt: number;
}

export function isValidStarRating(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 5;
}

export interface SeriesCharacterNote {
  id: string;
  seriesKey: string;
  seriesName: string;
  name: string;
  role: string;
  notes: string;
  createdAt: number;
  updatedAt: number;
}

export function normalizeSeriesKey(seriesName: string): string {
  return seriesName.trim().replace(/\s+/g, ' ').toLowerCase();
}

export interface ListeningSessionEntry {
  id: string;
  date: string;
  timeListening: number;
  startTime: number;
  currentTime: number;
}

export interface ListeningSessionsPage {
  total: number;
  numPages: number;
  page: number;
  itemsPerPage: number;
  sessions: ListeningSessionEntry[];
}

export {
  BACKUP_SCHEMA_VERSION,
  validateAudioStreamBackup,
  type AudioStreamBackup,
} from './backup.js';

export {
  parseAudioProcessingPreferences,
  parseAutoRewindPreferences,
  parsePlayerToolbarActions,
  parseSleepTimerPreferences,
} from './preferences.js';
