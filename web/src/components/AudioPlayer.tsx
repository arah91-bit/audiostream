import { PassagePreview } from './PassagePreview';
import type { EbookImport } from '@audiostream/shared';
import { bookmarksChanged, editMark, readMarks, syncMarks } from '../offline/audioBookmarks';
import { bookSpeedKey, MAX_PLAYBACK_SPEED, readBookSpeed } from '../playbackDisplay';
import { ClearQueue } from './ConfirmDialog';
import { BrandMark } from './Brand';
import { Cover } from './Cover';
import './player-access.css';
import { seekDescription } from './seekDescription';
import { useEffect, useImperativeHandle, useMemo, useRef, useState, type CSSProperties, type ReactNode, type Ref } from 'react';
import {
  Bookmark,
  BookOpen,
  CheckCircle2,
  ChevronDown,
  Download,
  Ellipsis,
  Headphones,
  Square,
  Undo2,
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
  Trash2,
  X,
} from 'lucide-react';
import {
  parseSeriesLabel,
  pointAt,
  type ResumePoint,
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
import { writeOfflinePlaybackPosition } from '../offline/offlineStore';
import { api, formatTimestamp } from '../api';
import { searchWarning } from '../searchWarning';
import { nativeListener, iosListener, readAndroidPlayback, subscribeAndroidPlayback, type AndroidPlayback } from '../androidListener';
import { PlaybackTimeline, chapterAt } from './PlaybackTimeline';
import { PlayQueueList } from './PlayQueueList';

export interface ActivePlaybackState {
  playing: boolean;
  globalTime: number;
  speed: number;
}

export interface AudioPlayerControls {
  position: () => ResumePoint;
  readAlong: (seconds: number) => void;
  resume: () => void;
  pause: () => void;
  dismissSheet: () => boolean;
  applyPosition: (libraryItemId: string, currentTime: number, rejectedAt: number, changedAt: number) => void;
}

interface PlaybackCheckpoint {
  libraryItemId: string;
  sessionId: string;
  currentTime: number;
  timeListened: number;
  duration: number;
  timestamp: number;
}

interface Props {
  ref?: Ref<AudioPlayerControls>;
  listenerId?: string;
  syncDownloaded?: boolean;
  session: PlaybackSession & { readAlong?: boolean };
  restoredPlayback?: AndroidPlayback;
  onClose: () => void;
  autoPlay?: boolean;
  preferences?: UserPreferences;
  expanded?: boolean;
  onExpandedChange?: (expanded: boolean) => void;
  onPlaybackStateChange?: (state: ActivePlaybackState) => void;
  queue?: PlayQueueItem[];
  onAddToQueue?: (book: CatalogBook, edition: Edition) => void;
  onReorderQueue?: (nextQueue: PlayQueueItem[]) => void;
  onRemoveFromQueue?: (bookId: string) => void;
  onClearQueue?: () => void;
  onSelectQueueItem?: (item: PlayQueueItem) => void;
  onNearEnd?: (info: { globalTime: number; duration: number }) => void;
  onBookEnded?: () => void;
  onSelectAuthor?: (author: string) => void;
  onSelectSeries?: (seriesTitle: string) => void;
  isOnline?: boolean;
  pendingSyncCount?: number;
  offlineStatus?: string;
  onCancelDownload?: (item: string) => void;
  isDownloaded?: boolean;
  downloading?: boolean;
  downloadProgress?: number;
  onDownload?: (libraryItemId: string) => void;
  onRead?: () => void;
  onReadAlong?: () => void;
  pairedBook?: EbookImport;
  localText?: boolean;
  resumeReadingPosition?: () => boolean;
  onOfflineProgress?: (info: PlaybackCheckpoint) => void;
}

const SPEEDS = [0.5, 1, 1.25, 1.5, 1.75, 2, 3, 3.5];
const SLEEP_PRESETS_MINUTES = [5, 10, 15, 30, 45, 60];

function rangeStyle(percent: number): CSSProperties {
  return { '--range-fill': `${Math.max(0, Math.min(100, percent))}%` } as CSSProperties;
}

export function PlayerSheet({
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
      <div className="flex max-h-[inherit] min-h-0 flex-col">
        <header className="flex shrink-0 items-center justify-between gap-4 px-5 pt-2">
          <h3 className="listening-title text-2xl">{title}</h3>
          <button type="button" onClick={onDismiss} aria-label={`Close ${title}`} className="grid size-12 shrink-0 place-items-center rounded-full text-[var(--text-secondary)]">
            <X aria-hidden="true" className="size-5" />
          </button>
        </header>
        <div className="min-h-0 overflow-y-auto overscroll-contain px-5 pb-6">
          {children}
        </div>
      </div>
    </dialog>
  );
}

export function AudioPlayer({
  ref,
  listenerId,
  syncDownloaded = false,
  restoredPlayback,
  session,
  onClose,
  autoPlay = true,
  preferences,
  expanded: controlledExpanded,
  onExpandedChange,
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
  isDownloaded = false, offlineStatus, onCancelDownload,
  downloading = false,
  downloadProgress = 0,
  onDownload,
  onRead, onReadAlong, pairedBook, localText,
  resumeReadingPosition,
  onOfflineProgress,
}: Props) {
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const native = nativeListener;
  const nativeFinished = useRef(false);
  const updateNative = useRef<(state: AndroidPlayback) => void>(() => {});
  const [simple, setSimple] = useState(false);
  const exitSimple = useRef<HTMLButtonElement>(null);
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
    if (expanded) (simple ? exitSimple : minimizeButton).current?.focus();
    else if (wasExpanded.current) miniLauncher.current?.focus();
    wasExpanded.current = expanded;
  }, [expanded, simple]);

  const skipBackSeconds = preferences?.skipBackSeconds ?? 15;
  const skipForwardSeconds = preferences?.skipForwardSeconds ?? 30;

  const [sheet, setSheet] = useState<'chapters' | 'bookmarks' | 'queue' | 'speed' | 'sleep' | 'options' | 'places' | null>(null);
  const [chapterQuery, setChapterQuery] = useState('');
  const [bookmarkTime, setBookmarkTime] = useState(0);
  const [coverFailed, setCoverFailed] = useState(false);
  const [undoTime, setUndoTime] = useState<number | null>(null);
  const [places, setPlaces] = useState<{ time: number; direction: string }[]>([]);
  const [previewTime, setPreviewTime] = useState<number>();
  const [stopAfter, setStopAfter] = useState(false);
  const [sidePanel, setSidePanel] = useState<'Chapters' | 'Queue'>();
  const [undoMark, setUndoMark] = useState<{ mark: AudioBookmark; previous?: AudioBookmark }>();
  const [markPending, setMarkPending] = useState(0);
  const [starting, setStarting] = useState(false);
  function dismissSheet() {
    setSheet(null);
    setPreviewTime(undefined);
    setChapterQuery('');
    return sheet !== null;
  }
  useEffect(() => {
    if (undoTime === null) return;
    const timeout = window.setTimeout(() => setUndoTime(null), 8000);
    return () => clearTimeout(timeout);
  }, [undoTime]);
  useEffect(() => {
    if (!expanded) {
      setSheet(null);
      setChapterQuery('');
      setUndoTime(null);
    }
  }, [expanded]);
  const showBookmarks = sheet === 'bookmarks';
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
  const [controlsLocked, setControlsLocked] = useState(false);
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
  const [nativeError, setNativeError] = useState<string | null>(null);
  const [needsTapToPlay, setNeedsTapToPlay] = useState(false);
  const [globalTime, setGlobalTime] = useState(session.currentTime);
  const defaultSpeed = preferences?.defaultSpeed ?? 1;
  const speedKey = bookSpeedKey(listenerId, session.libraryItemId);
  const [speed, setSpeed] = useState(() => restoredPlayback?.speed ?? readBookSpeed(speedKey) ?? defaultSpeed);
  const appliedSpeed = useRef(restoredPlayback?.speed);
  const [rememberSpeed, setRememberSpeed] = useState(() => readBookSpeed(speedKey) !== null);
  useEffect(() => {
    const saved = readBookSpeed(speedKey);
    setSpeed(restoredPlayback?.speed ?? saved ?? defaultSpeed);
    setRememberSpeed(saved !== null);
  }, [speedKey, session.sessionId, defaultSpeed, restoredPlayback]);
  const [sleepUntilMs, setSleepUntilMs] = useState<number | null>(null);
  const [sleepChapter, setSleepChapter] = useState<{ end: number; next: boolean } | null>(null);
  const timerKey = 'audiostream:last-sleep:' + listenerId;
  const [sleepMinutes, setSleepMinutes] = useState(() => {
    try { return localStorage.getItem(timerKey) ?? ''; } catch { return ''; }
  });
  const [sleepRemaining, setSleepRemaining] = useState(0);
  const [ambient, setAmbient] = useState<AmbientAccent>(() =>
    getFallbackAmbientAccent(session.coverUrl)
  );

  const audibleSince = useRef<number | null>(null);
  const elapsed = useRef(0);
  function pauseListeningClock() {
    if (audibleSince.current === null) return;
    elapsed.current += Math.max(0, performance.now() - audibleSince.current) / 1000;
    audibleSince.current = null;
  }
  function takeListenedSeconds() {
    const running = audibleSince.current !== null;
    pauseListeningClock();
    const seconds = elapsed.current;
    elapsed.current = 0;
    if (running) audibleSince.current = performance.now();
    return seconds;
  }
  const pendingSeekRef = useRef<number | null>(null);
  const playAfterLoad = useRef(false);
  const stoppedForSleep = useRef(false);
  const lastReportedPosition = useRef(session.currentTime);
  const latestChangeAt = useRef(0);
  const currentChapterButton = useRef<HTMLButtonElement>(null);
  const syncLatestRef = useRef<(keepalive?: boolean, audio?: HTMLAudioElement | null) => void>(() => {});
  const observedPosition = useRef({ time: session.currentTime, timestamp: 0 });
  const isPlaying = useRef(false);
  const pendingUpload = useRef<PlaybackCheckpoint | null>(null);

  function saveBookSpeed(value: number | null) {
    if (!speedKey) return;
    try {
      if (value === null) localStorage.removeItem(speedKey);
      else localStorage.setItem(speedKey, String(value));
    } catch {
      // Keep the selected speed for the current session when storage is unavailable.
    }
  }

  function selectSpeed(value: number) {
    setSpeed(value);
    if (rememberSpeed) saveBookSpeed(value);
  }

  function adjustSpeed(change: number) {
    const value = Math.min(MAX_PLAYBACK_SPEED, Math.max(0.5, speed + change));
    selectSpeed(Math.round(value * 20) / 20);
  }

  useEffect(() => {
    if (sheet === 'chapters' && !chapterQuery) currentChapterButton.current?.scrollIntoView?.({ block: 'nearest' });
  }, [sheet, chapterQuery]);

  useEffect(() => {
    let cancelled = false;
    const initial = getFallbackAmbientAccent(session.coverUrl);
    setAmbient(initial);
    applyAmbientAccent(initial);

    void extractAmbientAccent(session.coverUrl).then((extracted) => {
      if (cancelled) return;
      setAmbient(extracted);
      applyAmbientAccent(extracted);
    });

    return () => {
      cancelled = true;
      applyAmbientAccent(null);
    };
  }, [session.coverUrl]);

  useEffect(() => {
    setSheet(null);
    setPlaces([]);
    setPreviewTime(undefined);
    setUndoMark(undefined);
    setBookmarkTitle('');
    setBookmarkError(null);
    setBookmarks([]);
    if (!listenerId) return;
    function restore() {
      if (!listenerId) return;
      try {
        const store = readMarks(listenerId);
        setBookmarks(store.marks.filter(b => b.libraryItemId === session.libraryItemId).sort((a,b) => a.time - b.time));
        setMarkPending(store.edits.filter(e => e.mark.libraryItemId === session.libraryItemId).length);
      } catch { setBookmarkError('Device storage is unavailable.'); }
    }
    restore();
    window.addEventListener(bookmarksChanged, restore);
    window.addEventListener('storage', restore);
    return () => {
      window.removeEventListener(bookmarksChanged, restore);
      window.removeEventListener('storage', restore);
    };
  }, [listenerId, session.libraryItemId]);

  useEffect(() => {
    if (!isOnline || (!showBookmarks && !listenerId)) return;
    let canceled = false;
    setBookmarksLoading(true);
    setBookmarkError(null);
    const refresh = listenerId ? syncMarks(listenerId, session.libraryItemId) :
      api.listBookmarks(session.libraryItemId).then(data => {
        if (!canceled) setBookmarks(data.bookmarks ?? []);
      });
    void refresh.catch(() => {
      if (!canceled) setBookmarkError('Could not refresh bookmarks. Showing saved places on this device.');
    }).finally(() => { if (!canceled) setBookmarksLoading(false); });
    return () => { canceled = true; setBookmarksLoading(false); };
  }, [showBookmarks, session.libraryItemId, listenerId, isOnline]);

  useEffect(() => {
    if (!undoMark) return;
    const timer = window.setTimeout(() => setUndoMark(undefined), 8000);
    return () => clearTimeout(timer);
  }, [undoMark]);

  async function changeMark(mark: AudioBookmark, remove = false, undo = false) {
    if (bookmarkSaving) return;
    setBookmarkSaving(true);
    setBookmarkError(null);
    try {
      if (listenerId) {
        editMark(listenerId, mark, remove);
        if (isOnline) void syncMarks(listenerId).catch(() => setBookmarkError('Saved locally. Sync will retry on reconnect.'));
      } else {
        if (remove) await api.deleteBookmark(mark.libraryItemId, mark.time);
        else await api.createBookmark(mark.libraryItemId, mark.title, mark.time);
        setBookmarks(current => [...current.filter(m => m.time !== mark.time), ...remove ? [] : [mark]].sort((a,b) => a.time - b.time));
      }
      setBookmarkTitle('');
      setUndoMark(remove || undo ? undefined : { mark, previous: bookmarks.find(m => m.time === mark.time) });
    } catch { setBookmarkError('Could not save your changes. Check storage and try again.'); }
    finally { setBookmarkSaving(false); }
  }

  function addMark(time: number, title = '') {
    const seconds = Math.max(0, Math.floor(time));
    const existing = bookmarks.find(mark => mark.time === seconds);
    if (existing && !title.trim()) { setBookmarkTime(seconds); setSheet('bookmarks'); return; }
    void changeMark({ libraryItemId: session.libraryItemId, time: seconds, createdAt: Date.now(),
      title: title.trim() || 'Bookmark at ' + formatTimestamp(seconds) });
  }
  const undoBookmark = undoMark && <button type="button" className="player-sheet-button text-sm" onClick={() => void changeMark(undoMark.previous ?? undoMark.mark, !undoMark.previous, true)}>
    Bookmark saved · Undo
  </button>;

  const activeTrackIndex = useMemo(() => {
    const idx = session.tracks.findIndex(
      (t) =>
        globalTime >= t.startOffset &&
        globalTime < t.startOffset + t.duration
    );
    return idx >= 0 ? idx : Math.max(0, session.tracks.length - 1);
  }, [globalTime, session.tracks]);

  const activeTrack: AudioTrack | undefined = session.tracks[activeTrackIndex];

  const activeChapterIndex = chapterAt(session.chapters, globalTime);

  const activeChapter =
    activeChapterIndex >= 0 ? session.chapters[activeChapterIndex] : null;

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

  function observePosition(time: number) {
    if (time === observedPosition.current.time) return;
    const timestamp = Math.max(Date.now(), observedPosition.current.timestamp + 1, latestChangeAt.current + 1);
    observedPosition.current = { time, timestamp };
  }

  function syncProgress(time: number, keepalive = false) {
    if (native) return;
    if (time === lastReportedPosition.current) {
      if (keepalive && pendingUpload.current) onOfflineProgress?.(pendingUpload.current);
      return;
    }
    const { timestamp } = observedPosition.current;
    const info = {
      libraryItemId: session.libraryItemId,
      sessionId: session.sessionId,
      currentTime: time,
      timeListened: takeListenedSeconds(),
      duration: session.duration,
      timestamp,
    };
    lastReportedPosition.current = time;
    latestChangeAt.current = timestamp;
    if (keepalive || navigator.onLine === false) onOfflineProgress?.(info);
    if (navigator.onLine === false) return;

    pendingUpload.current = info;
    const upload = session.sessionId.startsWith('offline-')
      ? api.syncItemProgress(session.libraryItemId, time, session.duration, timestamp, listenerId, keepalive, info.timeListened)
      : api.syncSession(session.sessionId, time, info.timeListened, session.duration, {
        libraryItemId: session.libraryItemId, changedAt: timestamp, listenerId, keepalive,
      });
    void upload.then((result) => {
      if (!result.position || result.changedAt === undefined) return;
      const { currentTime, lastUpdate } = result.position;
      if (listenerId && isDownloaded) {
        void writeOfflinePlaybackPosition(listenerId, session.libraryItemId, {
          currentTime, lastUpdate, changedAt: result.changedAt,
        });
      }
      if (result.applied === false && observedPosition.current.timestamp === timestamp) {
        lastReportedPosition.current = currentTime;
        latestChangeAt.current = result.changedAt;
        seekToGlobal(currentTime, false);
      }
    }).catch(() => { if (!keepalive) onOfflineProgress?.(info); }).finally(() => {
      if (pendingUpload.current === info) pendingUpload.current = null;
    });
  }

  function seekToGlobal(targetTime: number, report = true, mirrorAt = latestChangeAt.current) {
    const clamped = Math.max(0, Math.min(session.duration, targetTime));
    const targetIdx = session.tracks.findIndex(
      (t) => clamped >= t.startOffset && clamped < t.startOffset + t.duration
    );
    const track =
      session.tracks[targetIdx >= 0 ? targetIdx : session.tracks.length - 1];
    setGlobalTime(clamped);
    if (!report && native?.mirrorPosition) {
      native.mirrorPosition(session.libraryItemId, clamped, mirrorAt);
    } else native?.control(session.libraryItemId, 'seek', clamped);
    if (audioRef.current && track) {
      const localTime = Math.max(0, clamped - track.startOffset);
      // A skip during preload supersedes the initial resume point.
      if (pendingSeekRef.current !== null) pendingSeekRef.current = localTime;
      if (track.ino === activeTrack?.ino) {
        audioRef.current.currentTime = localTime;
      } else {
        playAfterLoad.current = !audioRef.current.paused || playAfterLoad.current;
        pendingSeekRef.current = localTime;
      }
    }
    if (report) {
      observePosition(clamped);
      syncProgress(clamped);
    } else {
      observedPosition.current = { time: clamped, timestamp: latestChangeAt.current };
    }
  }

  function openNative(play: boolean, retry = false) {
    if (!native) return;
    const downloaded = session.sessionId.startsWith('offline-');
    if (iosListener) iosListener.openSession(session, play);
    else if (native.openPlayback) {
      const target = retry ? { ...session, currentTime: globalTime, positionChangedAt: observedPosition.current.timestamp } : session;
      native.openPlayback(JSON.stringify(target), play, !downloaded || syncDownloaded);
      setStarting(play);
      if (retry) {
        native.control(session.libraryItemId, 'speed', speed);
        native.setSkipIntervals?.(session.libraryItemId, skipBackSeconds, skipForwardSeconds);
        if (sleepUntilMs) native.control(session.libraryItemId, 'sleep', sleepUntilMs);
        if (sleepChapter) native.control(session.libraryItemId, 'chapterSleep', sleepChapter.end);
      }
    } else if ((session.fromReader || downloaded) && native.openAt) {
      native.openAt(session.libraryItemId, session.title, play, !downloaded || syncDownloaded,
        session.currentTime, Math.max(downloaded ? 1 : 0, session.positionChangedAt ?? 0));
    } else native.openBook?.(session.libraryItemId, session.title, play, !downloaded);
  }

  async function resume(along = false) {
    if (!along && resumeReadingPosition?.()) return;
    if (native) {
      if (nativeError && native.openPlayback) {
        setNativeError(null);
        openNative(true, true);
      } else native.control(session.libraryItemId, 'play', 0);
      return;
    }
    if (!audioRef.current?.paused) return;
    try {
      await audioRef.current.play();
      setNeedsTapToPlay(false);
    } catch {
      setNeedsTapToPlay(true);
    }
  }

  useImperativeHandle(ref, () => ({
    dismissSheet,
    position: () => {
      const observed = observedPosition.current;
      return pointAt(observed.time, session.duration, observed.timestamp || session.positionChangedAt || 0, session.chapters);
    },
    resume: () => void resume(),
    readAlong: (seconds) => {
      seekToGlobal(seconds, false, 0);
      void resume(true);
    },
    pause: () => {
      playAfterLoad.current = false;
      audioRef.current?.pause();
      native?.control(session.libraryItemId, 'pause', 0);
    },
    applyPosition: (libraryItemId, currentTime, rejectedAt, changedAt) => {
      if (libraryItemId !== session.libraryItemId || observedPosition.current.timestamp > rejectedAt) return;
      lastReportedPosition.current = currentTime;
      latestChangeAt.current = changedAt;
      seekToGlobal(currentTime, false);
    },
  }));

  async function togglePlay() {
    if (native) {
      if (playing || starting) native.control(session.libraryItemId, 'pause', 0);
      else await resume();
      return;
    }
    const audio = audioRef.current;
    if (!audio) return;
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

  // A request started before the download finished still reads the server.
  // Switch the existing session to cached bytes at the same track offset.
  useEffect(() => {
    const audio = audioRef.current;
    const path = activeTrack?.streamUrl;
    if (!audio || !path) return;
    const previous = audio.getAttribute('src');
    const streaming = previous === path;
    const attach = (url: string) => {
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
  }, [activeTrack?.streamUrl, isDownloaded, listenerId, session.libraryItemId]);

  // Initialize playback when session changes
  useEffect(() => {
    setGlobalTime(session.currentTime);
    lastReportedPosition.current = session.currentTime;
    observedPosition.current = { time: session.currentTime, timestamp: 0 };
    latestChangeAt.current = session.positionChangedAt ?? 0;
    pendingUpload.current = null;
    playAfterLoad.current = false;
    isPlaying.current = false;
    setControlsLocked(false);
    audibleSince.current = null;
    elapsed.current = 0;
    if (native) {
      nativeFinished.current = restoredPlayback?.finished ?? false;
      setNativeError(null);
      if (!restoredPlayback) openNative(autoPlay);
      return;
    }
    const audio = audioRef.current;
    if (!audio || !activeTrack) return;

    const initialLocal = Math.max(
      0,
      session.currentTime - activeTrack.startOffset
    );
    pendingSeekRef.current = initialLocal;
    audio.playbackRate = speed;

    if (autoPlay && !audio.hasAttribute('src')) {
      playAfterLoad.current = true;
    } else if (autoPlay) {
      audio
        .play()
        .then(() => setNeedsTapToPlay(false))
        .catch((error) => { if (error?.name !== 'AbortError') setNeedsTapToPlay(true); });
    } else {
      audio.pause();
      setPlaying(false);
      setNeedsTapToPlay(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session.sessionId]);

  // Apply playback speed
  useEffect(() => {
    if (appliedSpeed.current !== speed) {
      native?.control(session.libraryItemId, 'speed', speed);
      appliedSpeed.current = speed;
    }
    if (audioRef.current) {
      audioRef.current.preservesPitch = true;
      audioRef.current.playbackRate = speed;
    }
  }, [speed, native, session.libraryItemId]);

  useEffect(() => {
    native?.setSkipIntervals?.(session.libraryItemId, skipBackSeconds, skipForwardSeconds);
  }, [native, session.libraryItemId, skipBackSeconds, skipForwardSeconds]);

  useEffect(() => {
    onPlaybackStateChange?.({
      playing,
      globalTime,
      speed,
    });
  }, [playing, globalTime, speed, onPlaybackStateChange]);

  useEffect(() => {
    syncLatestRef.current = (keepalive, audio = audioRef.current) => {
      if (isPlaying.current && audio && activeTrack && pendingSeekRef.current === null) {
        observePosition(activeTrack.startOffset + audio.currentTime);
      }
      syncProgress(observedPosition.current.time, keepalive);
    };
  });

  useEffect(() => {
    const audio = audioRef.current;
    const checkpoint = () => syncLatestRef.current(true, audio);
    window.addEventListener('pagehide', checkpoint);
    return () => {
      window.removeEventListener('pagehide', checkpoint);
      checkpoint();
    };
  }, [session.sessionId]);

  // Periodic sync every 15s while playing
  useEffect(() => {
    if (!playing) return;
    const id = setInterval(() => {
      syncLatestRef.current();
    }, 15000);
    return () => clearInterval(id);
  }, [playing, session.sessionId]);

  useEffect(() => {
    if (sleepUntilMs === null) return;
    function updateCountdown() {
      if (sleepUntilMs === null) return;
      const remaining = Math.max(0, Math.ceil((sleepUntilMs - Date.now()) / 1000));
      setSleepRemaining(remaining);
      if (remaining === 0) {
        stoppedForSleep.current = true;
        playAfterLoad.current = false;
        audioRef.current?.pause();
        if (!native?.openPlayback) native?.control(session.libraryItemId, 'pause', 0);
        setSleepUntilMs(null);
      }
    }
    updateCountdown();
    const id = setInterval(updateCountdown, 1000);
    return () => clearInterval(id);
  }, [sleepUntilMs, native, session.libraryItemId]);

  updateNative.current = (state) => {
      if (!native) return;
      if (state.itemId !== session.libraryItemId) return;
      setStarting(state.starting ?? false);
      setNativeError(state.error);
      if (native.openPlayback && !state.session) return;
      if (state.positionChangedAt !== undefined && !state.playing) {
        observedPosition.current = { time: state.position, timestamp: state.positionChangedAt };
        latestChangeAt.current = state.positionChangedAt;
      } else if (state.playing || isPlaying.current) observePosition(state.position);
      isPlaying.current = state.playing;
      setGlobalTime(state.position);
      if (state.fromDownload !== undefined) setFromDownload(state.fromDownload);
      setPlaying(state.playing);
      setNeedsTapToPlay(false);
      if (state.sleepUntil !== undefined) setSleepUntilMs(state.sleepUntil || null);
      if (state.sleepChapterEnd !== undefined) {
        const end = state.sleepChapterEnd;
        const next = end > (session.chapters[chapterAt(session.chapters, state.position)]?.end ?? end);
        setSleepChapter((prev) => end <= 0 ? null : prev?.end === end && prev.next === next ? prev : { end, next });
      } else if (sleepChapter && state.position >= sleepChapter.end - 0.5) {
        native.control(session.libraryItemId, 'pause', 0);
        setSleepChapter(null);
      }
      const remaining = session.duration - state.position;
      if (!state.finished && session.duration > 0 && (
        state.position / session.duration >= 0.9 || (session.duration > 900 && remaining <= 900)
      )) onNearEnd?.({ globalTime: state.position, duration: session.duration });
      if (state.finished && !nativeFinished.current) {
        nativeFinished.current = true;
        if (!stopAfter) onBookEnded?.();
      } else if (!state.finished) nativeFinished.current = false;
    };
  useEffect(() => {
    if (!native) return;
    const current = readAndroidPlayback() ?? restoredPlayback;
    if (current) updateNative.current(current);
    return subscribeAndroidPlayback((state) => updateNative.current(state));
  }, [native, session.libraryItemId]);

  function startSleepCountdown(minutes: number) {
    try { localStorage.setItem(timerKey, String(minutes)); } catch { /* Session only */ }
    setSleepMinutes(String(minutes));
    const deadline = Date.now() + minutes * 60_000;
    setSleepChapter(null);
    setSleepUntilMs(deadline);
    native?.control(session.libraryItemId, 'chapterSleep', -1);
    native?.control(session.libraryItemId, 'sleep', deadline);
    setSleepRemaining(minutes * 60);
    dismissSheet();
  }

  function sleepAtChapterEnd(end: number, next: boolean) {
    setSleepUntilMs(null);
    setSleepChapter({ end, next });
    native?.control(session.libraryItemId, 'sleep', 0);
    native?.control(session.libraryItemId, 'chapterSleep', end);
    dismissSheet();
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
      jumpTo(globalTime - (details?.seekOffset ?? skipBackSeconds));
    });
    safeSetHandler('seekforward', (details) => {
      jumpTo(globalTime + (details?.seekOffset ?? skipForwardSeconds));
    });
    safeSetHandler('previoustrack', handlePreviousChapter);
    safeSetHandler('nexttrack', handleNextChapter);

    return () => {
      safeSetHandler('play', null);
      safeSetHandler('pause', null);
      safeSetHandler('seekbackward', null);
      safeSetHandler('seekforward', null);
      safeSetHandler('previoustrack', null);
      safeSetHandler('nexttrack', null);
    };
  });

  function jumpTo(target: number) {
    const time = Math.max(0, Math.min(session.duration, target));
    if (Math.abs(time - globalTime) >= 5) {
      const mark = { time: globalTime, direction: time > globalTime ? 'Skipped forward' : 'Rewound' };
      setPlaces(prev => [mark, ...prev.filter(p => Math.abs(p.time - globalTime) > 1)].slice(0, 12));
    }
    setUndoTime(expanded && Math.abs(time - globalTime) >= 5 ? globalTime : null);
    seekToGlobal(time);
  }

  function handlePreviousChapter() {
    if (!activeChapter) {
      jumpTo(0);
      return;
    }
    if (globalTime - activeChapter.start > 3 || activeChapterIndex <= 0) {
      jumpTo(activeChapter.start);
      return;
    }
    jumpTo(session.chapters[activeChapterIndex - 1].start);
  }

  function handleNextChapter() {
    if (
      activeChapterIndex >= 0 &&
      activeChapterIndex < session.chapters.length - 1
    ) {
      jumpTo(session.chapters[activeChapterIndex + 1].start);
    }
  }

  const sleepLabel = sleepChapter
    ? sleepChapter.next ? 'Next ch.' : 'Ch. End'
    : sleepUntilMs
      ? formatTimestamp(sleepRemaining)
      : 'Sleep';
  const nextChapter = activeChapterIndex >= 0 ? session.chapters[activeChapterIndex + 1] : undefined;

  const progressPct =
    session.duration > 0
      ? Math.min(100, (globalTime / session.duration) * 100)
      : 0;
  const bookRemaining = Math.max(0, session.duration - globalTime) / speed;
  const playLabel = starting ? 'Pause while loading' : playing ? 'Pause' : nativeError && native?.openPlayback ? 'Retry playback' : 'Play';
  const query = chapterQuery.trim().toLocaleLowerCase();
  const chapters = query ? session.chapters.filter((chapter, i) =>
    chapter.title.toLocaleLowerCase().includes(query) || String(i + 1) === query) : session.chapters;
  const noCover = coverFailed || !session.coverUrl;
  const miniStatus = nativeError ? 'Playback interrupted' : starting ? 'Loading audio…' :
    activeChapter?.title ?? `${formatTimestamp(bookRemaining)} left`;

  useEffect(() => {
    if (!expanded) return;
    function shortcut(event: KeyboardEvent) {
      if (event.defaultPrevented || event.altKey || event.metaKey || event.ctrlKey || document.querySelector('dialog[open]')) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        if (sheet) dismissSheet();
        else if (simple) setSimple(false);
        else setExpanded(false);
        return;
      }
      if (controlsLocked || sheet || event.target instanceof HTMLElement && event.target.closest('input, select, textarea, [contenteditable], [role=slider]')) return;
      if (event.key === 'k' || (event.key === ' ' && !(event.target instanceof Element && event.target.closest('button, a')))) void togglePlay();
      else if (event.key === 'ArrowLeft') jumpTo(Math.max(0, globalTime - skipBackSeconds));
      else if (event.key === 'ArrowRight') jumpTo(Math.min(session.duration, globalTime + skipForwardSeconds));
      else return;
      event.preventDefault();
    }
    document.addEventListener('keydown', shortcut);
    return () => document.removeEventListener('keydown', shortcut);
  });

  const verified = isDownloaded && (!offlineStatus || offlineStatus === 'Available offline');
  const source = fromDownload ? 'On device' :
    !isOnline || waiting || nativeError ? 'Waiting for server' : 'Streaming';
  const pending = pendingSyncCount > 0 ? pendingSyncCount + ' pending sync' : '';

  return (
    <>
      <span role="status" className="sr-only">{source}</span>
      {!native && <audio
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
            void resume(true);
          }
        }}
        onTimeUpdate={() => {
          if (!audioRef.current || !activeTrack) return;
          if (pendingSeekRef.current !== null && audioRef.current.readyState === 0 && audioRef.current.currentTime === 0) return;
          const nextGlobal =
            activeTrack.startOffset + audioRef.current.currentTime;
          if (isPlaying.current && pendingSeekRef.current === null) observePosition(nextGlobal);
          if (
            sleepChapter &&
            nextGlobal >= sleepChapter.end - 0.5
          ) {
            // The final timeupdate may be followed by an already queued ended
            // event. Keep its automatic advance paused until the next play.
            stoppedForSleep.current = true;
            playAfterLoad.current = false;
            audioRef.current.pause();
            setSleepChapter(null);
            syncLatestRef.current();
          }
          // Keep the current source mounted until its ended event. Switching
          // sources on the last timeupdate can discard that event in WebView.
          const nextTrack = session.tracks[activeTrackIndex + 1];
          if (!nextTrack || nextGlobal < nextTrack.startOffset) setGlobalTime(nextGlobal);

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
          stoppedForSleep.current = false;
          isPlaying.current = true;
          setPlaying(true);
          setNeedsTapToPlay(false);
        }}
        onPlaying={() => { setBuffering(false); audibleSince.current ??= performance.now(); }}
        onWaiting={() => { setBuffering(true); pauseListeningClock(); }}
        onSeeking={pauseListeningClock}
        onEndedCapture={pauseListeningClock}
        onPause={() => {
          setBuffering(false);
          pauseListeningClock();
          syncLatestRef.current();
          isPlaying.current = false;
          setPlaying(false);
        }}
        onEnded={() => {
          const next = session.tracks[activeTrackIndex + 1];
          if (next) {
            pendingSeekRef.current = 0;
            playAfterLoad.current = !stoppedForSleep.current;
            setGlobalTime(next.startOffset);
          } else {
            setPlaying(false);
            observePosition(session.duration);
            syncProgress(session.duration);
            if (!stopAfter && !stoppedForSleep.current) onBookEnded?.();
          }
        }}
      />}

      {!expanded && (
        <section
          aria-label="Mini-player"
          className="fixed inset-x-0 bottom-[calc(4rem+env(safe-area-inset-bottom))] z-30 mx-auto max-w-lg px-2 pb-1 sm:px-0"
        >
          {(sleepChapter || sleepUntilMs) && <button type="button" disabled={controlsLocked}
            className="flex min-h-11 w-full items-center justify-center gap-2 rounded-t-xl bg-[var(--bg-surface)] text-sm text-[var(--accent)]"
            onClick={() => {
              if (sleepChapter) {
                const next = session.chapters.find(ch => ch.end > sleepChapter.end);
                if (next) sleepAtChapterEnd(next.end, true);
                else setExpanded(true);
              } else if (sleepUntilMs) {
                const deadline = sleepUntilMs + 300000;
                setSleepUntilMs(deadline);
                native?.control(session.libraryItemId, 'sleep', deadline);
              }
            }}>
            <Moon size={16} /> {sleepChapter ? 'Sleep at ' + formatTimestamp(sleepChapter.end) +
              (session.chapters.some(ch => ch.end > sleepChapter.end) ? ' · +1 chapter' : ' · End of book') : sleepLabel + ' · +5 min'}
          </button>}
          <div className="relative flex min-h-16 items-center overflow-hidden rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface-elevated)] py-1 pl-2 pr-1 shadow-lg">
            <div aria-hidden="true" className="absolute inset-x-0 top-0 h-0.5 bg-[var(--border-subtle)]">
              <div className="h-full" style={{ width: `${progressPct}%`, backgroundColor: 'var(--accent)' }} />
            </div>
            <button
              ref={miniLauncher}
              type="button"
              onClick={() => setExpanded(true)}
              className="flex min-w-0 flex-1 items-center gap-3 rounded-lg text-left"
            >
              <Cover src={session.coverUrl} className="size-11 shrink-0 rounded-lg object-cover" />
              <span className="min-w-0">
                <span className="sr-only">Now Playing: </span>
                <span className="block truncate text-sm font-semibold">{session.title}</span>
                <span className="block truncate text-xs text-[var(--text-secondary)]">
                  {miniStatus}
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
              onClick={() => jumpTo(globalTime - skipBackSeconds)}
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
              aria-label={playLabel}
              className="mini-play grid size-12 shrink-0 place-items-center rounded-full disabled:opacity-40"
            >
              {starting ? <Loader2 className="size-5 motion-safe:animate-spin" /> :
                playing ? <Pause className="size-5 fill-current" /> : <Play className="ml-0.5 size-5 fill-current" />}
            </button>
            <button type="button" disabled={controlsLocked}
              onClick={() => jumpTo(globalTime + skipForwardSeconds)}
              aria-label={`Forward ${skipForwardSeconds} seconds`}
              className="relative grid size-12 shrink-0 place-items-center rounded-xl disabled:opacity-40">
              <RotateCw aria-hidden="true" className="size-7" />
              <span aria-hidden="true" className="absolute mt-1 text-[9px] font-bold tabular-nums">{skipForwardSeconds}</span>
            </button>
          </div>
        </section>
      )}

      {/* Full Screen Player */}
      {expanded && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Now Playing"
          data-locked={controlsLocked} data-panel={!!sidePanel} data-simple={simple}
          className="now-playing fixed inset-0 z-50 bg-[var(--bg-app)] text-[var(--text-primary)] flex flex-col pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)] overflow-hidden"
        >
          <div
            data-testid="now-playing-backdrop"
            aria-hidden="true"
            className="pointer-events-none absolute inset-0 opacity-60"
            style={{
              background: `radial-gradient(circle at 50% 18%, ${ambient.glow}, ${ambient.soft} 38%, transparent 72%)`,
            }}
          />

          {simple && <section className="simple-player relative m-auto w-full max-w-lg p-5 overflow-y-auto text-center space-y-4">
            <button ref={exitSimple} type="button" className="player-sheet-button" onClick={() => setSimple(false)}>Exit simple player</button>
            <h2 className="listening-title text-2xl line-clamp-2">{session.title}</h2>
            <p className="truncate">{activeChapter?.title ?? session.authorName} · {formatTimestamp(globalTime)}</p>
            <button type="button" className="brand-action min-h-28 rounded-3xl w-full text-3xl" onClick={() => void togglePlay()}>{playLabel}</button>
            <div className="grid grid-cols-2 gap-3">
              <button className="player-sheet-button min-h-24" onClick={() => jumpTo(Math.max(0, globalTime - skipBackSeconds))}>Back {skipBackSeconds}s</button>
              <button className="player-sheet-button min-h-24" onClick={() => jumpTo(Math.min(session.duration, globalTime + skipForwardSeconds))}>Forward {skipForwardSeconds}s</button>
            </div>
            <button className="player-sheet-button w-full min-h-20" onClick={() => addMark(globalTime)}>Add bookmark</button>
            {undoBookmark}
            {bookmarkError && <p role="alert">{bookmarkError}</p>}
          </section>}
          {sidePanel && !simple && !controlsLocked && <aside className="desktop-panel">
            <div className="flex flex-wrap gap-2 mb-4">
              {(['Chapters','Queue'] as const).map(panel => <button key={panel} type="button" className="player-sheet-button"
                aria-pressed={sidePanel === panel} onClick={() => setSidePanel(panel)}>{panel}</button>)}
              <button type="button" aria-label="Hide side panel" className="player-sheet-button" onClick={() => setSidePanel(undefined)}>×</button>
            </div>
            {sidePanel === 'Queue' ? queue.length ? <PlayQueueList queue={queue} onSelectQueueItem={onSelectQueueItem}
              onRemoveFromQueue={onRemoveFromQueue} onReorderQueue={onReorderQueue} /> : <p>Play queue is empty</p>
              : session.chapters.length ? session.chapters.map((ch,i) => <button key={ch.id} aria-current={activeChapterIndex === i}
                className="block min-h-12 w-full border-b border-[var(--border-subtle)] py-3 text-left text-sm aria-[current=true]:text-[var(--accent)]"
                onClick={() => jumpTo(ch.start)}>{ch.title} · {formatTimestamp(ch.start)}</button>) : <p>No chapters in this recording</p>}
          </aside>}
          {!simple && <div className="player-header relative z-10 mx-auto flex min-h-14 w-full max-w-lg shrink-0 items-center px-3 sm:px-6">
            <button
              ref={minimizeButton}
              onClick={() => setExpanded(false)}
              className="-ml-1 grid size-12 shrink-0 place-items-center rounded-xl text-[var(--text-secondary)]"
              aria-label="Minimize"
            >
              <ChevronDown className="w-6 h-6" />
            </button>
            <span className="min-w-0 flex-1 truncate text-sm font-semibold">
              {controlsLocked ? 'Controls locked' : 'Now Playing'}
            </span>
            <div className="player-actions -mr-1 flex shrink-0 items-center">
              {onRead && !pairedBook && (
                <button type="button" aria-label="Read ebook" onClick={onRead} disabled={controlsLocked}
                  className="grid size-12 shrink-0 place-items-center rounded-xl text-[var(--text-secondary)] disabled:opacity-50">
                  <BookOpen className="size-5" />
                </button>
              )}
              {onDownload && (
                <button
                  type="button"
                  onClick={() => (downloading ? onCancelDownload : onDownload)?.(session.libraryItemId)}
                  disabled={controlsLocked || (downloading && !onCancelDownload) || isDownloaded || offlineStatus === 'Checking files…' || offlineStatus === 'Streaming required' || !isOnline}
                  className="grid size-12 place-items-center rounded-xl disabled:opacity-75"
                  style={{
                    color: verified ? 'var(--success)' : 'var(--text-secondary)',
                  }}
                  aria-label={
                    downloading
                      ? (onCancelDownload ? 'Cancel download ' : 'Downloading ') + downloadProgress + '%'
                      : offlineStatus === 'Incomplete audio' ? 'Repair download' : isDownloaded || offlineStatus
                        ? offlineStatus || 'Available offline'
                        : downloadProgress > 0
                          ? `Resume download (${downloadProgress}%)`
                          : 'Download for offline'
                  }
                >
                  {downloading ? (
                    <span className="text-xs font-semibold tabular-nums">{downloadProgress}%</span>
                  ) : verified ? (
                    <CheckCircle2 className="w-5 h-5" />
                  ) : (
                    <Download className="w-5 h-5" />
                  )}
                </button>
              )}
              <button
                onClick={() => setSheet('queue')}
                disabled={controlsLocked}
                className="relative grid size-12 place-items-center rounded-xl"
                style={{
                  color: sheet === 'queue' ? 'var(--accent)' : 'var(--text-secondary)',
                }}
                aria-label={queue.length > 0 ? `Queue, ${queue.length} ${queue.length === 1 ? 'book' : 'books'}` : 'Queue'}
              >
                <ListOrdered className="w-5 h-5" />
                {queue.length > 0 && (
                  <span
                    aria-hidden="true"
                    className="absolute top-0.5 right-0.5 min-w-[16px] h-4 px-1 rounded-full text-[10px] font-bold flex items-center justify-center"
                    style={{ backgroundColor: 'var(--gold)', color: 'var(--ink)' }}
                  >
                    {queue.length}
                  </span>
                )}
              </button>
              <button
                type="button"
                onClick={() => controlsLocked ? setControlsLocked(false) : setSheet('options')}
                aria-label={controlsLocked ? 'Unlock playback controls' : 'More playback options'}
                className="grid size-12 shrink-0 place-items-center rounded-xl text-[var(--text-primary)]"
              >
                {controlsLocked ? <><Lock className="size-5" /> Unlock</> : <Ellipsis className="size-6" />}
              </button>
            </div>
          </div>}

          {sheet === 'places' && <PlayerSheet title="Recent places" onDismiss={dismissSheet}>
            {places.length === 0 && <p className="text-sm">Places you leave when jumping through this book will appear here.</p>}
            {places.map(place => <button key={place.time} type="button" className="player-sheet-button mt-2 w-full text-left"
              onClick={() => { jumpTo(place.time); dismissSheet(); }}>
              {session.chapters[chapterAt(session.chapters, place.time)]?.title ?? session.title}
              <span className="block text-sm text-[var(--text-secondary)]">{place.direction} from {formatTimestamp(place.time)}</span>
            </button>)}
          </PlayerSheet>}
          {sheet === 'options' && (
            <PlayerSheet title="Playback options" onDismiss={dismissSheet}>
              <p className="font-semibold">{session.title}</p>
              {session.narratorName && <p className="mt-1 text-sm text-[var(--text-secondary)]">Narrated by {session.narratorName}</p>}
              <p className="mt-1 mb-4 text-sm text-[var(--text-secondary)]">
                {formatTimestamp(bookRemaining)} left at {speed}x
              </p>
              <div className="mb-2 grid gap-2">
                <button type="button" className="player-sheet-button text-left" onClick={() => setSheet('places')}>Recent places ({places.length})</button>
                <button type="button" className="player-sheet-button text-left" onClick={() => { setSimple(true); dismissSheet(); }}>Simple player</button>
                <button type="button" className="player-sheet-button hidden lg:block text-left" onClick={() => {
                  setSidePanel(sidePanel ? undefined : 'Chapters'); dismissSheet();
                }}>{sidePanel ? 'Hide side panel' : 'Show chapters and queue beside player'}</button>
                <p className="hidden lg:block text-xs">K to play or pause · Left and right to skip · Esc to minimize</p>
              </div>
              <button type="button" className="player-sheet-button flex w-full items-center gap-3"
                onClick={() => { setControlsLocked(true); dismissSheet(); }}>
                <Lock className="size-5" /> Lock playback controls
              </button>
              <button type="button" className="player-sheet-button mt-2 flex w-full items-center gap-3" onClick={onClose}>
                <Square className="size-5" /> Stop and close player
              </button>
            </PlayerSheet>
          )}

          {sheet === 'queue' && (
            <PlayerSheet title="Play Queue" onDismiss={dismissSheet}>
              <div className="space-y-3">
                <div className="flex items-center justify-between">
                  <h3 className="text-sm font-semibold text-[var(--text-secondary)]">
                    Up Next ({queue.length})
                  </h3>
                  <ClearQueue queue={queue} clear={onClearQueue} restore={onReorderQueue} />
                </div>

                <label className="flex gap-3 text-sm items-center min-h-11">
                  <input type="checkbox" checked={stopAfter} onChange={e => setStopAfter(e.target.checked)} /> Stop after this book
                </label>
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
                        className="brand-action min-h-12 rounded-xl px-3.5 py-2 text-xs font-semibold shrink-0 disabled:opacity-50 cursor-pointer"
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
                    onSelectQueueItem={(item) => {
                      dismissSheet();
                      onSelectQueueItem?.(item);
                    }}
                    onReorderQueue={onReorderQueue}
                    onRemoveFromQueue={onRemoveFromQueue}
                  />
                )}
              </div>
            </PlayerSheet>
          )}
          {sheet === 'bookmarks' && (
            <PlayerSheet title="Bookmarks" onDismiss={dismissSheet}>
              <div className="space-y-3">
                <div className="flex items-center justify-between">
                  <h3 className="text-sm font-semibold text-[var(--text-secondary)]">
                    Bookmarks ({bookmarks.length})
                  </h3>
                  <span className="text-xs text-[var(--text-muted)]">
                    At {formatTimestamp(bookmarkTime)}
                  </span>
                </div>

                {previewTime != null && listenerId && pairedBook && <section className="p-3 rounded-xl bg-[var(--bg-surface)]">
                  <button type="button" className="player-sheet-button" onClick={() => setPreviewTime(undefined)}>Close preview</button>
                  <PassagePreview listener={listenerId} item={pairedBook} session={session} time={previewTime} local={!!localText} />
                </section>}
                <form onSubmit={e => { e.preventDefault(); addMark(bookmarkTime, bookmarkTitle); }} className="flex gap-2">
                  <input
                    type="text"
                    value={bookmarkTitle}
                    onChange={(e) => setBookmarkTitle(e.target.value)}
                    placeholder={`Note at ${formatTimestamp(bookmarkTime)}`}
                    aria-label="Bookmark title"
                    className="min-w-0 flex-1 rounded-xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] px-3.5 py-2.5 text-sm text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none"
                  />
                  <button
                    type="submit"
                    disabled={bookmarkSaving}
                    aria-label={bookmarkSaving ? 'Saving...' : 'Save bookmark'}
                    className="brand-action rounded-xl px-4 py-2.5 text-xs font-semibold shrink-0 disabled:opacity-50 cursor-pointer"
                  >
                    {bookmarkSaving ? 'Saving...' : 'Save'}
                  </button>
                </form>

                {undoBookmark}
                {markPending > 0 && <p role="status" className="text-xs">{markPending} pending sync · saved on this device</p>}
                {bookmarkError && (
                  <p className="text-xs text-[var(--danger)]">{bookmarkError}</p>
                )}

                {bookmarksLoading ? (
                  <p className="text-xs text-[var(--text-muted)] py-4 text-center">
                    Loading bookmarks...
                  </p>
                ) : bookmarks.length === 0 ? bookmarkError ? null : (
                  <p className="text-xs text-[var(--text-muted)] py-4 text-center">
                    No bookmarks yet
                  </p>
                ) : (
                  <div className="space-y-1.5">
                    {bookmarks.map((bm) => (
                      <div
                        key={`${bm.libraryItemId}-${bm.time}`}
                        className="rounded-xl bg-[var(--bg-surface)]/80 border border-[var(--border-subtle)] flex flex-wrap items-center gap-2 pr-2"
                      >
                        <button
                          type="button"
                          disabled={controlsLocked}
                          onClick={() => {
                            jumpTo(bm.time);
                            dismissSheet();
                          }}
                          className="flex-1 text-left px-4 py-3 flex items-center justify-between gap-3 cursor-pointer min-w-0"
                        >
                          <span className="text-sm font-medium truncate text-[var(--text-primary)]">
                            {bm.title}
                          </span>
                          <span
                            className="text-xs font-medium shrink-0 tabular-nums player-tint"
                          >
                            {formatTimestamp(bm.time)}
                          </span>
                        </button>
                        {pairedBook && <button type="button" className="min-h-11 text-xs font-semibold text-[var(--accent)]"
                          onClick={e => {
                            setPreviewTime(bm.time);
                            const root = e.currentTarget.closest('dialog')?.querySelector('.overflow-y-auto');
                            if (root) root.scrollTop = 0;
                          }}>Show passage</button>}
                        <button
                          type="button"
                          onClick={() => void changeMark(bm, true)}
                          aria-label={`Delete bookmark ${bm.title}`}
                          className="grid size-12 place-items-center rounded-xl text-[var(--text-muted)] hover:text-[var(--danger)] cursor-pointer shrink-0"
                        >
                          <Trash2 className="w-4 h-4" />
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </PlayerSheet>
          )}
          {sheet === 'chapters' && (
            <PlayerSheet title="Chapters" onDismiss={dismissSheet}>
              <div className="space-y-1.5">
                {session.chapters.length > 6 && (
                  <div className="sticky top-0 z-10 bg-[var(--bg-surface-elevated)] pb-2">
                    <input type="search" aria-label="Find a chapter" placeholder="Find a chapter by title or number"
                      className="min-h-12 w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3"
                      value={chapterQuery} onChange={(event) => setChapterQuery(event.target.value)} />
                  </div>
                )}
                {chapters.length === 0 && <p role="status" className="py-4 text-center text-sm">No matching chapters</p>}
                {chapters.map((ch) => {
                  const isCurrent = activeChapter?.id === ch.id;
                  return (
                    <button
                      key={ch.id}
                      ref={isCurrent ? currentChapterButton : undefined}
                      type="button"
                      disabled={controlsLocked}
                      aria-current={isCurrent ? 'true' : undefined}
                      onClick={() => {
                        jumpTo(ch.start);
                        dismissSheet();
                      }}
                      className={`scroll-mt-14 min-h-12 w-full text-left rounded-xl px-4 py-3 flex items-center justify-between gap-3 cursor-pointer border ${
                        isCurrent
                          ? 'text-[var(--text-primary)]'
                          : 'bg-[var(--bg-surface)]/80 border-[var(--border-subtle)] text-[var(--text-primary)] hover:bg-[var(--bg-surface-elevated)]'
                      }`}
                      style={
                        isCurrent
                          ? {
                              backgroundColor: 'var(--accent-soft)',
                              borderColor: 'var(--player-highlight)',
                            }
                          : undefined
                      }
                    >
                      <span className="text-sm font-medium break-words min-w-0">
                        {isCurrent && <Headphones aria-hidden="true" className="mr-2 inline size-4" />}
                        {ch.title}
                      </span>
                      <span className="text-xs text-[var(--text-secondary)] shrink-0 tabular-nums">
                        {formatTimestamp(Math.max(0, ch.end - ch.start))}
                      </span>
                    </button>
                  );
                })}
              </div>
            </PlayerSheet>
          )}
          {onReadAlong && !simple && !controlsLocked && <div className="relative flex flex-wrap justify-center gap-3 text-sm">
            <button type="button" className="min-h-11 text-[var(--text-secondary)]" onClick={onRead}>Read silently</button>
            <button type="button" className="player-sheet-button text-[var(--accent)]" onClick={onReadAlong}>Read along</button>
          </div>}
          {!simple && <div className="player-body relative min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 sm:px-6">
            <div className="player-art relative flex items-center justify-center">
              {noCover ? (
                <div className="player-cover player-cover-placeholder" aria-hidden="true">
                  <BrandMark />
                  <span className="listening-title line-clamp-3">{session.title}</span>
                </div>
              ) : (
                <img src={session.coverUrl} alt="" onError={() => setCoverFailed(true)}
                  className="player-cover" style={{ boxShadow: `0 20px 55px -15px ${ambient.glow}` }} />
              )}
              {!controlsLocked && <button type="button" className="quick-mark" aria-label="Add bookmark"
                onClick={() => addMark(globalTime)}><Bookmark className="size-5" /></button>}
              {undoMark && !sheet && <div className="absolute left-1 bottom-1" role="status">{undoBookmark}</div>}
              {bookmarkError && !sheet && <p role="alert" className="absolute bottom-1 left-1 max-w-[70%] rounded-lg p-2 bg-[var(--bg-surface)] text-xs">{bookmarkError}</p>}
              {!undoMark && undoTime !== null && !controlsLocked && (
                <button type="button" className="player-undo" onClick={() => {
                  seekToGlobal(undoTime);
                  setUndoTime(null);
                }}>
                  <Undo2 aria-hidden="true" className="size-4" /> Undo jump · {formatTimestamp(undoTime)}
                </button>
              )}
            </div>

            <div className="player-details w-full max-w-md mx-auto">
              <div className="player-metadata text-center mb-2">
                <div className="playback-source">
                  <span>{source}</span>
                  {pending && <span>{pending}</span>}
                </div>
                <h2 className="listening-title text-2xl sm:text-3xl leading-tight line-clamp-2">
                  {session.title}
                </h2>
                <div className="contributors flex flex-wrap items-center justify-center gap-x-1.5 gap-y-0.5 mt-1">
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
              </div>

              <PlaybackTimeline session={session} position={globalTime} speed={speed} locked={controlsLocked}
                bookmarks={bookmarks} onJump={jumpTo} onChapters={() => setSheet('chapters')} />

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
                  onClick={() => jumpTo(globalTime - skipBackSeconds)}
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
                  className="grid size-[70px] shrink-0 place-items-center rounded-full brand-action shadow-lg cursor-pointer disabled:opacity-60"
                  aria-label={playLabel}
                >
                  {starting ? <Loader2 className="size-7 motion-safe:animate-spin" /> : playing ? (
                    <Pause className="w-7 h-7 fill-current" />
                  ) : (
                    <Play className="size-7 fill-current ml-0.5" />
                  )}
                </button>

                <button
                  type="button"
                  onClick={() => jumpTo(globalTime + skipForwardSeconds)}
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
                <PlayerSheet title="Playback speed" onDismiss={dismissSheet}>
                <div className="space-y-4">
                  <div className="grid grid-cols-[repeat(auto-fit,minmax(min(4rem,100%),1fr))] gap-2">
                    {SPEEDS.map((s) => {
                      const active = Math.abs(speed - s) < 0.01;
                      return (
                        <button
                          key={s}
                          type="button"
                          aria-pressed={active}
                          onClick={() => {
                            selectSpeed(s);
                            dismissSheet();
                          }}
                          style={
                            active
                              ? {
                                  backgroundColor: 'var(--accent-soft)',
                                  borderColor: 'var(--player-highlight)',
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
                  <button type="button" className="player-sheet-button w-full text-sm" onClick={() => {
                    setRememberSpeed(false); saveBookSpeed(null); setSpeed(defaultSpeed);
                  }}>Reset to account default ({defaultSpeed}×)</button>
                  {speedKey && (
                    <label className="flex min-h-12 items-center gap-3 text-sm">
                      <input
                        type="checkbox"
                        checked={rememberSpeed}
                        onChange={(event) => {
                          const remember = event.target.checked;
                          setRememberSpeed(remember);
                          saveBookSpeed(remember ? speed : null);
                        }}
                      />
                      Remember speed for this book on this device
                    </label>
                  )}
                </div>
                </PlayerSheet>
              )}

              {sheet === 'sleep' && (
                <PlayerSheet title="Sleep timer" onDismiss={dismissSheet}>
                  <div className="grid grid-cols-3 gap-2">
                    {SLEEP_PRESETS_MINUTES.map((minutes) => (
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
                      <button type="button" className="player-sheet-button" onClick={() => sleepAtChapterEnd(activeChapter.end, false)}>
                        End of Chapter
                      </button>
                      <button type="button" disabled={!nextChapter} className="player-sheet-button" onClick={() => nextChapter && sleepAtChapterEnd(nextChapter.end, true)}>
                        End of Next Chapter
                      </button>
                    </div>
                  )}
                  {(sleepUntilMs !== null || sleepChapter) && (
                    <button
                      type="button"
                      className="player-sheet-button mt-3 w-full"
                      onClick={() => {
                        setSleepUntilMs(null);
                        setSleepChapter(null);
                        native?.control(session.libraryItemId, 'sleep', 0);
                        native?.control(session.libraryItemId, 'chapterSleep', -1);
                        dismissSheet();
                      }}
                    >
                      Turn off timer
                    </button>
                  )}
                </PlayerSheet>
              )}

              {nativeError && (
                <div role="alert" className="mb-2 flex items-center justify-center gap-3 text-sm">
                  <span>{nativeError}</span>
                  {native?.openPlayback && <button type="button" className="player-sheet-button" disabled={controlsLocked}
                    onClick={() => void resume()}>Retry</button>}
                </div>
              )}
              {needsTapToPlay && (
                <p role="status" className="mb-2 text-center text-xs text-[var(--text-secondary)]">Tap Play to start listening.</p>
              )}
              <div className="player-dock grid grid-cols-4 gap-1 border-t border-[var(--border-subtle)] pt-2">
                <button
                  type="button"
                  onClick={() => setSheet('speed')}
                  className="player-dock-button"
                  disabled={controlsLocked}
                  aria-label={`${speed}x Speed`}
                  data-active={speed !== 1}
                >
                  <Gauge aria-hidden="true" className="size-5" />
                  <span>{speed}x Speed</span>
                </button>
                <button
                  type="button"
                  onClick={() => setSheet('sleep')}
                  className="player-dock-button"
                  disabled={controlsLocked}
                  aria-label={sleepUntilMs || sleepChapter ? `Sleep timer, ${sleepLabel}` : 'Sleep timer'}
                  data-active={Boolean(sleepUntilMs || sleepChapter)}
                >
                  <Moon aria-hidden="true" className="size-5" />
                  <span>{sleepLabel}</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setBookmarkTime(Math.max(0, Math.floor(globalTime)));
                    setSheet('bookmarks');
                  }}
                  className="player-dock-button" disabled={controlsLocked}
                >
                  <Bookmark aria-hidden="true" className="size-5" />
                  <span>Bookmarks</span>
                </button>
                <button
                  type="button"
                  disabled={controlsLocked || session.chapters.length === 0}
                  onClick={() => setSheet('chapters')}
                  className="player-dock-button"
                >
                  <ListMusic aria-hidden="true" className="size-5" />
                  <span>Chapters</span>
                </button>
              </div>
            </div>
          </div>}
        </div>
      )}
    </>
  );
}
