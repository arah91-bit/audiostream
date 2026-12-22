import { ClearQueue } from './ConfirmDialog';
import './player-access.css';
import { seekDescription } from './seekDescription';
import type HlsClient from 'hls.js';
import { useEffect, useEffectEvent, useImperativeHandle, useMemo, useRef, useState, type CSSProperties, type ReactNode, type Ref } from 'react';
import {
  Bookmark,
  BookmarkPlus,
  BookOpen,
  Car,
  CheckCircle2,
  ChevronDown,
  Download,
  FileText,
  Gauge,
  ListMusic,
  ListOrdered,
  Loader2,
  Lock,
  Moon,
  Pause,
  Play,
  RotateCcw,
  RotateCw,
  SkipBack,
  SkipForward,
  SlidersHorizontal,
  Unlock,
  Users,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import {
  computeAutoRewind,
  DEFAULT_AUTO_REWIND_PREFERENCES,
  DEFAULT_PLAYER_TOOLBAR_ACTIONS,
  DEFAULT_SLEEP_TIMER_PREFERENCES,
  catalogBookKey,
  isAtPlaybackEnd,
  HLS_MIME_TYPE,
  parseSeriesLabel,
  shouldAdoptServerAtCachedStart,
  sortChaptersNaturally,
  type AudioProcessingPreferences,
  type ListeningEvent,
  type PlaybackPosition,
  type PlayerToolbarAction,
  type SeriesCharacterNote,
  type UserPreferencesPatch,
  type AudioBookmark,
  type AudioTrack,
  type CatalogBook,
  type Edition,
  type PlaybackSession,
  type PlayQueueItem,
  type UserPreferences,
} from '@audiostream/shared';
import {
  applyAmbientAccent,
  extractAmbientAccent,
  getFallbackAmbientAccent,
  type AmbientAccent,
} from '../ambientColor';
import { readDownloadedTrack } from '../offline/downloadManager';
import { getLastKnownUser, readOfflineSnapshot, writeOfflinePlaybackPosition, type DeferredPlaybackClose } from '../offline/offlineStore';
import { api, formatTimestamp, PLAYBACK_UNAVAILABLE } from '../api';
import { bookAudioOverride, DEFAULT_AUDIO_PROCESSING_PREFERENCES } from '../audioProcessing';
import { getPlaybackAudioGraph } from '../playbackAudioGraph';
import type { ResolvedTheme } from '../theme';
import { AudioProcessingSettings as AudioProcessingSettingsPanel } from './AudioProcessingSettings';
import { AudioBookmarkRow } from './AudioBookmarkRow';
import { BookNotes, bookNoteId, type BookNotesSync } from './BookNotes';
import { CarModeView } from './CarModeView';
import { ChapterList } from './ChapterList';
import { SeriesCharacterGlossary } from './SeriesCharacterGlossary';
import { useBookmarkPreview } from './useBookmarkPreview';
import { useSleepTimer } from './useSleepTimer';
import { usePlaybackSessionSync, type OfflinePlaybackProgress as PlaybackCheckpoint } from './usePlaybackSessionSync';
import { searchWarning } from '../searchWarning';
import { nativeListener, iosListener, readAndroidPlayback, subscribeAndroidPlayback, type AndroidPlayback } from '../androidListener';
import { PlayQueueList } from './PlayQueueList';

export interface ActivePlaybackState {
  playing: boolean;
  globalTime: number;
  speed: number;
}

export interface AudioPlayerControls {
  dismissSheet: () => boolean;
  resume: () => void;
  close: () => Promise<void>;
  passagePosition: () => { time: number; timestamp: number };
  applyPosition: (libraryItemId: string, currentTime: number, rejectedAt: number) => void;
}

interface Props {
  bookNotesSync?: BookNotesSync;
  book?: CatalogBook | null;
  liveUpdate?: Extract<ListeningEvent, { type: 'progress' | 'resync' }>;
  onUpdatePreferences?: (patch: UserPreferencesPatch) => void;
  bookSpeed?: number | null;
  onUpdateBookSpeed?: (libraryItemId: string, speed: number | null) => void;
  theme?: ResolvedTheme;
  onFinished?: (libraryItemId: string) => void;
  onRestart?: () => Promise<void>;
  onCancelDownload?: () => void;
  onRemotePosition?: (position: PlaybackPosition) => void;
  seriesNotes?: SeriesCharacterNote[];
  onSeriesNotesChanged?: (seriesName: string, notes: SeriesCharacterNote[]) => void;
  ref?: Ref<AudioPlayerControls>;
  listenerId?: string;
  session: PlaybackSession;
  onClose: () => void;
  autoPlay?: boolean;
  canAutoplay?: () => boolean;
  onAutoplayBlocked?: () => void;
  onAudioStarted?: () => void;
  preferences?: UserPreferences;
  expanded?: boolean;
  onExpandedChange?: (expanded: boolean) => void;
  onRead?: () => void;
  expandedNavigation?: ReactNode;
  onPassageCheckpoint?: (time: number, timestamp: number) => void;
  onListeningPosition?: (session: PlaybackSession, time: number, timestamp: number) => void;
  onPlaybackStateChange?: (state: ActivePlaybackState) => void;
  queue?: PlayQueueItem[];
  onAddToQueue?: (book: CatalogBook, edition: Edition) => void;
  onReorderQueue?: (nextQueue: PlayQueueItem[]) => void;
  onRemoveFromQueue?: (bookId: string) => void;
  onClearQueue?: () => void;
  onSelectQueueItem?: (item: PlayQueueItem, launcher: HTMLButtonElement) => void;
  onNearEnd?: (info: { globalTime: number; duration: number }) => void;
  onBookEnded?: () => void;
  onSelectAuthor?: (author: string) => void;
  onSelectSeries?: (seriesTitle: string) => void;
  isOnline?: boolean;
  pendingSyncCount?: number;
  isDownloaded?: boolean;
  downloading?: boolean;
  downloadProgress?: number;
  onDownload?: (libraryItemId: string) => void;
  onOfflineProgress?: (info: PlaybackCheckpoint) => void;
  onOfflineClose?: (info: DeferredPlaybackClose) => void;
}

const MAX_PLAYBACK_SPEED = 3.5;
const STREAM_STALL_MS = 10_000;
const STREAM_RETRY_TIMEOUT_MS = 12_000;
const STREAM_RETRY_DELAYS_MS = [1000, 2000, 4000];
const STREAM_INTERRUPTED = 'The audio stream stopped responding. Check your connection and try again.';

const SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2, 2.5, 3, 3.5];
const CAR_MODE_SPEEDS = [1, 1.25, 1.5, 1.75, 2, 0.75];
const CLOSING_CHAPTER = /^(?:chapter \d+\s*[:.-]\s*)?(?:(?:closing|end(?:ing)?|final)\s+)?(?:credits?|outro)\b/i;
const DIALOG_SELECTOR = 'dialog[open], [role="dialog"], [role="alertdialog"], [aria-modal="true"]';
const INTERACTIVE_SPACE_SELECTOR =
  'button, a[href], summary, [role="button"], [role="link"], [role="tab"], [role="menuitem"], [role="checkbox"], [role="switch"], [role="radio"], [role="slider"]';

function isEditableElement(el: Element | null): boolean {
  if (!el) return false;
  if (el.closest('input, textarea, select')) return true;
  if (el instanceof HTMLElement && el.isContentEditable) return true;
  const editable = el.closest('[contenteditable]');
  if (editable) {
    const val = editable.getAttribute('contenteditable');
    if (val === '' || val === 'true' || val === 'plaintext-only') return true;
  }
  return false;
}

function isBlockedByDialog(el: Element | null, nowPlayingDialog: HTMLElement | null): boolean {
  const closestDialog = el?.closest('dialog, [role="dialog"], [role="alertdialog"], [aria-modal="true"]') ?? null;
  if (closestDialog && closestDialog !== nowPlayingDialog) return true;
  for (const dialog of document.querySelectorAll(DIALOG_SELECTOR)) {
    if (dialog !== nowPlayingDialog) return true;
  }
  return false;
}

function isInteractiveSpaceTarget(el: Element | null): boolean {
  return Boolean(el?.closest(INTERACTIVE_SPACE_SELECTOR));
}

type PlayerPanel = 'chapters' | 'bookmarks' | 'notes' | 'queue' | 'glossary';
const TOOLBAR_PANELS: Partial<Record<PlayerToolbarAction, PlayerPanel>> = {
  chapters: 'chapters',
  bookmarks: 'bookmarks',
  queue: 'queue',
  characters: 'glossary',
};
const WIDE_VIEWPORT_QUERY = '(min-width: 768px) and (min-height: 730px)';

function useWideViewport(): boolean {
  const [isWide, setIsWide] = useState(() =>
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia(WIDE_VIEWPORT_QUERY).matches
      : false
  );

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
      return;
    }
    const mql = window.matchMedia(WIDE_VIEWPORT_QUERY);
    setIsWide(mql.matches);
    const onChange = (event: MediaQueryListEvent) => setIsWide(event.matches);
    mql.addEventListener?.('change', onChange);
    return () => mql.removeEventListener?.('change', onChange);
  }, []);

  return isWide;
}

function findChapterIndex(chapters: PlaybackSession['chapters'], time: number): number {
  if (chapters.length === 0) return -1;
  const idx = chapters.findIndex((c) => time >= c.start && time < c.end);
  if (idx >= 0) return idx;
  if (time >= chapters[chapters.length - 1].end) {
    return chapters.length - 1;
  }
  return 0;
}

function shouldAutoFinish(
  chapters: PlaybackSession['chapters'],
  duration: number,
  time: number
) {
  const lastChapter = chapters.at(-1);
  const inClosingChapter =
    lastChapter &&
    time >= lastChapter.start &&
    time < lastChapter.end &&
    CLOSING_CHAPTER.test(lastChapter.title.trim());
  return (
    time > 0 &&
    (inClosingChapter ||
      (duration > 0 &&
        duration - time <= Math.min(60, duration * 0.02)))
  );
}

function readBookSpeed(key: string | null): number | null {
  if (!key) return null;
  try {
    const value = Number(localStorage.getItem(key));
    return value >= 0.5 && value <= MAX_PLAYBACK_SPEED ? value : null;
  } catch {
    return null;
  }
}

function rangeStyle(percent: number): CSSProperties {
  return { '--range-fill': `${Math.max(0, Math.min(100, percent))}%` } as CSSProperties;
}

function PlayerSheet({
  title,
  children,
  onDismiss,
}: {
  title: string;
  children: ReactNode;
  onDismiss: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current;
    dialog?.showModal();
    return () => dialog?.close?.();
  }, []);

  return (
    <dialog
      ref={ref}
      aria-label={title}
      onCancel={(event) => {
        event.preventDefault();
        onDismiss();
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget) onDismiss();
      }}
      className="player-sheet"
    >
      <header className="flex shrink-0 items-center justify-between gap-4 px-5 pt-2">
        <h3 className="listening-title text-2xl">{title}</h3>
        <button type="button" onClick={onDismiss} aria-label={`Close ${title}`} className="grid size-12 shrink-0 place-items-center rounded-full text-[var(--text-secondary)]">
          <X aria-hidden="true" className="size-5" />
        </button>
      </header>
      <div className="min-h-0 overflow-y-auto overscroll-contain px-5 pt-2 pb-6">
        {children}
      </div>
    </dialog>
  );
}

function trackIndexAt(tracks: AudioTrack[], time: number) {
  const index = tracks.findIndex((track) => time >= track.startOffset && time < track.startOffset + track.duration);
  return index >= 0 ? index : Math.max(0, tracks.length - 1);
}

// A server-transcoded playlist uses one track for the entire recording.
// Only replace it when this browser can decode the original files directly.
function playableDownload(session: PlaybackSession, listenerId?: string) {
  if (nativeListener || session.playbackMethod !== 'hls' || !listenerId || getLastKnownUser()?.id !== listenerId) return;
  const saved = readOfflineSnapshot(listenerId).downloads.find(d => d.libraryItemId === session.libraryItemId);
  if (!saved || saved.session.duration !== session.duration || !saved.session.tracks.length) return;
  const audio = document.createElement('audio');
  if (saved.session.tracks.every(track => saved.trackUrls.includes(track.streamUrl) && audio.canPlayType(track.mimeType))) {
    return saved.session.tracks;
  }
}

export function AudioPlayer(props: Props) {
  return <ActivePlayer key={props.session.sessionId} {...props} />;
}

