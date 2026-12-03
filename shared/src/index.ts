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

export interface Edition {
  /** Ordered ASINs (1 for standard editions, N for multi-part GraphicAudio splits). */
  asins: string[];
  primaryAsin: string;
  title: string;
  narrators: string[];
  isGraphicAudio: boolean;
  isUnabridged: boolean;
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
  /** True if at least one edition / part is available in Audiobookshelf. */
  inLibrary: boolean;
  libraryItemId: string | null;
  /** Default ranked edition (GraphicAudio > Unabridged > USA > Newest). */
  defaultEdition: Edition;
  /** All grouped editions in ranked order. */
  editions: Edition[];
  /** Optional ABS user listening progress / completion state when inLibrary. */
  progress?: LibraryItem['progress'];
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

export interface LibraryItem {
  id: string;
  title: string;
  subtitle: string | null;
  authorName: string;
  narratorName: string | null;
  seriesName: string | null;
  duration: number;
  coverUrl: string;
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
  recommendationRows: HomeRow[];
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
  id: string;
  title: string;
  asins: string[];
  status: GrabJobStatus;
  progress: number;
  message: string | null;
  libraryItemId: string | null;
  seriesGrabOrder?: number;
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
  sessionId: string;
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
  positionUpdatedAt?: number;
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

export interface UserPreferences {
  theme: ThemeMode;
  defaultSpeed: number;
  skipForwardSeconds: number;
  skipBackSeconds: number;
  autoFinishNearEnd?: boolean;
  sleepTimer?: SleepTimerPreferences;
  audioProcessing?: AudioProcessingPreferences;
  updatedAt: number;
}

export type UserPreferencesPatch = Partial<
  Pick<
    UserPreferences,
    'theme' | 'defaultSpeed' | 'skipForwardSeconds' | 'skipBackSeconds' | 'autoFinishNearEnd' | 'sleepTimer' | 'audioProcessing'
  >
>;

export interface SavedBook {
  id: string;
  book: CatalogBook;
  isBookmarked: boolean;
  unstartedGrab: GrabJob | null;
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

export function genreBrowseCategory(genre: string): BrowseCategory {
  return { id: `genre:${genre}`, label: genre, query: genre };
}

export interface BrowseSection {
  id: string;
  title: string;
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

export interface SearchCatalogResponse {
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

export interface SyncReconcileRequest {
  preferences?: UserPreferences;
  queue?: PlayQueueState;
  saved?: {
    items: SavedBook[];
    deleted?: SavedSyncDeletion[];
  };
}

export interface SyncReconcileResponse {
  preferences: UserPreferences;
  queue: PlayQueueState;
  saved: SavedBook[];
  syncedAt: number;
}

export interface OfflineDownloadRecord {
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
