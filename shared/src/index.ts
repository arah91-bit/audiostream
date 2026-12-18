export * from './passage-map.js';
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

export interface AuthorCatalogResponse {
  author: string;
  items: CatalogBook[];
}

export interface SeriesCatalogResponse {
  series: string;
  items: CatalogBook[];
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
        const cmp = a.book.title.localeCompare(b.book.title, undefined, {
          numeric: true,
          sensitivity: 'base',
        });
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
}

export interface Chapter {
  id: number;
  start: number;
  end: number;
  title: string;
}

export interface AudioTrack {
  index: number;
  ino: string;
  startOffset: number;
  duration: number;
  mimeType: string;
  streamUrl: string;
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
  chapters: Chapter[];
  tracks: AudioTrack[];
}

export type ThemeMode = 'dark' | 'light';

export interface UserPreferences {
  theme: ThemeMode;
  defaultSpeed: number;
  skipForwardSeconds: number;
  skipBackSeconds: number;
  updatedAt: number;
}

export type UserPreferencesPatch = Partial<
  Pick<
    UserPreferences,
    'theme' | 'defaultSpeed' | 'skipForwardSeconds' | 'skipBackSeconds'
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
  unstartedGrab: GrabJob | null;
  recordingRequest?: Pick<RecordingRequest, 'id' | 'performance' | 'deliveryStatus'> & {
    hidden?: boolean;
    status?: 'open' | 'closed' | 'fulfilled' | 'unavailable';
  };
  bookmarkUpdatedAt?: number;
  savedAt: number;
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

export interface SyncReconcileRequest {
  preferences?: UserPreferences;
  queue?: PlayQueueState;
  saved?: {
    items: SavedBook[];
    deleted?: SavedSyncDeletion[];
    dismissedGrabs?: SavedGrabDismissal[];
  };
}

export interface SyncReconcileResponse {
  preferences: UserPreferences;
  queue: PlayQueueState;
  saved: SavedBook[];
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