function ActivePlayer({
  ref,
  listenerId,
  session: requestedSession,
  book,
  bookNotesSync,
  liveUpdate,
  onUpdatePreferences,
  bookSpeed,
  onUpdateBookSpeed,
  theme = 'dark',
  onFinished,
  onRestart,
  onCancelDownload,
  onRemotePosition,
  seriesNotes,
  onSeriesNotesChanged,
  onClose,
  autoPlay = true,
  canAutoplay,
  onAutoplayBlocked,
  onAudioStarted,
  preferences,
  expanded: controlledExpanded,
  onExpandedChange,
  onRead,
  expandedNavigation,
  onPassageCheckpoint,
  onListeningPosition,
  onPlaybackStateChange,
  queue = [],
  onAddToQueue,
  onReorderQueue,
  onRemoveFromQueue,
  onClearQueue,
  onSelectQueueItem,
  onNearEnd,
  onBookEnded,
  onSelectAuthor,
  onSelectSeries,
  isOnline = true,
  pendingSyncCount = 0,
  isDownloaded = false,
  downloading = false,
  downloadProgress = 0,
  onDownload,
  onOfflineProgress,
  onOfflineClose,
}: Props) {
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const native = nativeListener;
  const [replacement, setReplacement] = useState<{ originalId: string; session: PlaybackSession }>();
  const original = replacement?.originalId === requestedSession.sessionId ? replacement.session : requestedSession;
  const opened = original.tracks[0]?.mimeType === HLS_MIME_TYPE && original.playbackMethod !== 'hls'
    ? { ...original, playbackMethod: 'hls' as const } : original;
  const [download, setDownload] = useState(() => ({
    sessionId: opened.sessionId, tracks: isDownloaded ? playableDownload(opened, listenerId) : undefined,
  }));
  const localTracks = download.sessionId === opened.sessionId ? download.tracks : undefined;
  const session = localTracks ? { ...opened, tracks: localTracks, playbackMethod: undefined } : opened;
  const nowPlayingDialogRef = useRef<HTMLDivElement | null>(null);
  const fallbackRequestRef = useRef<symbol | null>(null);
  const [reconnecting, setReconnecting] = useState(false);
  const [hlsReload, setHlsReload] = useState(0);
  const recoveryRef = useRef({
    intended: false,
    active: false,
    attempt: 0,
    stall: 0,
    retry: 0,
    deadline: 0,
  });
  const restartingRef = useRef(false);
  const sleepRewoundRef = useRef(false);
  const resumeRequestRef = useRef<AbortController | null>(null);
  const pausedAtMsRef = useRef<number | null>(null);
  const manualSeekWhilePausedRef = useRef(false);
  const finished = useRef(false);
  const [muted, setMuted] = useState(false);
  const [showCarMode, setShowCarMode] = useState(false);
  const [selectedGlossarySeries, setSelectedGlossarySeries] = useState<string | null>(null);
  const [activePanel, setActivePanel] = useState<PlayerPanel | null>(null);
  const switchingPlaylist = useRef(false);
  const nativeFinished = useRef(false);
  const iosStarted = useRef(false);
  const updateNative = useRef<(state: AndroidPlayback) => void>(() => {});
  const minimizeButton = useRef<HTMLButtonElement>(null);
  const miniLauncher = useRef<HTMLButtonElement>(null);
  const wasExpanded = useRef(false);
  const [internalExpanded, setInternalExpanded] = useState(false);
  const expanded = controlledExpanded ?? internalExpanded;
  const setExpanded = (next: boolean) => {
    setInternalExpanded(next);
    onExpandedChange?.(next);
  };
  useEffect(() => {
    if (expanded) minimizeButton.current?.focus();
    else if (wasExpanded.current) miniLauncher.current?.focus();
    wasExpanded.current = expanded;
  }, [expanded]);

  const skipBackSeconds = preferences?.skipBackSeconds ?? 15;
  const skipForwardSeconds = preferences?.skipForwardSeconds ?? 30;

  const [sheet, setSheet] = useState<PlayerPanel | 'speed' | 'sleep' | 'audio' | null>(null);
  const [controlsLocked, setControlsLocked] = useState(false);
  const isWide = useWideViewport();
  const sessionSeries = useMemo(() => {
    if (session.series && session.series.length > 0) {
      return session.series;
    }
    if (session.seriesName?.trim()) {
      return session.seriesName
        .split(',')
        .map((entry) => parseSeriesLabel(entry))
        .filter((s) => s.title.length > 0);
    }
    return [];
  }, [session.series, session.seriesName]);

  const sleepPreferences = preferences?.sleepTimer ?? DEFAULT_SLEEP_TIMER_PREFERENCES;
  const autoRewindPreferences = preferences?.autoRewind ?? DEFAULT_AUTO_REWIND_PREFERENCES;
  const adjustRemainingForSpeed = preferences?.adjustRemainingTimeForSpeed !== false;
  const customToolbar = preferences?.playerToolbarActions;
  const enabledToolbarActions = customToolbar ?? DEFAULT_PLAYER_TOOLBAR_ACTIONS;
  const audioPreferences = preferences?.audioProcessing ?? DEFAULT_AUDIO_PROCESSING_PREFERENCES;
  const audioSettings = bookAudioOverride(audioPreferences, session.libraryItemId) ?? audioPreferences.defaults;
  function applyAudioSettings(next: AudioProcessingPreferences) {
    // Resume the context from this input gesture, before the preference write.
    if (audioRef.current && allowAudioGraph) {
      const settings = bookAudioOverride(next, session.libraryItemId) ?? next.defaults;
      void getPlaybackAudioGraph(audioRef.current).applyAudioProcessing(settings);
    }
    onUpdatePreferences?.({ audioProcessing: next });
    setSheet(null);
  }

  const sidePanels = enabledToolbarActions.flatMap((action) => {
    const panel = TOOLBAR_PANELS[action];
    return panel && (panel !== 'glossary' || sessionSeries.length > 0) ? [panel] : [];
  });
  sidePanels.push('notes');
  const sideTab = activePanel && sidePanels.includes(activePanel) ? activePanel : sidePanels[0];
  function openPanel(panel: PlayerPanel) {
    if (isWide && sidePanels.includes(panel)) setActivePanel(panel);
    else setSheet(panel);
  }
  const bookmarksVisible = expanded && !controlsLocked && (sheet === 'bookmarks' || (isWide && sideTab === 'bookmarks'));
  const bookmarkPreview = useBookmarkPreview(session.tracks, bookmarksVisible);
  useEffect(() => {
    if (!expanded) {
      setSheet(null);
      setShowCarMode(false);
    }
  }, [expanded]);
  const [queueSearchQuery, setQueueSearchQuery] = useState('');
  const [queueSearchResults, setQueueSearchResults] = useState<CatalogBook[] | null>(null);
  const [queueSearching, setQueueSearching] = useState(false);
  const [queueSearchIssue, setQueueSearchIssue] = useState<string | null>(null);
  const queueLookup = useRef(0);
  const [bookmarks, setBookmarks] = useState<AudioBookmark[]>([]);
  const [bookmarksLoading, setBookmarksLoading] = useState(false);
  const [bookmarkError, setBookmarkError] = useState<string | null>(null);
  const [bookmarkTitle, setBookmarkTitle] = useState('');
  const [bookmarkSaving, setBookmarkSaving] = useState(false);
  const [fromDownload, setFromDownload] = useState(session.sessionId.startsWith('offline-'));
  const [buffering, setBuffering] = useState(false);
  const [waiting, setWaiting] = useState(false);
  useEffect(() => {
    // Avoid announcing the short waiting events normal at startup and after seeking.
    if (!buffering) {
      setWaiting(false);
      return;
    }
    const id = window.setTimeout(() => setWaiting(true), 1500);
    return () => window.clearTimeout(id);
  }, [buffering]);
  const [playing, setPlaying] = useState(false);
  const [playbackError, setPlaybackError] = useState<string | null>(null);
  const [needsTapToPlay, setNeedsTapToPlay] = useState(false);
  const [activeTrackIndex, setActiveTrackIndex] = useState(() =>
    trackIndexAt(session.tracks, session.currentTime)
  );
  const [globalTime, setGlobalTime] = useState(session.currentTime);
  const defaultSpeed = bookSpeed ?? preferences?.defaultSpeed ?? 1;
  const speedKey = listenerId
    ? `audiostream:book-speed:${encodeURIComponent(listenerId)}:${encodeURIComponent(session.libraryItemId)}`
    : null;
  const [speed, setSpeed] = useState(() => bookSpeed ?? readBookSpeed(speedKey) ?? defaultSpeed);
  const chosenSpeed = useRef(speed);
  const [rememberSpeed, setRememberSpeed] = useState(() => bookSpeed != null || readBookSpeed(speedKey) !== null);
  useEffect(() => {
    const saved = bookSpeed ?? readBookSpeed(speedKey);
    chosenSpeed.current = saved ?? defaultSpeed;
    setSpeed(chosenSpeed.current);
    setRememberSpeed(saved !== null);
  }, [speedKey, session.sessionId, defaultSpeed, bookSpeed]);
  const [sleepMinutes, setSleepMinutes] = useState('');
  const [quickBookmarkNotice, setQuickBookmarkNotice] = useState<string | null>(null);
  const creatingBookmarkRef = useRef(false);
  const loadingBookmarkChangesRef = useRef<Map<number, AudioBookmark | null> | null>(null);
  const [ambient, setAmbient] = useState<AmbientAccent>(() =>
    getFallbackAmbientAccent(session.coverUrl, theme)
  );

  const listeningStartedAt = useRef<number | null>(null);
  const unreportedListeningMs = useRef(0);
  const playAfterLoad = useRef(false);
  const stoppedForSleep = useRef(false);
  const pendingSeekRef = useRef<number | null>(null);
  const lastReportedPosition = useRef(session.currentTime);
  const latestChangeAt = useRef(0);
  const activeChapterRef = useRef<HTMLButtonElement | null>(null);
  const hasCenteredChapterRef = useRef(false);
  const syncLatestRef = useRef<(keepalive?: boolean) => void>(() => {});
  const observedPosition = useRef({ time: session.currentTime, timestamp: 0 });
  const isPlaying = useRef(false);
  const pendingUpload = useRef<PlaybackCheckpoint | null>(null);
  const lastUpload = useRef<Promise<void> | null>(null);
  const closing = useRef<Promise<void> | null>(null);

  function saveBookSpeed(value: number | null) {
    // Preserve the local 3.5x option on clients whose sync API caps speeds at 3x.
    if (value === null || value <= 3) onUpdateBookSpeed?.(session.libraryItemId, value);
    else if (bookSpeed != null && speedKey) onUpdateBookSpeed?.(session.libraryItemId, null);
    if (!speedKey) return;
    try {
      if (value === null) localStorage.removeItem(speedKey);
      else localStorage.setItem(speedKey, String(value));
    } catch {
      // Keep the selected speed for the current session when storage is unavailable.
    }
  }

  function selectSpeed(value: number) {
    chosenSpeed.current = value;
    setSpeed(value);
    if (rememberSpeed) saveBookSpeed(value);
  }

  function adjustSpeed(change: number) {
    const value = Math.min(MAX_PLAYBACK_SPEED, Math.max(0.5, chosenSpeed.current + change));
    selectSpeed(Math.round(value * 20) / 20);
  }

  useEffect(() => {
    let cancelled = false;
    const initial = getFallbackAmbientAccent(session.coverUrl, theme);
    setAmbient(initial);
    applyAmbientAccent(initial);

    void extractAmbientAccent(session.coverUrl, theme).then((extracted) => {
      if (cancelled) return;
      setAmbient(extracted);
      applyAmbientAccent(extracted);
    });

    return () => {
      cancelled = true;
      applyAmbientAccent(null);
    };
  }, [session.coverUrl, theme]);

  useEffect(() => {
    setSheet(null);
    setActivePanel(null);
    setSelectedGlossarySeries(null);
    setBookmarks([]);
    setBookmarkTitle('');
    setBookmarkError(null);
    setQuickBookmarkNotice(null);
  }, [session.libraryItemId]);

  useEffect(() => {
    if (!quickBookmarkNotice) return;
    const timeout = window.setTimeout(() => setQuickBookmarkNotice(null), 2800);
    return () => window.clearTimeout(timeout);
  }, [quickBookmarkNotice]);

  useEffect(() => {
    if (!bookmarksVisible) return;
    let cancelled = false;
    const changes = new Map<number, AudioBookmark | null>();
    loadingBookmarkChangesRef.current = changes;
    setBookmarksLoading(true);
    setBookmarkError(null);

    void api
      .listBookmarks(session.libraryItemId)
      .then((data) => {
        if (!cancelled) {
          const byTime = new Map(data.bookmarks.map((bookmark) => [bookmark.time, bookmark]));
          for (const [time, bookmark] of changes) {
            if (bookmark) byTime.set(time, bookmark);
            else byTime.delete(time);
          }
          setBookmarks([...byTime.values()].sort((a, b) => a.time - b.time));
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setBookmarkError(
            err instanceof Error ? err.message : 'Failed to load bookmarks'
          );
        }
      })
      .finally(() => {
        if (!cancelled) {
          loadingBookmarkChangesRef.current = null;
          setBookmarksLoading(false);
        }
      });

    return () => {
      cancelled = true;
      loadingBookmarkChangesRef.current = null;
    };
  }, [bookmarksVisible, session.libraryItemId]);

  function recordBookmarkChange(time: number, bookmark: AudioBookmark | null) {
    loadingBookmarkChangesRef.current?.set(time, bookmark);
    setBookmarks((previous) => {
      const others = previous.filter((entry) => entry.time !== time);
      return bookmark ? [...others, bookmark].sort((a, b) => a.time - b.time) : others;
    });
  }

  async function createBookmark(title: string, time: number): Promise<AudioBookmark | null> {
    if (creatingBookmarkRef.current) return null;
    creatingBookmarkRef.current = true;
    setBookmarkSaving(true);
    setBookmarkError(null);
    try {
      const { bookmark } = await api.createBookmark(
        session.libraryItemId,
        title.trim() || `Bookmark at ${formatTimestamp(time)}`,
        time
      );
      recordBookmarkChange(bookmark.time, bookmark);
      return bookmark;
    } catch (err) {
      setBookmarkError(
        err instanceof Error ? err.message : 'Failed to create bookmark'
      );
      return null;
    } finally {
      creatingBookmarkRef.current = false;
      setBookmarkSaving(false);
    }
  }

  async function createQuickBookmark(): Promise<AudioBookmark | null> {
    if (creatingBookmarkRef.current) return null;
    const audio = audioRef.current;
    const liveTime = audio && activeTrack && audio.readyState >= audio.HAVE_METADATA &&
      pendingSeekRef.current === null && !audio.seeking
      ? activeTrack.startOffset + audio.currentTime
      : globalTime;
    setQuickBookmarkNotice(null);
    const saved = await createBookmark('', Math.max(0, liveTime));
    setQuickBookmarkNotice(saved ? 'Bookmark saved' : 'Could not save bookmark');
    return saved;
  }

  const handleCreateBookmark = async (e: React.FormEvent) => {
    e.preventDefault();
    if (await createBookmark(bookmarkTitle, Math.max(0, globalTime))) setBookmarkTitle('');
  };

  const handleDeleteBookmark = async (time: number) => {
    setBookmarkError(null);
    try {
      await api.deleteBookmark(session.libraryItemId, time);
      recordBookmarkChange(time, null);
    } catch (err) {
      setBookmarkError(
        err instanceof Error ? err.message : 'Failed to delete bookmark'
      );
    }
  };

  async function handleRenameBookmark(time: number, title: string): Promise<boolean> {
    setBookmarkError(null);
    try {
      const { bookmark } = await api.renameBookmark(session.libraryItemId, time, title);
      recordBookmarkChange(time, bookmark);
      return true;
    } catch (err) {
      setBookmarkError(err instanceof Error ? err.message : 'Failed to rename bookmark');
      return false;
    }
  }

  const activeTrack: AudioTrack | undefined = session.tracks[activeTrackIndex];
  const usingHls = session.playbackMethod === 'hls';
  const nativeWebKitHls = usingHls && (
    navigator.vendor === 'Apple Computer, Inc.' || /iPhone|iPad|iPod/.test(navigator.userAgent)
  );
  const allowAudioGraph = !native && !nativeWebKitHls;
  useEffect(() => {
    if (audioRef.current && allowAudioGraph) {
      void getPlaybackAudioGraph(audioRef.current).applyAudioProcessing(audioSettings);
    }
  }, [audioSettings, allowAudioGraph, usingHls]);

  const chapters = useMemo(
    () => sortChaptersNaturally(session.chapters),
    [session.chapters]
  );

  const activeChapterIndex = useMemo(
    () => findChapterIndex(chapters, globalTime),
    [globalTime, chapters]
  );

  const activeChapter =
    activeChapterIndex >= 0 ? chapters[activeChapterIndex] : null;
  const chaptersPanelVisible = expanded && !controlsLocked && (sheet === 'chapters' || (isWide && sideTab === 'chapters'));
  useEffect(() => {
    if (!chaptersPanelVisible) {
      hasCenteredChapterRef.current = false;
      return;
    }
    const activeEl = activeChapterRef.current;
    if (!activeEl) return;
    activeEl.scrollIntoView?.({
      block: 'center',
      behavior: hasCenteredChapterRef.current && !window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ? 'smooth' : 'auto',
    });
    hasCenteredChapterRef.current = true;
  }, [chaptersPanelVisible, activeChapterIndex, session.libraryItemId]);

  const sessionAuthors = useMemo(() => {
    if (session.authors && session.authors.length > 0) {
      return session.authors;
    }
    if (session.authorName && session.authorName !== 'Unknown Author') {
      return session.authorName
        .split(',')
        .map((a) => a.trim())
        .filter(Boolean);
    }
    return [];
  }, [session.authors, session.authorName]);
  function observePosition(time: number) {
    if (time === observedPosition.current.time) return;
    const timestamp = Math.max(Date.now(), observedPosition.current.timestamp + 1, latestChangeAt.current + 1);
    observedPosition.current = { time, timestamp };
  }

  function startListening() {
    listeningStartedAt.current ??= performance.now();
  }

  function stopListening() {
    if (listeningStartedAt.current === null) return;
    unreportedListeningMs.current += performance.now() - listeningStartedAt.current;
    listeningStartedAt.current = null;
  }

  function takeListeningSeconds() {
    if (listeningStartedAt.current !== null) {
      const now = performance.now();
      unreportedListeningMs.current += now - listeningStartedAt.current;
      listeningStartedAt.current = now;
    }
    const seconds = unreportedListeningMs.current / 1000;
    unreportedListeningMs.current = 0;
    return seconds;
  }

  function takeCheckpoint(time: number, checkFinish = false): PlaybackCheckpoint | undefined {
    const isFinished = checkFinish && !finished.current &&
      (time >= session.duration || (preferences?.autoFinishNearEnd !== false && shouldAutoFinish(chapters, session.duration, time)));
    if (isFinished) finished.current = true;
    const timeListened = takeListeningSeconds();
    if (!isFinished && time === lastReportedPosition.current && timeListened <= 0) return undefined;

    const timestamp = observedPosition.current.timestamp > latestChangeAt.current
      ? observedPosition.current.timestamp
      : Math.max(Date.now(), latestChangeAt.current + 1);
    const moved = time !== lastReportedPosition.current && observedPosition.current.timestamp > 0;
    observedPosition.current = { time, timestamp };
    if (moved) onPassageCheckpoint?.(time, timestamp);
    onListeningPosition?.(session, time, timestamp);
    if (isFinished) onFinished?.(session.libraryItemId);
    lastReportedPosition.current = time;
    latestChangeAt.current = timestamp;
    return {
      libraryItemId: session.libraryItemId,
      sessionId: session.sessionId,
      currentTime: time,
      timeListened,
      ...(isFinished && { isFinished: true }),
      duration: session.duration,
      timestamp,
    };
  }

  function syncProgress(time: number, keepalive = false, checkFinish = false) {
    if (native || closing.current || finished.current) return;
    const info = takeCheckpoint(time, checkFinish);
    if (!info) {
      if (keepalive && pendingUpload.current) onOfflineProgress?.(pendingUpload.current);
      return;
    }
    const { timestamp } = info;
    if (keepalive || navigator.onLine === false) onOfflineProgress?.(info);
    if (navigator.onLine === false) return;

    pendingUpload.current = info;
    const upload = session.sessionId.startsWith('offline-')
      ? info.isFinished ? api.markFinished(session.libraryItemId, timestamp, listenerId)
        : api.syncItemProgress(session.libraryItemId, time, session.duration, timestamp, listenerId, keepalive)
      : api.syncSession(session.sessionId, time, info.timeListened, session.duration, {
        libraryItemId: session.libraryItemId, changedAt: timestamp, listenerId, keepalive,
        finishedLibraryItemId: info.isFinished ? session.libraryItemId : undefined,
      });
    lastUpload.current = upload.then((result) => {
      if (!result.position || result.changedAt === undefined) return;
      const { currentTime, lastUpdate } = result.position;
      if (listenerId && isDownloaded) {
        void writeOfflinePlaybackPosition(listenerId, session.libraryItemId, {
          currentTime, lastUpdate, changedAt: result.changedAt,
        });
      }
      if (!closing.current && result.applied === false && observedPosition.current.timestamp === timestamp) {
        lastReportedPosition.current = currentTime;
        seekToGlobal(currentTime, false);
      }
    }).catch(() => { if (!keepalive) onOfflineProgress?.(info); }).finally(() => {
      if (pendingUpload.current === info) pendingUpload.current = null;
    });
  }

  function captureLatestPosition(audio = audioRef.current) {
    if (native) {
      const state = readAndroidPlayback();
      if (state?.itemId === session.libraryItemId && Number.isFinite(state.position) &&
          (!iosListener || state.session?.sessionId === session.sessionId)) observePosition(state.position);
    } else if (isPlaying.current && audio && activeTrack && pendingSeekRef.current === null) {
      observePosition(activeTrack.startOffset + audio.currentTime);
    }
    return observedPosition.current;
  }

  function closePlayback(audio = audioRef.current) {
    if (closing.current) return closing.current;
    if (native) return Promise.resolve();
    recoveryRef.current.intended = false;
    cancelStreamRecovery();
    const { time } = captureLatestPosition(audio);
    stopListening();
    if (session.sessionId.startsWith('offline-')) {
      syncProgress(time, true, isPlaying.current);
      closing.current = Promise.resolve();
    } else {
      const latest = takeCheckpoint(time, isPlaying.current && !fallbackRequestRef.current);
      const { sessionId, libraryItemId } = session;
      const checkpoint = latest && {
        currentTime: latest.currentTime, timeListened: latest.timeListened, duration: latest.duration,
      };
      const timestamp = latest?.timestamp ?? Date.now();
      const deferClose = () => onOfflineClose?.({
        sessionId, libraryItemId, timestamp,
        checkpoint: latest?.isFinished && checkpoint ? { ...checkpoint, isFinished: true } : checkpoint,
      });
      if (navigator.onLine === false) {
        deferClose();
        closing.current = Promise.resolve();
      } else {
        closing.current = Promise.resolve(lastUpload.current).then(async () => {
          try {
            await api.closeSession(sessionId, listenerId, checkpoint && {
              ...checkpoint, libraryItemId, changedAt: timestamp,
              finishedLibraryItemId: latest?.isFinished ? libraryItemId : undefined,
            });
          } catch {
            deferClose();
          }
        });
      }
    }
    isPlaying.current = false;
    playAfterLoad.current = false;
    audioRef.current?.pause();
    return closing.current;
  }

  function seekToGlobal(targetTime: number, report = true) {
    if (report) finished.current = false;
    if (report && (!isPlaying.current || audioRef.current?.paused)) manualSeekWhilePausedRef.current = true;
    const clamped = Math.max(0, Math.min(session.duration, targetTime));
    const targetIdx = trackIndexAt(session.tracks, clamped);
    const track = session.tracks[targetIdx];
    setActiveTrackIndex(targetIdx);
    setGlobalTime(clamped);
    native?.control(session.libraryItemId, 'seek', clamped);
    if (audioRef.current && track) {
      const localTime = Math.max(0, clamped - track.startOffset);
      // A skip during preload supersedes the initial resume point.
      if (pendingSeekRef.current !== null) pendingSeekRef.current = localTime;
      if (track.ino !== activeTrack?.ino || (session.playbackMethod === 'hls' && audioRef.current.readyState === 0)) {
        stopListening();
        if (track.ino !== activeTrack?.ino) {
          playAfterLoad.current ||= isPlaying.current || !audioRef.current.paused;
        }
        pendingSeekRef.current = localTime;
      } else if (audioRef.current.currentTime !== localTime) {
        stopListening();
        audioRef.current.currentTime = localTime;
      }
    }
    if (report) {
      observePosition(clamped);
      syncProgress(clamped);
    } else {
      observedPosition.current = { time: clamped, timestamp: latestChangeAt.current };
    }
  }

  const sleepSession = useMemo(() => ({ ...session, chapters }), [session, chapters]);
  const sleep = useSleepTimer({
    audioRef,
    session: sleepSession,
    position: globalTime,
    chapterIndex: activeChapterIndex,
    playing: playing || reconnecting,
    speed,
    bedtime: sleepPreferences.bedtime,
    shakeToReset: sleepPreferences.shakeToReset,
    allowAudioGraph,
    onExpire: pauseForSleep,
  });
  const sleepUntilMs = sleep.timer?.mode === 'timed' ? sleep.timer.deadline : null;
  const sleepChapter = sleep.timer?.mode === 'chapters' ? sleep.timer : null;
  const sleepRemaining = Math.ceil(sleep.remainingMs / 1000);

  function pauseForSleep() {
    stoppedForSleep.current = true;
    cancelStreamRecovery();
    recoveryRef.current.intended = false;
    playAfterLoad.current = false;
    const audio = audioRef.current;
    const position = audio && activeTrack && pendingSeekRef.current === null
      ? activeTrack.startOffset + audio.currentTime : globalTime;
    native?.control(session.libraryItemId, 'pause', 0);
    audio?.pause();
    stopListening();
    isPlaying.current = false;
    setPlaying(false);
    if (sleepPreferences.rewindSeconds > 0) {
      sleepRewoundRef.current = true;
      seekToGlobal(position - sleepPreferences.rewindSeconds);
      playAfterLoad.current = false;
    } else {
      observePosition(position);
      syncProgress(position);
    }
  }

  function adoptRemotePosition(remote: PlaybackPosition & { isFinished?: boolean }) {
    const audio = audioRef.current;
    const local = {
      currentTime: observedPosition.current.time,
      lastUpdate: observedPosition.current.timestamp || session.positionUpdatedAt || session.positionLastUpdate || session.positionChangedAt || 0,
    };
    if (!audio?.paused || audio.seeking || isPlaying.current || finished.current ||
      manualSeekWhilePausedRef.current || fallbackRequestRef.current || recoveryRef.current.active ||
      !shouldAdoptServerAtCachedStart(local, remote) || isAtPlaybackEnd(remote.currentTime, session.duration)) return;
    pausedAtMsRef.current = null;
    latestChangeAt.current = remote.lastUpdate;
    lastReportedPosition.current = remote.currentTime;
    seekToGlobal(remote.currentTime, false);
    onRemotePosition?.({ currentTime: remote.currentTime, lastUpdate: remote.lastUpdate });
    return trackIndexAt(session.tracks, remote.currentTime) !== activeTrackIndex;
  }

  useEffect(() => {
    if (!liveUpdate || !audioRef.current?.paused || closing.current) return;
    if (liveUpdate.type === 'progress') {
      if (liveUpdate.libraryItemId === session.libraryItemId && liveUpdate.sessionId !== session.sessionId) adoptRemotePosition(liveUpdate);
      return;
    }
    const controller = new AbortController();
    const revision = observedPosition.current;
    const deadline = window.setTimeout(() => controller.abort(), 1500);
    void api.getItemProgress(session.libraryItemId, controller.signal).then(({ progress }) => {
      if (!controller.signal.aborted && progress && observedPosition.current === revision) adoptRemotePosition(progress);
    }).catch(() => {}).finally(() => window.clearTimeout(deadline));
    return () => { controller.abort(); window.clearTimeout(deadline); };
  }, [liveUpdate, session.libraryItemId, session.sessionId]);

  async function resume(checkPosition = true) {
    if (checkPosition && onRestart && (finished.current || isAtPlaybackEnd(globalTime, session.duration))) {
      if (restartingRef.current) return;
      restartingRef.current = true;
      try {
        await closePlayback();
        await onRestart();
      } finally { restartingRef.current = false; }
      return;
    }
    const audio = audioRef.current;
    if (fallbackRequestRef.current || resumeRequestRef.current || (!native && !audio?.paused)) return;
    if (playbackError && !native) { tryAgain(); return; }
    sleep.preparePlayback();
    if (audio && allowAudioGraph) void getPlaybackAudioGraph(audio).applyAudioProcessing(audioSettings);
    // Only consult the server when a timestamp can arbitrate an actual conflict.
    // Never block a local handoff, a track change or an explicit seek on this request.
    if (checkPosition && audio && isOnline && navigator.onLine && !manualSeekWhilePausedRef.current &&
        session.passageTime === undefined && (session.positionUpdatedAt || session.positionLastUpdate || observedPosition.current.timestamp)) {
      const controller = new AbortController();
      const current = observedPosition.current;
      resumeRequestRef.current = controller;
      const deadline = window.setTimeout(() => controller.abort(), 1500);
      try {
        const { progress } = await api.getItemProgress(session.libraryItemId, controller.signal);
        if (!controller.signal.aborted && audioRef.current === audio && !closing.current && progress &&
            observedPosition.current === current && adoptRemotePosition(progress)) {
          playAfterLoad.current = true;
          return;
        }
      } catch {
        // The local checkpoint is still playable.
      } finally {
        window.clearTimeout(deadline);
        if (resumeRequestRef.current === controller) resumeRequestRef.current = null;
      }
      if (audioRef.current !== audio || closing.current || current !== observedPosition.current && manualSeekWhilePausedRef.current) return;
    }
    if (checkPosition && pausedAtMsRef.current !== null) {
      const currentTime = observedPosition.current.time;
      const { rewindSeconds, targetTime } = computeAutoRewind({
        currentTime,
        pauseDurationMs: Math.max(0, Date.now() - pausedAtMsRef.current),
        preferences: autoRewindPreferences,
        chapterStart: chapters[findChapterIndex(chapters, currentTime)]?.start ?? null,
        manualSeekWhilePaused: manualSeekWhilePausedRef.current,
      });
      pausedAtMsRef.current = null;
      manualSeekWhilePausedRef.current = false;
      if (rewindSeconds > 0) {
        seekToGlobal(targetTime, false);
        if (audio && trackIndexAt(session.tracks, targetTime) !== activeTrackIndex) {
          playAfterLoad.current = true;
          return;
        }
      }
    }
    if (native) {
      native.control(session.libraryItemId, 'play', 0);
      return;
    }
    await playAudio();
  }

  async function playAudio() {
    const audio = audioRef.current;
    if (!audio || fallbackRequestRef.current) return;
    recoveryRef.current.intended = true;
    try {
      await audio.play();
      setNeedsTapToPlay(false);
    } catch (error) {
      if (audio !== audioRef.current || closing.current) return;
      if (audio.error || (error instanceof DOMException && error.name === 'NotSupportedError')) {
        handleMediaError(audio.error?.code);
      } else if (!(error instanceof DOMException && error.name === 'AbortError')) {
        recoveryRef.current.intended = false;
        cancelStreamRecovery();
        setNeedsTapToPlay(true);
      }
    }
  }

  function cancelStreamRecovery() {
    const recovery = recoveryRef.current;
    window.clearTimeout(recovery.stall);
    window.clearTimeout(recovery.retry);
    window.clearTimeout(recovery.deadline);
    recovery.stall = recovery.retry = recovery.deadline = 0;
    recovery.active = false;
    recovery.attempt = 0;
    setReconnecting(false);
  }

  function retryStream() {
    const recovery = recoveryRef.current;
    if (!recovery.intended || recovery.retry || fallbackRequestRef.current) return;
    window.clearTimeout(recovery.stall);
    window.clearTimeout(recovery.deadline);
    recovery.stall = recovery.deadline = 0;
    const delay = STREAM_RETRY_DELAYS_MS[recovery.attempt];
    if (delay === undefined || !activeTrack) {
      showPlaybackError(STREAM_INTERRUPTED);
      return;
    }

    const position = captureLatestPosition().time;
    stopListening();
    recovery.active = true;
    recovery.attempt++;
    setPlaying(false);
    setReconnecting(true);
    recovery.retry = window.setTimeout(() => {
      recovery.retry = 0;
      const audio = audioRef.current;
      if (!audio) return;
      pendingSeekRef.current = Math.max(0, position - activeTrack.startOffset);
      recovery.deadline = window.setTimeout(retryStream, STREAM_RETRY_TIMEOUT_MS);
      if (usingHls) {
        setHlsReload((reload) => reload + 1);
      } else {
        audio.load();
        void playAudio();
      }
    }, delay);
  }

  function monitorStall() {
    const recovery = recoveryRef.current;
    if (!recovery.intended || recovery.active || recovery.stall || fallbackRequestRef.current) return;
    recovery.stall = window.setTimeout(retryStream, STREAM_STALL_MS);
  }

  function showPlaybackError(reason = PLAYBACK_UNAVAILABLE) {
    cancelStreamRecovery();
    recoveryRef.current.intended = false;
    stopListening();
    if (audioRef.current && !audioRef.current.paused) audioRef.current.pause();
    setPlaying(false);
    setNeedsTapToPlay(false);
    onAutoplayBlocked?.();
    setPlaybackError(reason);
  }

  function handleMediaError(code?: number) {
    if (code === 1 || fallbackRequestRef.current || playbackError || closing.current) return;
    if (code === 2 || !navigator.onLine) {
      retryStream();
    } else if (usingHls || session.sessionId.startsWith('offline-')) {
      showPlaybackError();
    } else {
      void requestTranscodedStream();
    }
  }

  async function requestTranscodedStream() {
    const request = Symbol();
    const position = captureLatestPosition();
    cancelStreamRecovery();
    fallbackRequestRef.current = request;
    resumeRequestRef.current?.abort();
    stopListening();
    setPlaying(false);
    setNeedsTapToPlay(false);
    setReconnecting(true);
    const controller = new AbortController();
    const deadline = window.setTimeout(() => controller.abort(), 25_000);
    try {
      await closePlayback();
      if (fallbackRequestRef.current !== request) return;
      const { session: next } = await api.startPlay(session.libraryItemId, undefined, false, controller.signal, true);
      if (fallbackRequestRef.current !== request || (next.playbackMethod !== 'hls' && next.tracks[0]?.mimeType !== HLS_MIME_TYPE)) {
        void api.closeSession(next.sessionId, listenerId, { preserveProgress: true }).catch(() => {});
        if (fallbackRequestRef.current === request) showPlaybackError();
        return;
      }
      setReplacement({
        originalId: requestedSession.sessionId,
        session: (next.positionUpdatedAt ?? 0) < position.timestamp
          ? { ...next, currentTime: Math.min(position.time, next.duration), positionUpdatedAt: position.timestamp } : next,
      });
    } catch {
      if (fallbackRequestRef.current === request) showPlaybackError();
    } finally {
      window.clearTimeout(deadline);
      if (fallbackRequestRef.current === request) fallbackRequestRef.current = null;
    }
  }

  function tryAgain() {
    setPlaybackError(null);
    recoveryRef.current.intended = true;
    if (navigator.onLine && !session.sessionId.startsWith('offline-') && (usingHls || playbackError === PLAYBACK_UNAVAILABLE)) {
      void requestTranscodedStream();
    } else retryStream();
  }

  useEffect(() => () => {
    fallbackRequestRef.current = null;
    resumeRequestRef.current?.abort();
    resumeRequestRef.current = null;
    recoveryRef.current.intended = false;
    cancelStreamRecovery();
  }, [session.sessionId]);

  useImperativeHandle(ref, () => ({
    dismissSheet: () => {
      if (showCarMode) { setShowCarMode(false); return true; }
      if (!sheet) return false;
      setSheet(null);
      return true;
    },
    resume: () => void resume(),
    close: closePlayback,
    passagePosition: captureLatestPosition,
    applyPosition: (libraryItemId, currentTime, rejectedAt) => {
      if (libraryItemId !== session.libraryItemId || observedPosition.current.timestamp > rejectedAt) return;
      // A fresh Home or server checkpoint is already the intended resume point.
      pausedAtMsRef.current = null;
      latestChangeAt.current = rejectedAt;
      lastReportedPosition.current = currentTime;
      seekToGlobal(currentTime, false);
    },
  }));

  async function togglePlay() {
    if (native) {
      if (playing) native.control(session.libraryItemId, 'pause', 0);
      else await resume();
      return;
    }
    const audio = audioRef.current;
    if (!audio) return;
    if (recoveryRef.current.active) {
      recoveryRef.current.intended = false;
      cancelStreamRecovery();
      audio.pause();
      return;
    }
    if (playAfterLoad.current) {
      playAfterLoad.current = false;
      audio.pause();
      setPlaying(false);
    } else if (audio.paused) {
      await resume();
    } else {
      audio.pause();
    }
  }

  useEffect(() => {
    const audio = audioRef.current;
    if (!audio || !isDownloaded || localTracks) return;
    const tracks = playableDownload(opened, listenerId);
    if (!tracks) return;
    const time = pendingSeekRef.current ?? audio.currentTime;
    const index = trackIndexAt(tracks, time);
    stopListening();
    switchingPlaylist.current = true;
    playAfterLoad.current = isPlaying.current || !audio.paused;
    pendingSeekRef.current = Math.max(0, time - tracks[index].startOffset);
    setPlaybackError(null);
    setGlobalTime(time);
    setActiveTrackIndex(index);
    cancelStreamRecovery();
    setDownload({ sessionId: opened.sessionId, tracks });
  }, [isDownloaded, localTracks, opened, listenerId]);

  // A request started before the download finished still reads the server.
  // Switch the existing session to cached bytes at the same track offset.
  useEffect(() => {
    const audio = audioRef.current;
    const path = activeTrack?.streamUrl;
    if (!audio || !path || session.playbackMethod === 'hls') return;
    const previous = audio.getAttribute('src');
    const streaming = previous === path;
    const attach = (url: string) => {
      if (url !== path) cancelStreamRecovery();
      setFromDownload(url.startsWith('blob:') || url === path + '?downloaded');
      if (audio.getAttribute('src') === url) return;
      const replacing = streaming || previous === path + '?downloaded' ||
        (!isDownloaded && previous?.startsWith('blob:'));
      if (replacing) pendingSeekRef.current ??= audio.currentTime;
      const resumePlayback = replacing && (isPlaying.current || !audio.paused);
      audio.src = url;
      if (resumePlayback) {
        void audio.play().catch(error => {
          if (error?.name !== 'AbortError') setNeedsTapToPlay(true);
        });
      }
    };

    if (!isDownloaded || !path.startsWith('/api/player/stream/')) {
      attach(path);
      return;
    }
    if (navigator.serviceWorker?.controller) {
      // A fresh URL bypasses the previous media request. The worker looks up
      // completed downloads by pathname and serves ranges from the cache.
      attach(path + '?downloaded');
      return;
    }
    if (!listenerId || !URL.createObjectURL) {
      attach(path);
      return;
    }
    if (!streaming) audio.removeAttribute('src');
    let cancelled = false;
    let localUrl: string | undefined;
    void readDownloadedTrack(listenerId, session.libraryItemId, path).then(blob => {
      if (cancelled) return;
      if (blob) localUrl = URL.createObjectURL(blob);
      attach(localUrl ?? path);
    }).catch(() => { if (!cancelled) attach(path); });
    return () => {
      cancelled = true;
      if (localUrl) URL.revokeObjectURL(localUrl);
    };
  }, [activeTrack?.streamUrl, isDownloaded, listenerId, session.libraryItemId, session.playbackMethod]);

  // Initialize playback when session changes
  useEffect(() => {
    // The previous effect cleaned up HLS. Keep the existing listening clock,
    // pending seek and progress journal when only the audio source changed.
    if (switchingPlaylist.current) {
      switchingPlaylist.current = false;
      return;
    }
    const retrying = usingHls && recoveryRef.current.active;
    const initialPosition = retrying ? observedPosition.current.time : session.currentTime;
    if (!retrying) {
      finished.current = false;
      pausedAtMsRef.current = null;
      manualSeekWhilePausedRef.current = false;
      sleepRewoundRef.current = false;
      stoppedForSleep.current = false;
      setGlobalTime(session.currentTime);
    }
    const initialTrackIndex = trackIndexAt(session.tracks, session.currentTime);
    setActiveTrackIndex(initialTrackIndex);
    if (!retrying) {
      lastReportedPosition.current = session.currentTime;
      observedPosition.current = { time: session.currentTime, timestamp: 0 };
      latestChangeAt.current = 0;
      playAfterLoad.current = false;
      pendingUpload.current = null;
      lastUpload.current = null;
      closing.current = null;
      isPlaying.current = false;
      setControlsLocked(false);
      listeningStartedAt.current = null;
      unreportedListeningMs.current = 0;
      setPlaybackError(null);
      setReconnecting(false);
    }
    if (native) {
      nativeFinished.current = false;
      iosStarted.current = false;
      const shouldPlay = autoPlay && (canAutoplay?.() ?? true);
      if (autoPlay && !shouldPlay) {
        onAutoplayBlocked?.();
        return;
      }
      if (iosListener) iosListener.openSession(session, shouldPlay, Boolean(canAutoplay && shouldPlay));
      else if (session.passageTime !== undefined && window.AudioStreamAndroid?.openSession) {
        window.AudioStreamAndroid.openSession(JSON.stringify(session), shouldPlay, !session.sessionId.startsWith('offline-'));
      } else native.openBook(session.libraryItemId, session.title, shouldPlay, !session.sessionId.startsWith('offline-'),
        canAutoplay && shouldPlay ? JSON.stringify(session) : '');
      native.control(session.libraryItemId, 'speed', speed);
      return;
    }
    const audio = audioRef.current;
    const track = session.tracks[initialTrackIndex];
    if (!audio || !track) return;

    const initialLocal = Math.max(0, initialPosition - track.startOffset);
    pendingSeekRef.current = initialLocal;
    audio.playbackRate = speed;

    let cancelled = false;
    const startPlayback = () => {
      if (retrying || (autoPlay && (canAutoplay?.() ?? true))) {
        recoveryRef.current.intended = true;
        if (!retrying && session.sessionId.startsWith('offline-') && session.positionUpdatedAt) {
          void resume();
          return;
        }
        audio.play()
          .then(() => { if (!cancelled) setNeedsTapToPlay(false); })
          .catch(error => {
            if (!cancelled && error?.name !== 'AbortError') {
              if (audio.error || error?.name === 'NotSupportedError') handleMediaError(audio.error?.code);
              else { onAutoplayBlocked?.(); setNeedsTapToPlay(true); }
            }
          });
      } else {
        if (autoPlay) onAutoplayBlocked?.();
        audio.pause();
        setPlaying(false);
        setNeedsTapToPlay(false);
      }
    };
    if (session.playbackMethod !== 'hls') {
      if (!audio.hasAttribute('src')) playAfterLoad.current = autoPlay && (canAutoplay?.() ?? true);
      else startPlayback();
      return () => { cancelled = true; };
    }

    let hls: HlsClient | undefined;
    let nativeHls = false;
    const startNativeHls = () => {
      if (!audio.canPlayType('application/vnd.apple.mpegurl')) return false;
      nativeHls = true;
      audio.src = track.streamUrl;
      startPlayback();
      return true;
    };
    const failStream = () => {
      if (cancelled) return;
      onAutoplayBlocked?.();
      stopListening();
      setPlaybackError('Audiobookshelf streaming could not start or was interrupted.');
    };
    void import('hls.js').then(({ default: Hls }) => {
      if (cancelled) return;
      if (!Hls.isSupported()) {
        if (!startNativeHls()) {
          onAutoplayBlocked?.();
          setPlaybackError('This browser cannot play Audiobookshelf HLS streams.');
        }
        return;
      }
      // Browsers may advertise native HLS but abort when an ABS segment needs a retry.
      hls = new Hls({
        startPosition: pendingSeekRef.current ?? initialLocal,
        fragLoadPolicy: {
          default: {
            ...Hls.DefaultConfig.fragLoadPolicy.default,
            // ABS can return 404 while FFmpeg generates or restarts at a sought segment.
            errorRetry: {
              maxNumRetry: 8,
              retryDelayMs: 500,
              maxRetryDelayMs: 3000,
              shouldRetry: (config, count, _isTimeout, response, retry) =>
                retry || (response?.code === 404 && count < (config?.maxNumRetry ?? 0)),
            },
          },
        },
      });
      hls.on(Hls.Events.ERROR, (_event, error) => {
        if (error.fatal) failStream();
      });
      hls.on(Hls.Events.MEDIA_ATTACHED, startPlayback);
      hls.loadSource(track.streamUrl);
      hls.attachMedia(audio);
    }).catch(() => {
      if (!cancelled && !startNativeHls()) failStream();
    });
    return () => {
      cancelled = true;
      hls?.destroy();
      if (nativeHls) {
        audio.removeAttribute('src');
        audio.load();
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session.sessionId, session.playbackMethod, hlsReload]);

  // Apply playback speed
  useEffect(() => {
    native?.control(session.libraryItemId, 'speed', speed);
    if (audioRef.current) {
      audioRef.current.muted = muted;
      audioRef.current.preservesPitch = true;
      audioRef.current.playbackRate = speed;
    }
  }, [speed, muted, native, session.libraryItemId, usingHls]);

  useEffect(() => {
    onPlaybackStateChange?.({
      playing,
      globalTime,
      speed,
    });
  }, [playing, globalTime, speed, onPlaybackStateChange]);

  useEffect(() => {
    // HLS can hand off to a new element inside the same session. Retain
    // the latest element here for the final checkpoint after ref teardown.
    const audio = audioRef.current;
    syncLatestRef.current = (keepalive) => {
      syncProgress(captureLatestPosition(audio).time, keepalive);
    };
  });

  usePlaybackSessionSync(session.sessionId, playing && !native, syncLatestRef, audioRef, closePlayback);

  updateNative.current = (state) => {
    if (!native || state.itemId !== session.libraryItemId) return;
    if (iosListener && state.session?.sessionId !== session.sessionId) return;
    setPlaybackError(state.error);
    if (Number.isFinite(state.position)) {
      const moved = state.position !== observedPosition.current.time;
      observePosition(state.position);
      if (state.playing !== playing || (moved && !state.playing && state.session && !state.error)) {
        onListeningPosition?.(session, state.position, Date.now());
      }
    }
    if (state.playing && !isPlaying.current) {
      stoppedForSleep.current = false;
      sleep.beginPlayback();
    } else if (isPlaying.current && !state.playing) {
      pausedAtMsRef.current = Date.now();
      manualSeekWhilePausedRef.current = false;
    }
    isPlaying.current = state.playing;
    setGlobalTime(state.position);
    if (state.fromDownload !== undefined) setFromDownload(state.fromDownload);
    setPlaying(state.playing);
    if (state.autoplayBlocked || (state.error && !state.started)) {
      onAutoplayBlocked?.();
    } else if (iosListener ? state.started && !iosStarted.current : state.playing) {
      iosStarted.current = true;
      onAudioStarted?.();
    }
    setNeedsTapToPlay(false);
    if (sleep.checkChapter(state.position)) return;
    const remaining = session.duration - state.position;
    if (!state.finished && session.duration > 0 && (
      state.position / session.duration >= 0.9 || (session.duration > 900 && remaining <= 900)
    )) onNearEnd?.({ globalTime: state.position, duration: session.duration });
    if (state.finished && !nativeFinished.current && !stoppedForSleep.current) {
      nativeFinished.current = true;
      onBookEnded?.();
    } else if (!state.finished) nativeFinished.current = false;
  };
  useEffect(() => {
    if (!native) return;
    const current = readAndroidPlayback();
    if (current) updateNative.current(current);
    return subscribeAndroidPlayback((state) => updateNative.current(state));
  }, [native, session.libraryItemId]);

  useEffect(() => {
    native?.control(session.libraryItemId, 'sleep', sleepUntilMs ?? 0);
  }, [native, session.libraryItemId, sleepUntilMs]);

  useEffect(() => {
    native?.control(session.libraryItemId, 'chapterSleep', sleep.chapterEnd ?? -1);
  }, [native, session.libraryItemId, sleep.chapterEnd]);

  function startSleepCountdown(minutes: number) {
    sleep.armMinutes(minutes);
    setSheet(null);
  }

  function sleepAtChapterEnd(count: number) {
    sleep.armChapters(count);
    setSheet(null);
  }

  // Lock-screen mediaSession controls
  useEffect(() => {
    if (native) return;
    const ms = navigator.mediaSession;
    if (!ms) return;

    const metadataInit: MediaMetadataInit = {
      title: session.title,
      artist: session.authorName,
      album:
        activeChapter?.title ??
        session.seriesName ??
        session.narratorName ??
        'AudioStream',
      artwork: [{ src: session.coverUrl, sizes: '512x512', type: 'image/jpeg' }],
    };
    if (typeof MediaMetadata !== 'undefined') {
      ms.metadata = new MediaMetadata(metadataInit);
    }

    ms.playbackState = playing ? 'playing' : 'paused';

    if (session.duration > 0 && typeof ms.setPositionState === 'function') {
      try {
        ms.setPositionState({
          duration: session.duration,
          playbackRate: speed,
          position: Math.max(0, Math.min(session.duration, globalTime)),
        });
      } catch {
        // Ignore invalid position state on browsers with strict constraints
      }
    }

    const safeSetHandler = (
      action: MediaSessionAction,
      handler: MediaSessionActionHandler | null
    ) => {
      try {
        ms.setActionHandler(action, handler);
      } catch {
        // Ignore unsupported MediaSessionAction
      }
    };

    safeSetHandler('play', () => {
      void audioRef.current?.play().then(() => setNeedsTapToPlay(false)).catch(() => setNeedsTapToPlay(true));
    });
    safeSetHandler('pause', () => {
      playAfterLoad.current = false;
      audioRef.current?.pause();
    });
    safeSetHandler('seekbackward', (details) => {
      seekToGlobal(globalTime - (details?.seekOffset ?? skipBackSeconds));
    });
    safeSetHandler('seekforward', (details) => {
      seekToGlobal(globalTime + (details?.seekOffset ?? skipForwardSeconds));
    });
    safeSetHandler('seekto', (details) => {
      if (typeof details?.seekTime === 'number' && Number.isFinite(details.seekTime)) seekToGlobal(details.seekTime);
    });
    safeSetHandler('previoustrack', handlePreviousChapter);
    safeSetHandler('nexttrack', handleNextChapter);

    return () => {
      safeSetHandler('play', null);
      safeSetHandler('pause', null);
      safeSetHandler('seekbackward', null);
      safeSetHandler('seekforward', null);
      safeSetHandler('seekto', null);
      safeSetHandler('previoustrack', null);
      safeSetHandler('nexttrack', null);
    };
  });

  function handlePreviousChapter() {
    if (!activeChapter) {
      seekToGlobal(0);
      return;
    }
    if (globalTime - activeChapter.start > 3 || activeChapterIndex <= 0) {
      seekToGlobal(activeChapter.start);
      return;
    }
    seekToGlobal(chapters[activeChapterIndex - 1].start);
  }

  function handleNextChapter() {
    if (
      activeChapterIndex >= 0 &&
      activeChapterIndex < chapters.length - 1
    ) {
      seekToGlobal(chapters[activeChapterIndex + 1].start);
    }
  }

  function cycleCarModeSpeed() {
    const idx = CAR_MODE_SPEEDS.findIndex((s) => Math.abs(speed - s) < 0.01);
    selectSpeed(CAR_MODE_SPEEDS[(idx + 1) % CAR_MODE_SPEEDS.length]);
  }

  const handleShortcutKeyDown = useEffectEvent((event: KeyboardEvent) => {
    if (controlsLocked || showCarMode || document.querySelector('.reader-shell') || event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) {
      return;
    }
    const targetEl = event.target instanceof Element ? event.target : null;
    const activeEl = document.activeElement;
    if (
      isEditableElement(targetEl) ||
      isEditableElement(activeEl) ||
      isBlockedByDialog(targetEl, nowPlayingDialogRef.current) ||
      isBlockedByDialog(activeEl, nowPlayingDialogRef.current)
    ) {
      return;
    }
    if (event.code === 'Space' || event.key === ' ') {
      if (event.shiftKey || event.repeat) return;
      if (isInteractiveSpaceTarget(targetEl) || isInteractiveSpaceTarget(activeEl)) return;
      event.preventDefault();
      togglePlay();
      return;
    }
    if (event.key === 'ArrowLeft') {
      event.preventDefault();
      if (event.shiftKey) {
        if (!event.repeat) handlePreviousChapter();
      } else {
        seekToGlobal(globalTime - skipBackSeconds);
      }
      return;
    }
    if (event.key === 'ArrowRight') {
      event.preventDefault();
      if (event.shiftKey) {
        if (!event.repeat) handleNextChapter();
      } else {
        seekToGlobal(globalTime + skipForwardSeconds);
      }
      return;
    }
    if (event.key === '[') {
      event.preventDefault();
      adjustSpeed(-0.25);
      return;
    }
    if (event.key === ']') {
      event.preventDefault();
      adjustSpeed(0.25);
      return;
    }
    if (event.key.toLowerCase() === 'b') {
      if (event.repeat) return;
      event.preventDefault();
      void createQuickBookmark();
      return;
    }
    if (!native && event.key.toLowerCase() === 'm') {
      if (event.repeat) return;
      event.preventDefault();
      setMuted((prev) => !prev);
    }
  });

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => handleShortcutKeyDown(event);
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);
  const chapterDuration = activeChapter
    ? Math.max(1, activeChapter.end - activeChapter.start)
    : 0;
  const chapterElapsed = activeChapter
    ? Math.max(0, Math.min(chapterDuration, globalTime - activeChapter.start))
    : 0;

  const sleepLabel = sleepChapter
    ? sleepChapter.count === 1 ? 'Ch. End' : `${sleepChapter.count} Ch.`
    : sleepUntilMs
      ? formatTimestamp(sleepRemaining)
      : 'Sleep';

  const progressPct =
    session.duration > 0
      ? Math.min(100, (globalTime / session.duration) * 100)
      : 0;
  const remainingRate = adjustRemainingForSpeed ? speed : 1;
  const bookRemaining = Math.max(0, session.duration - globalTime) / remainingRate;
  const chapterRemaining = Math.max(0, chapterDuration - chapterElapsed) / remainingRate;

  const source = fromDownload ? 'On device' :
    !isOnline || waiting || playbackError ? 'Waiting for server' : 'Streaming';
  const pending = pendingSyncCount > 0 ? pendingSyncCount + ' pending sync' : '';

  const renderPanelContent = (panel: PlayerPanel) => {
    if (panel === 'queue') {
      return (
        <div className="space-y-3">
          <div className="flex items-center justify-between">
            <h3 className="text-sm font-semibold text-[var(--text-secondary)]">
              Up Next ({queue.length})
            </h3>
            <ClearQueue queue={queue} clear={onClearQueue} restore={onReorderQueue} />
          </div>

          {onAddToQueue && (
            <div className="space-y-2">
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  const trimmed = queueSearchQuery.trim();
                  if (!trimmed || queueSearching) return;
                  const request = ++queueLookup.current;
                  setQueueSearching(true);
                  setQueueSearchResults(null);
                  setQueueSearchIssue(null);
                  void api.search(trimmed).then(res => {
                    if (request !== queueLookup.current) return;
                    setQueueSearchIssue(searchWarning(res));
                    setQueueSearchResults(res.items);
                  }).catch(() => {
                    if (request === queueLookup.current) setQueueSearchIssue('Search is unavailable. Try again.');
                  }).finally(() => {
                    if (request === queueLookup.current) setQueueSearching(false);
                  });
                }}
                className="flex gap-2"
              >
                <input
                  type="search"
                  value={queueSearchQuery}
                  onChange={(e) => {
                    queueLookup.current++;
                    setQueueSearchQuery(e.target.value);
                    setQueueSearchResults(null);
                    setQueueSearching(false);
                    setQueueSearchIssue(null);
                  }}
                  placeholder="Search catalog to add..."
                  aria-label="Search catalog to add to queue"
                  className="min-w-0 flex-1 rounded-xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] px-3.5 py-2 text-sm text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none"
                />
                <button
                  type="submit"
                  disabled={queueSearching}
                  style={{
                    backgroundColor: ambient.primary,
                    color: 'var(--accent-contrast)',
                  }}
                  className="min-h-12 rounded-xl px-3.5 py-2 text-xs font-semibold shrink-0 disabled:opacity-50 cursor-pointer"
                >
                  {queueSearching ? 'Searching…' : queueSearchIssue ? 'Retry' : 'Search'}
                </button>
              </form>

              <p role="status" aria-atomic="true" className={queueSearchIssue ? 'text-sm' : 'sr-only'}>
                {queueSearchIssue ?? (queueSearchResults && `${Math.min(queueSearchResults.length, 6)} results shown`)}
              </p>
              {queueSearchResults && (!queueSearchIssue || queueSearchResults.length > 0) && (
                <div className="space-y-1.5 rounded-xl bg-[var(--bg-surface)]/50 border border-[var(--border-subtle)] p-2">
                  {queueSearchResults.length === 0 ? (
                    <p className="text-xs text-[var(--text-muted)] py-2 text-center">
                      No matching books found.
                    </p>
                  ) : (
                    queueSearchResults.slice(0, 6).map((book) => {
                      const alreadyQueued = queue.some(
                        (q) => q.book.id === book.id
                      );
                      return (
                        <div
                          key={book.id}
                          className="flex items-center justify-between gap-2 rounded-lg bg-[var(--bg-surface)] px-2.5 py-2"
                        >
                          <div className="min-w-0 flex-1">
                            <p className="text-xs font-semibold text-[var(--text-primary)] truncate">
                              {book.title}
                            </p>
                            <p className="text-[11px] text-[var(--text-secondary)] truncate">
                              {book.authors[0] ?? 'Unknown Author'}
                            </p>
                          </div>
                          <button
                            type="button"
                            disabled={alreadyQueued}
                            onClick={() => {
                              onAddToQueue(book, book.defaultEdition);
                              setQueueSearchResults(null);
                              setQueueSearchQuery('');
                              setQueueSearchIssue(null);
                            }}
                            aria-label={`Add ${book.title} to queue`}
                            className="rounded-lg border border-[var(--border-subtle)] px-2.5 py-1 text-[11px] font-semibold text-[var(--text-primary)] disabled:opacity-40 cursor-pointer shrink-0"
                          >
                            {alreadyQueued ? 'In Queue' : '+ Queue'}
                          </button>
                        </div>
                      );
                    })
                  )}
                </div>
              )}
            </div>
          )}

          {queue.length === 0 ? (
            <p className="text-xs text-[var(--text-muted)] py-8 text-center">
              Play queue is empty. Add books with + Queue or start a series.
            </p>
          ) : (
            <PlayQueueList
              queue={queue}
              onSelectQueueItem={onSelectQueueItem}
              onReorderQueue={onReorderQueue}
              onRemoveFromQueue={onRemoveFromQueue}
            />
          )}
        </div>
      );
    }

    if (panel === 'bookmarks') {
      return (
        <>
          <audio
            ref={bookmarkPreview.audioRef}
            preload="none"
            onTimeUpdate={bookmarkPreview.onTimeUpdate}
            onEnded={bookmarkPreview.onEnded}
            onError={bookmarkPreview.onError}
          />
          <div className="flex items-center justify-between">
            <h3 className="text-sm font-semibold text-[var(--text-secondary)]">
              Bookmarks ({bookmarks.length})
            </h3>
            <span className="text-xs text-[var(--text-secondary)]">
              Now at {formatTimestamp(globalTime)}
            </span>
          </div>

          <form onSubmit={handleCreateBookmark} className="flex gap-2">
            <input
              type="text"
              value={bookmarkTitle}
              onChange={(e) => setBookmarkTitle(e.target.value)}
              placeholder={`Note at ${formatTimestamp(globalTime)}`}
              aria-label="Bookmark title"
              className="min-w-0 flex-1 rounded-xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] px-3.5 py-2.5 text-sm text-[var(--text-primary)] placeholder:text-[var(--text-secondary)] focus:outline-none"
            />
            <button
              type="submit"
              disabled={bookmarkSaving}
              aria-label="Save bookmark"
              style={{
                backgroundColor: ambient.primary,
                color: 'var(--accent-contrast)',
              }}
              className="rounded-xl px-4 py-2.5 text-xs font-semibold shrink-0 disabled:opacity-50 cursor-pointer"
            >
              {bookmarkSaving ? 'Saving...' : 'Save'}
            </button>
          </form>

          {bookmarkError && (
            <p className="text-xs text-red-400">{bookmarkError}</p>
          )}
          {bookmarkPreview.error && <p role="alert" className="text-xs text-red-400">{bookmarkPreview.error}</p>}

          {bookmarksLoading ? (
            <p className="text-xs text-[var(--text-secondary)] py-4 text-center">
              Loading bookmarks...
            </p>
          ) : bookmarks.length === 0 ? (
            <p className="text-xs text-[var(--text-secondary)] py-4 text-center">
              No bookmarks yet
            </p>
          ) : (
            <div className="space-y-1.5">
              {bookmarks.map((bookmark) => (
                <AudioBookmarkRow
                  key={bookmark.time}
                  bookmark={bookmark}
                  chapter={chapters.find((chapter) => bookmark.time >= chapter.start && bookmark.time < chapter.end)}
                  previewing={bookmarkPreview.time === bookmark.time}
                  onPreview={() => bookmarkPreview.toggle(bookmark.time)}
                  onJump={() => {
                    bookmarkPreview.stop();
                    seekToGlobal(bookmark.time);
                    setSheet(null);
                  }}
                  onRename={(title) => handleRenameBookmark(bookmark.time, title)}
                  onDelete={() => {
                    if (bookmarkPreview.time === bookmark.time) bookmarkPreview.stop();
                    void handleDeleteBookmark(bookmark.time);
                  }}
                />
              ))}
            </div>
          )}
        </>
      );
    }

    if (panel === 'notes') {
      return (
        <>
          <h3 className="text-sm font-semibold text-[var(--text-secondary)]">Notes</h3>
          <BookNotes
            sync={bookNotesSync}
            key={session.libraryItemId}
            bookId={book ? bookNoteId(book) : catalogBookKey(
              session.title,
              session.authors?.[0] ?? (session.authorName === 'Unknown Author' ? '' : session.authorName.split(',')[0]),
              `abs::${session.libraryItemId}`,
            )}
          />
        </>
      );
    }

    if (panel === 'glossary') {
      return (
        <div className="space-y-3">
          {sessionSeries.length > 1 && (
            <div className="flex flex-wrap gap-1.5">
              {sessionSeries.map((s) => {
                const active =
                  (selectedGlossarySeries ?? sessionSeries[0].title) === s.title;
                return (
                  <button
                    key={s.title}
                    type="button"
                    onClick={() => setSelectedGlossarySeries(s.title)}
                    className={`rounded-xl border px-3 py-1.5 text-xs font-semibold cursor-pointer ${
                      active
                        ? 'border-[var(--accent)] bg-[var(--accent-soft)] text-[var(--text-primary)]'
                        : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)]'
                    }`}
                  >
                    {s.title}
                  </button>
                );
              })}
            </div>
          )}
          {sessionSeries.length > 0 ? (
            <SeriesCharacterGlossary
              seriesName={selectedGlossarySeries ?? sessionSeries[0].title}
              cachedNotes={seriesNotes}
              onNotesChanged={onSeriesNotesChanged}
              accentColor={ambient.primary}
            />
          ) : (
            <p className="text-xs text-[var(--text-secondary)] py-6 text-center">
              No series linked to this audiobook.
            </p>
          )}
        </div>
      );
    }

    return (
      <div className="space-y-1.5">
        <h3 className="text-sm font-semibold text-[var(--text-secondary)] mb-3">
          Chapters ({chapters.length})
        </h3>
        <ChapterList
          chapters={chapters}
          tracks={session.tracks}
          partCount={session.partCount}
          activeChapterId={activeChapter?.id ?? null}
          activeChapterRef={activeChapterRef}
          activeStyle={{
            backgroundColor: ambient.soft,
            borderColor: ambient.primary,
          }}
          onSelectChapter={(ch) => {
            seekToGlobal(ch.start);
            setSheet(null);
          }}
        />
      </div>
    );
  };

  const panelNames: Record<PlayerPanel, string> = {
    queue: 'Play Queue',
    chapters: 'Chapters',
    bookmarks: 'Bookmarks',
    notes: 'Notes',
    glossary: 'Character Glossary',
  };
  const activeSheet = sheet && sheet !== 'speed' && sheet !== 'sleep' && sheet !== 'audio' ? sheet : null;

  function renderDownload() {
    return onDownload && (
      <button
        key="download" type="button"
        onClick={() => downloading ? onCancelDownload?.() : onDownload(session.libraryItemId)}
        disabled={controlsLocked || (downloading && !onCancelDownload) || isDownloaded}
        className="grid size-12 place-items-center rounded-xl disabled:opacity-75"
        style={{
          color: isDownloaded ? '#10b981' : 'var(--text-secondary)',
        }}
        aria-label={
          downloading
            ? onCancelDownload ? `Cancel download at ${downloadProgress}%` : `Downloading ${downloadProgress}%`
            : isDownloaded
              ? 'Available offline'
              : downloadProgress > 0
                ? `Resume download (${downloadProgress}%)`
                : 'Download for offline'
        }
      >
        {downloading ? (
          <Loader2 className="w-5 h-5 animate-spin" />
        ) : isDownloaded ? (
          <CheckCircle2 className="w-5 h-5" />
        ) : (
          <Download className="w-5 h-5" />
        )}
      </button>
    );
  }

  function renderQueue() {
    return (
      <button
        disabled={controlsLocked}
        key="queue" type="button" onClick={() => openPanel('queue')}
        className="relative grid size-12 place-items-center rounded-xl"
        style={{
          color: sheet === 'queue' ? ambient.primary : 'var(--text-secondary)',
        }}
        aria-label={queue.length > 0 ? `Queue, ${queue.length} ${queue.length === 1 ? 'book' : 'books'}` : 'Queue'}
      >
        <ListOrdered className="w-5 h-5" />
        {queue.length > 0 && (
          <span
            aria-hidden="true"
            className="absolute top-[2px] right-[2px] min-w-[16px] h-[16px] px-1 rounded-full text-[10px] font-bold flex items-center justify-center"
            style={{
              backgroundColor: ambient.primary,
              color: 'var(--accent-contrast)',
            }}
          >
            {queue.length}
          </span>
        )}
      </button>
    );
  }

  function shortcut(action: PlayerToolbarAction) {
    if (isWide && TOOLBAR_PANELS[action]) return null;
    switch (action) {
      case 'queue': return renderQueue();
      case 'download': return renderDownload();
      case 'speed': return (
        <button type="button" key={action} onClick={() => setSheet('speed')} className="player-dock-button"
          aria-label={`${speed}x Speed`} data-active={speed !== 1}>
          <Gauge aria-hidden="true" className="size-5" /><span>{speed}x Speed</span>
        </button>
      );
      case 'sleep': return (
        <button type="button" key={action} onClick={() => setSheet('sleep')} className="player-dock-button"
          aria-label={sleep.timer ? `Sleep timer, ${sleepLabel}` : 'Sleep timer'} data-active={Boolean(sleep.timer)}>
          <Moon aria-hidden="true" className="size-5" /><span>{sleepLabel}</span>
        </button>
      );
      case 'chapters': return (
        <button type="button" key={action} disabled={!chapters.length} onClick={() => openPanel('chapters')} className="player-dock-button">
          <ListMusic aria-hidden="true" className="size-5" /><span>Chapters</span>
        </button>
      );
      case 'bookmarks': return (
        <button type="button" key={action} onClick={() => openPanel('bookmarks')} className="player-dock-button">
          <Bookmark aria-hidden="true" className="size-5" /><span>Bookmarks</span>
        </button>
      );
      case 'characters': return sessionSeries.length > 0 && (
        <button type="button" key={action} onClick={() => openPanel('glossary')} className="player-dock-button" aria-label="Character Glossary">
          <Users aria-hidden="true" className="size-5" /><span>Character Glossary</span>
        </button>
      );
      case 'audio': return !native && onUpdatePreferences && (
        <button type="button" key={action} onClick={() => setSheet('audio')} className="player-dock-button" aria-label="Audio settings">
          <SlidersHorizontal aria-hidden="true" className="size-5" /><span>Audio</span>
        </button>
      );
    }
  }

  const alert = playbackError && <div role="alert" className="flex flex-wrap items-center justify-center gap-2 text-sm">
    <span>{playbackError}</span>
    {!native && <button type="button" className="player-sheet-button" disabled={controlsLocked} onClick={tryAgain}>Try Again</button>}
  </div>;

  return (
    <>
      {!showCarMode && <span role="status" className="sr-only">{reconnecting ? 'Reconnecting…' : source}</span>}
      {!native && <audio
        key={session.playbackMethod === 'hls' ? session.sessionId : 'direct'}
        ref={audioRef}
        preload="metadata"
        onLoadedMetadata={() => {
          if (pendingSeekRef.current !== null && audioRef.current) {
            audioRef.current.currentTime = pendingSeekRef.current;
            pendingSeekRef.current = null;
          }
          if (audioRef.current) {
            audioRef.current.playbackRate = speed;
          }
          if (playAfterLoad.current) {
            playAfterLoad.current = false;
            void resume(false);
          }
        }}
        onTimeUpdate={() => {
          if (!audioRef.current || !activeTrack || sleepRewoundRef.current || recoveryRef.current.active) return;
          if (pendingSeekRef.current !== null && audioRef.current.readyState === 0 && audioRef.current.currentTime === 0) return;
          const nextGlobal =
            activeTrack.startOffset + audioRef.current.currentTime;
          if (isPlaying.current && pendingSeekRef.current === null) {
            // A browser can report a stalled network request while playback
            // continues normally from buffered or downloaded bytes.
            if (recoveryRef.current.stall && nextGlobal > observedPosition.current.time) {
              window.clearTimeout(recoveryRef.current.stall);
              recoveryRef.current.stall = 0;
            }
            observePosition(nextGlobal);
          }

          if (sleep.checkChapter(nextGlobal)) return;
          setGlobalTime(nextGlobal);

          if (session.duration > 0) {
            const remaining = session.duration - nextGlobal;
            const pct = nextGlobal / session.duration;
            if (pct >= 0.9 || (session.duration > 900 && remaining <= 900)) {
              onNearEnd?.({
                globalTime: nextGlobal,
                duration: session.duration,
              });
            }
          }
        }}
        onPlay={() => {
          sleep.beginPlayback();
          sleepRewoundRef.current = false;
          recoveryRef.current.intended = true;
          manualSeekWhilePausedRef.current = false;
          stoppedForSleep.current = false;
          onListeningPosition?.(session, observedPosition.current.time, Date.now());
          isPlaying.current = true;
          setPlaying(true);
          setNeedsTapToPlay(false);
        }}
        onPlaying={({ currentTarget: audio }) => {
          cancelStreamRecovery();
          setPlaybackError(null);
          setPlaying(true);
          isPlaying.current = true;
          setBuffering(false);
          if (canAutoplay && !canAutoplay()) {
            audio.pause();
            onAutoplayBlocked?.();
            return;
          }
          onAudioStarted?.();
          startListening();
        }}
        onWaiting={() => { setBuffering(true); stopListening(); monitorStall(); }}
        onStalled={monitorStall}
        onSeeking={stopListening}
        onSeeked={({ currentTarget: audio }) => {
          // A seek within buffered audio can resume without another playing event.
          if (!audio.paused && !audio.seeking && audio.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA) {
            setBuffering(false);
            startListening();
          }
        }}
        onEmptied={stopListening}
        onError={({ currentTarget: audio }) => {
          stopListening();
          handleMediaError(audio.error?.code);
        }}
        onPause={() => {
          setBuffering(false);
          stopListening();
          if (recoveryRef.current.active || fallbackRequestRef.current) return;
          cancelStreamRecovery();
          recoveryRef.current.intended = false;
          if (isPlaying.current && !stoppedForSleep.current) {
            pausedAtMsRef.current = Date.now();
            manualSeekWhilePausedRef.current = false;
          }
          syncProgress(captureLatestPosition().time, false, isPlaying.current && !stoppedForSleep.current);
          isPlaying.current = false;
          setPlaying(false);
        }}
        onEnded={() => {
          stopListening();
          isPlaying.current = false;
          if (sleepRewoundRef.current || stoppedForSleep.current) return;
          const next = session.tracks[activeTrackIndex + 1];
          if (next) {
            pendingSeekRef.current = 0;
            setActiveTrackIndex(activeTrackIndex + 1);
            setGlobalTime(next.startOffset);
            playAfterLoad.current = !stoppedForSleep.current;
          } else {
            setPlaying(false);
            observePosition(session.duration);
            syncProgress(session.duration, false, true);
            if (!stoppedForSleep.current) onBookEnded?.();
          }
        }}
      />}

      {!expanded && (
        <section
          aria-label="Mini-player"
          className="fixed inset-x-0 bottom-[calc(4rem+env(safe-area-inset-bottom))] z-30 mx-auto max-w-lg px-2 pb-1 sm:px-0"
        >
          {alert && <div className="rounded-2xl bg-[var(--bg-surface)] p-2">{alert}</div>}
          <div className="relative flex min-h-16 items-center overflow-hidden rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface-elevated)] py-1 pl-2 pr-1 shadow-lg">
            <div aria-hidden="true" className="absolute inset-x-0 top-0 h-0.5 bg-[var(--border-subtle)]">
              <div className="h-full" style={{ width: `${progressPct}%`, backgroundColor: ambient.primary }} />
            </div>
            <button
              ref={miniLauncher}
              type="button"
              onClick={() => setExpanded(true)}
              className="flex min-w-0 flex-1 items-center gap-3 rounded-lg text-left"
            >
              <img src={session.coverUrl} alt="" className="size-11 shrink-0 rounded-lg object-cover" />
              <span className="min-w-0">
                <span className="sr-only">Now Playing: </span>
                <span className="block truncate text-sm font-semibold">{session.title}</span>
                <span className="block truncate text-xs text-[var(--text-secondary)]">
                  {activeChapter?.title ?? `${formatTimestamp(bookRemaining)} left`}
                </span>
                <span className="playback-source">
                  <span>{controlsLocked ? 'Controls locked' : source}</span>
                  {pending && <span>{pending}</span>}
                </span>
              </span>
            </button>
            <button
              type="button"
              disabled={controlsLocked}
              onClick={() => seekToGlobal(globalTime - skipBackSeconds)}
              aria-label={`Back ${skipBackSeconds} seconds`}
              className="relative grid size-12 shrink-0 place-items-center rounded-xl disabled:opacity-40"
            >
              <RotateCcw aria-hidden="true" className="size-7" />
              <span aria-hidden="true" className="absolute mt-1 text-[9px] font-bold tabular-nums">{skipBackSeconds}</span>
            </button>
            <button
              type="button"
              disabled={controlsLocked}
              onClick={() => void togglePlay()}
              aria-label={playing ? 'Pause' : 'Play'}
              className="grid size-12 shrink-0 place-items-center rounded-xl disabled:opacity-40"
            >
              {playing ? <Pause className="size-5 fill-current" /> : <Play className="ml-0.5 size-5 fill-current" />}
            </button>
          </div>
        </section>
      )}

      {/* Full Screen Player */}
      {expanded && !showCarMode && (
        <div ref={nowPlayingDialogRef}
          role="dialog"
          aria-modal="true"
          aria-label="Now Playing"
          data-locked={controlsLocked}
          className={`now-playing fixed inset-0 z-50 bg-[var(--bg-app)] text-[var(--text-primary)] flex flex-col pt-[env(safe-area-inset-top)] overflow-hidden ${expandedNavigation ? '' : 'pb-[env(safe-area-inset-bottom)]'}`}
          style={{ '--player-accent': ambient.primary } as CSSProperties}
        >
          <div
            data-testid="now-playing-backdrop"
            aria-hidden="true"
            className="pointer-events-none absolute inset-0"
            style={{
              background: `radial-gradient(circle at 50% 18%, ${ambient.glow}, ${ambient.soft} 38%, transparent 72%)`,
            }}
          />

          <div className="player-header relative z-10 flex min-h-14 shrink-0 items-center justify-between gap-2 px-4 sm:px-6">
            <button
              ref={minimizeButton}
              onClick={() => setExpanded(false)}
              className="-ml-1 grid size-12 shrink-0 place-items-center rounded-xl text-[var(--text-secondary)]"
              aria-label="Minimize"
              title="Minimize and keep listening"
            >
              <ChevronDown className="w-6 h-6" />
            </button>
            <span className="min-w-0 truncate text-sm font-medium text-[var(--text-secondary)]">
              {controlsLocked ? 'Controls locked' : 'Now Playing'}
            </span>
            <div className="player-actions -mr-1 flex shrink-0 items-center">
              <button
                type="button"
                onClick={() => { void closePlayback(); onClose(); }}
                title="Stop and close player"
                disabled={controlsLocked}
                className="grid size-12 place-items-center rounded-xl"
                aria-label="Close player"
              >
                <X aria-hidden="true" className="size-5" />
              </button>
              {onRead && (
                <button type="button" aria-label="Read ebook" onClick={onRead} disabled={controlsLocked}
                  className="grid size-12 shrink-0 place-items-center rounded-xl text-[var(--text-secondary)] disabled:opacity-50">
                  <BookOpen className="size-5" />
                </button>
              )}
              {!customToolbar && renderDownload()}
              {!customToolbar && !isWide && renderQueue()}
              <button
                type="button"
                onClick={() => setControlsLocked((locked) => !locked)}
                aria-pressed={controlsLocked}
                aria-label={controlsLocked ? 'Unlock playback controls' : 'Lock playback controls'}
                className="grid size-12 shrink-0 place-items-center rounded-xl text-[var(--text-secondary)]"
              >
                {controlsLocked ? <><Lock className="size-5" /> Unlock</> : <Unlock className="size-5" />}
              </button>
            </div>
          </div>

          {activeSheet && (
            <PlayerSheet title={panelNames[activeSheet]} onDismiss={() => setSheet(null)}>
              {renderPanelContent(activeSheet)}
            </PlayerSheet>
          )}
          {sheet === 'audio' && (
            <PlayerSheet title="Audio settings" onDismiss={() => setSheet(null)}>
              {nativeWebKitHls ? (
                <p role="status">Audio effects are unavailable for this stream in Safari.</p>
              ) : (
                  <AudioProcessingSettingsPanel
                    key={session.libraryItemId}
                    preferences={audioPreferences}
                    libraryItemId={session.libraryItemId}
                    onApply={applyAudioSettings}
                  />
              )}
            </PlayerSheet>
          )}
          <div data-testid={isWide ? 'now-playing-split' : undefined}
            className={isWide && !controlsLocked ? 'relative z-10 flex-1 min-h-0 w-full max-w-6xl mx-auto px-5 pb-3 grid grid-cols-1 md:grid-cols-2 gap-5 items-stretch' : 'contents'}>
          <div className="player-body relative flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain px-4 pb-5 sm:px-6">
            <div className="player-art flex min-h-[8rem] flex-1 items-center justify-center py-2">
              <img
                src={session.coverUrl}
                alt=""
                className="player-cover aspect-square rounded-xl object-cover border border-[var(--border-subtle)] bg-[var(--bg-surface)]"
                style={{
                  boxShadow: `0 24px 60px -12px ${ambient.glow}`,
                }}
              />
            </div>

            <div className="player-details w-full max-w-md mx-auto pt-2">
              <div className="player-metadata text-center mb-2">
                <div className="playback-source">
                  <span>{source}</span>
                  {pending && <span>{pending}</span>}
                </div>
                <h2 className="listening-title text-2xl sm:text-3xl leading-tight line-clamp-2">
                  {session.title}
                </h2>
                <div className="flex flex-wrap items-center justify-center gap-x-2 gap-y-0.5 mt-1">
                  {sessionAuthors.length > 0 ? (
                    sessionAuthors.map((author) =>
                      onSelectAuthor ? (
                        <button
                          key={author}
                          disabled={controlsLocked}
                          type="button"
                          onClick={() => {
                            setExpanded(false);
                            onSelectAuthor(author);
                          }}
                          className="text-sm font-medium text-[var(--text-secondary)] hover:text-[var(--accent)] hover:underline cursor-pointer"
                        >
                          {author}
                        </button>
                      ) : (
                        <span
                          key={author}
                          className="text-sm text-[var(--text-secondary)]"
                        >
                          {author}
                        </span>
                      )
                    )
                  ) : (
                    <span className="text-sm text-[var(--text-secondary)]">
                      {session.authorName}
                    </span>
                  )}
                </div>
                {sessionSeries.length > 0 && (
                  <div className="flex flex-wrap items-center justify-center gap-1.5 mt-1.5">
                    {sessionSeries.map((s) =>
                      onSelectSeries ? (
                        <button
                          key={`${s.title}-${s.seq ?? ''}`}
                          disabled={controlsLocked}
                          type="button"
                          onClick={() => {
                            setExpanded(false);
                            onSelectSeries(s.title);
                          }}
                          className="inline-flex items-center rounded-lg bg-[var(--bg-surface-elevated)] border border-[var(--border-subtle)] px-2 py-0.5 text-xs font-medium text-[var(--text-secondary)] hover:text-[var(--accent)] hover:border-[var(--accent)]/40 transition cursor-pointer"
                        >
                          {s.title}
                          {s.seq ? ` #${s.seq}` : ''}
                        </button>
                      ) : (
                        <span
                          key={`${s.title}-${s.seq ?? ''}`}
                          className="inline-flex items-center rounded-lg bg-[var(--bg-surface-elevated)] border border-[var(--border-subtle)] px-2 py-0.5 text-xs font-medium text-[var(--text-secondary)]"
                        >
                          {s.title}
                          {s.seq ? ` #${s.seq}` : ''}
                        </span>
                      )
                    )}
                  </div>
                )}
                {activeChapter && (
                  <button
                    type="button"
                    disabled={controlsLocked}
                    onClick={() => openPanel('chapters')}
                    className="player-tint max-w-full min-h-11 text-sm font-medium truncate"
                  >
                    {activeChapter.title}
                  </button>
                )}
              </div>

              {/* Chapter & Total Book Scrubbers */}
              <div className="playback-timeline space-y-1 mb-3">
                {activeChapter && (
                  <div>
                    <div className="flex justify-between text-xs text-[var(--text-secondary)]">
                      <span className="truncate pr-2">Chapter</span>
                      <span className="tabular-nums shrink-0">
                        {formatTimestamp(chapterElapsed)} / -
                        {formatTimestamp(chapterRemaining)}
                      </span>
                    </div>
                    <input
                      type="range"
                      aria-label="Chapter progress"
                      aria-valuetext={seekDescription(chapterElapsed, chapterRemaining)}
                      disabled={controlsLocked}
                      min={0}
                      step={0.001}
                      max={chapterDuration}
                      value={chapterElapsed}
                      onChange={(e) =>
                        seekToGlobal(
                          activeChapter.start + Number(e.target.value)
                        )
                      }
                      style={rangeStyle(chapterElapsed / chapterDuration * 100)}
                      className="player-range w-full cursor-pointer disabled:cursor-default disabled:opacity-50"
                    />
                  </div>
                )}

                <div className="book-timeline">
                  <div className="flex justify-between gap-2 text-xs text-[var(--text-secondary)] tabular-nums">
                    <span>Book · {Math.floor(progressPct)}%</span>
                    <span>{formatTimestamp(globalTime)} / -{formatTimestamp(bookRemaining)}</span>
                  </div>
                  <input
                    type="range"
                    aria-label="Book progress"
                    aria-valuetext={seekDescription(globalTime, bookRemaining)}
                    disabled={controlsLocked}
                    min={0}
                    step={0.001}
                    max={Math.max(1, session.duration)}
                    value={globalTime}
                    onChange={(e) => seekToGlobal(Number(e.target.value))}
                    style={rangeStyle(progressPct)}
                    className="player-range w-full cursor-pointer disabled:cursor-default disabled:opacity-50"
                  />
                </div>
              </div>

              {/* Transport */}
              <div className="player-transport flex items-center justify-center mb-4">
                <button
                  type="button"
                  onClick={handlePreviousChapter}
                  disabled={controlsLocked || session.chapters.length === 0}
                  className="grid size-12 shrink-0 place-items-center rounded-xl text-[var(--text-secondary)] hover:text-[var(--text-primary)] disabled:opacity-40 cursor-pointer"
                  aria-label="Previous chapter"
                >
                  <SkipBack className="w-5 h-5" />
                </button>

                <button
                  type="button"
                  onClick={() => seekToGlobal(globalTime - skipBackSeconds)}
                  disabled={controlsLocked}
                  className="relative grid size-[52px] shrink-0 place-items-center rounded-xl cursor-pointer disabled:opacity-40"
                  aria-label={`Back ${skipBackSeconds} seconds`}
                >
                  <RotateCcw className="size-8" />
                  <span aria-hidden="true" className="absolute mt-1 text-[9px] font-bold tabular-nums">
                    {skipBackSeconds}
                  </span>
                </button>

                <button
                  type="button"
                  onClick={() => void togglePlay()}
                  disabled={controlsLocked}
                  className="grid size-[70px] shrink-0 place-items-center rounded-full bg-[var(--text-primary)] text-[var(--bg-app)] shadow-xl cursor-pointer disabled:opacity-60"
                  aria-label={playing ? 'Pause' : 'Play'}
                >
                  {playing ? (
                    <Pause className="w-7 h-7 fill-current" />
                  ) : (
                    <Play className="size-7 fill-current ml-0.5" />
                  )}
                </button>

                <button
                  type="button"
                  onClick={() => seekToGlobal(globalTime + skipForwardSeconds)}
                  disabled={controlsLocked}
                  className="relative grid size-[52px] shrink-0 place-items-center rounded-xl cursor-pointer disabled:opacity-40"
                  aria-label={`Forward ${skipForwardSeconds} seconds`}
                >
                  <RotateCw className="size-8" />
                  <span aria-hidden="true" className="absolute mt-1 text-[9px] font-bold tabular-nums">
                    {skipForwardSeconds}
                  </span>
                </button>

                <button
                  type="button"
                  onClick={handleNextChapter}
                  disabled={
                    controlsLocked || activeChapterIndex < 0 ||
                    activeChapterIndex >= session.chapters.length - 1
                  }
                  className="grid size-12 shrink-0 place-items-center rounded-xl text-[var(--text-secondary)] hover:text-[var(--text-primary)] disabled:opacity-40 cursor-pointer"
                  aria-label="Next chapter"
                >
                  <SkipForward className="w-5 h-5" />
                </button>
              </div>

              {sheet === 'speed' && (
                <PlayerSheet title="Playback speed" onDismiss={() => setSheet(null)}>
                <div className="space-y-4">
                  <div className="flex flex-wrap gap-1.5 justify-center">
                    {SPEEDS.map((s) => {
                      const active = Math.abs(speed - s) < 0.01;
                      return (
                        <button
                          key={s}
                          type="button"
                          aria-pressed={active}
                          onClick={() => {
                            selectSpeed(s);
                            setSheet(null);
                          }}
                          style={
                            active
                              ? {
                                  backgroundColor: ambient.soft,
                                  borderColor: ambient.primary,
                                }
                              : undefined
                          }
                          className={`min-h-12 min-w-12 rounded-xl px-2.5 text-xs font-semibold border cursor-pointer ${
                            active
                              ? ''
                              : 'bg-[var(--bg-surface-elevated)] border-[var(--border-subtle)] text-[var(--text-primary)]'
                          }`}
                        >
                          {s}x
                        </button>
                      );
                    })}
                  </div>
                  <output className="block text-center text-2xl tabular-nums">{speed}x</output>
                  <div className="flex items-center gap-3">
                    <button type="button" aria-label="Decrease speed" className="player-sheet-button min-w-12" disabled={speed <= 0.5} onClick={() => adjustSpeed(-0.05)}>−</button>
                    <input
                      type="range"
                      aria-label="Fine playback speed"
                      min={0.5}
                      max={MAX_PLAYBACK_SPEED}
                      step={0.05}
                      value={speed}
                      onChange={(e) => selectSpeed(Number(e.target.value))}
                      style={rangeStyle((speed - 0.5) / (MAX_PLAYBACK_SPEED - 0.5) * 100)}
                      className="player-range min-w-0 flex-1 cursor-pointer"
                    />
                    <button type="button" aria-label="Increase speed" className="player-sheet-button min-w-12" disabled={speed >= MAX_PLAYBACK_SPEED} onClick={() => adjustSpeed(0.05)}>+</button>
                  </div>
                  {(speedKey || onUpdateBookSpeed) && (
                    <label className="flex min-h-12 items-center gap-3 text-sm">
                      <input
                        type="checkbox"
                        checked={rememberSpeed}
                        onChange={(event) => {
                          const remember = event.target.checked;
                          setRememberSpeed(remember);
                          saveBookSpeed(remember ? speed : null);
                          if (!remember) {
                            chosenSpeed.current = preferences?.defaultSpeed ?? 1;
                            setSpeed(chosenSpeed.current);
                          }
                        }}
                      />
                      Remember speed for this book
                    </label>
                  )}
                </div>
                </PlayerSheet>
              )}

              {sheet === 'sleep' && (
                <PlayerSheet title="Sleep timer" onDismiss={() => setSheet(null)}>
                  <div className="grid grid-cols-3 gap-2">
                    {sleepPreferences.presetsMinutes.map((minutes) => (
                      <button
                        key={minutes}
                        type="button"
                        className="player-sheet-button"
                        onClick={() => startSleepCountdown(minutes)}
                      >
                        {minutes}m
                      </button>
                    ))}
                  </div>
                  <form
                    className="mt-4 flex flex-wrap items-end gap-2"
                    onSubmit={(event) => {
                      event.preventDefault();
                      const minutes = Number(sleepMinutes);
                      if (Number.isInteger(minutes) && minutes >= 1 && minutes <= 1440) {
                        startSleepCountdown(minutes);
                      }
                    }}
                  >
                    <label className="min-w-0 flex-1 text-sm text-[var(--text-secondary)]">
                      Custom minutes
                      <input
                        type="number"
                        min={1}
                        max={1440}
                        required
                        value={sleepMinutes}
                        onChange={(event) => setSleepMinutes(event.target.value)}
                        className="mt-1 block min-h-12 w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 text-[var(--text-primary)]"
                      />
                    </label>
                    <button type="submit" className="player-sheet-button">Start timer</button>
                  </form>
                  {activeChapter && (
                    <div className="mt-3 grid gap-2 sm:grid-cols-2">
                      <button type="button" className="player-sheet-button" onClick={() => sleepAtChapterEnd(1)}>
                        End of Chapter
                      </button>
                      {[2, 3, 4, 5].map(count => (
                        <button key={count} type="button" className="player-sheet-button" disabled={activeChapterIndex + count > chapters.length}
                          onClick={() => sleepAtChapterEnd(count)}>{count} chapters</button>
                      ))}
                    </div>
                  )}
                  {sleep.timer && (
                    <div className="mt-3 flex flex-wrap gap-2">
                      {[5, 15].map(minutes => (
                        <button key={minutes} type="button" className="player-sheet-button grow" onClick={() => sleep.extend(minutes)}>+{minutes}m</button>
                      ))}
                      <button type="button" className="player-sheet-button w-full" onClick={() => { sleep.cancel(); setSheet(null); }}>
                        Turn off timer
                      </button>
                    </div>
                  )}
                </PlayerSheet>
              )}

              {alert}
              {needsTapToPlay && <p role="status" className="text-center text-sm">Tap Play to start listening.</p>}
              {sleep.timer && <p className="text-center text-xs text-[var(--text-secondary)]">
                {formatTimestamp(sleep.chapterEnd === null ? sleepRemaining : Math.max(0, sleep.chapterEnd - globalTime) / speed)} remaining
              </p>}
              <fieldset className="player-dock border-t border-[var(--border-subtle)] pt-2" disabled={controlsLocked}>
                <div role="toolbar" aria-label="Player quick actions" className="player-tools">
                  {(customToolbar ?? (['speed', 'sleep', 'bookmarks', 'chapters'] as const)).map(shortcut)}
                </div>
                <div className="player-tools">
                  <button type="button" className="player-dock-button" aria-label="Quick Bookmark" onClick={() => void createQuickBookmark()} disabled={bookmarkSaving}>
                    <BookmarkPlus className="size-5" aria-hidden="true"/><span>Quick Bookmark</span>
                  </button>
                  <button type="button" className="player-dock-button" onClick={() => setShowCarMode(true)}>
                    <Car className="size-5" aria-hidden="true"/><span>Car mode</span>
                  </button>
                  {!customToolbar && shortcut('audio')}
                  {!isWide && <button type="button" className="player-dock-button" onClick={() => openPanel('notes')}>
                    <FileText className="size-5" aria-hidden="true"/><span>Notes</span>
                  </button>}
                  {!customToolbar && shortcut('characters')}
                  {!native && <button type="button" className="player-dock-button" aria-pressed={muted} onClick={() => setMuted(!muted)}>
                    {muted ? <VolumeX className="size-5" /> : <Volume2 className="size-5" />}<span>{muted ? 'Unmute' : 'Mute'}</span>
                  </button>}
                </div>
              </fieldset>
            </div>
          </div>
          {isWide && !controlsLocked && (
            <aside
              aria-label="Playback panels"
              className="flex flex-col min-h-0 overflow-hidden rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]/50 backdrop-blur-sm p-4"
            >
              <div
                role="tablist"
                aria-label="Now Playing sections"
                onKeyDown={(event) => {
                  if (event.ctrlKey || event.metaKey || event.altKey) return;
                  const current = sidePanels.indexOf(sideTab);
                  const count = sidePanels.length;
                  let index: number;
                  switch (event.key) {
                    case 'ArrowRight': index = (current + 1) % count; break;
                    case 'ArrowLeft': index = (current + count - 1) % count; break;
                    case 'Home': index = 0; break;
                    case 'End': index = count - 1; break;
                    default: return;
                  }
                  event.preventDefault();
                  setActivePanel(sidePanels[index]);
                  event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]')[index]?.focus();
                }}
                className="flex flex-wrap items-center gap-1.5 border-b border-[var(--border-subtle)] pb-3 shrink-0"
              >
                {sidePanels.map((panel) => {
                  const labels: Record<PlayerPanel, string> = {
                    chapters: `Chapters (${chapters.length})`,
                    queue: queue.length > 0 ? `Queue (${queue.length})` : 'Queue',
                    bookmarks: 'Bookmarks',
                    notes: 'Notes',
                    glossary: 'Characters',
                  };
                  const selected = sideTab === panel;
                  return (
                    <button
                      key={panel}
                      type="button"
                      role="tab"
                      id={`playback-tab-${panel}`}
                      aria-controls="playback-panel"
                      tabIndex={selected ? 0 : -1}
                      aria-selected={selected}
                      onClick={() => setActivePanel(panel)}
                      style={
                        selected
                          ? {
                              backgroundColor: ambient.soft,
                              borderColor: ambient.primary,
                              color: ambient.primary,
                            }
                          : undefined
                      }
                      className={`min-h-12 rounded-xl border px-3 py-1.5 text-xs font-semibold cursor-pointer ${
                        selected
                          ? ''
                          : 'bg-[var(--bg-surface)] border-[var(--border-subtle)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                      }`}
                    >
                      {labels[panel]}
                    </button>
                  );
                })}
              </div>
              <div role="tabpanel" id="playback-panel" aria-labelledby={`playback-tab-${sideTab}`} className="flex-1 min-h-0 overflow-y-auto pt-3 space-y-2">
                {renderPanelContent(sideTab)}
              </div>
            </aside>
          )}
          </div>
          {expandedNavigation}
        </div>
      )}
      {quickBookmarkNotice && !showCarMode && (
        <div role="status" aria-label="Quick Bookmark" className="fixed inset-x-4 bottom-24 mx-auto w-fit rounded-xl bg-[var(--bg-surface-elevated)] p-4 shadow-lg z-[80]">
          {quickBookmarkNotice}
        </div>
      )}
      {expanded && showCarMode && (
        <CarModeView
          title={session.title}
          chapterTitle={activeChapter?.title ?? null}
          playing={playing}
          globalTime={globalTime}
          duration={session.duration}
          skipBackSeconds={skipBackSeconds}
          skipForwardSeconds={skipForwardSeconds}
          speed={speed}
          sleepLabel={sleepLabel}
          sleepActive={sleep.timer !== null}
          hasChapters={chapters.length > 0}
          canNextChapter={
            activeChapterIndex >= 0 &&
            activeChapterIndex < chapters.length - 1
          }
          onTogglePlay={togglePlay}
          onSkipBack={() => seekToGlobal(globalTime - skipBackSeconds)}
          onSkipForward={() => seekToGlobal(globalTime + skipForwardSeconds)}
          onPreviousChapter={handlePreviousChapter}
          onNextChapter={handleNextChapter}
          onCycleSpeed={cycleCarModeSpeed}
          onQuickBookmark={createQuickBookmark}
          onExit={() => setShowCarMode(false)}
        />
      )}
    </>
  );
}
