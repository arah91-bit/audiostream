import { ClearQueue } from './ConfirmDialog';
import './player-access.css';
import { seekDescription } from './seekDescription';
import type HlsClient from 'hls.js';
import { useEffect, useImperativeHandle, useMemo, useRef, useState, type CSSProperties, type ReactNode, type Ref } from 'react';
import {
  Bookmark,
  BookOpen,
  CheckCircle2,
  ChevronDown,
  Download,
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
  Unlock,
  X,
} from 'lucide-react';
import {
  parseSeriesLabel,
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
import { api, formatTimestamp } from '../api';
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
const SPEEDS = [0.5, 1, 1.25, 1.5, 2, 3, 3.5];
const SLEEP_PRESETS_MINUTES = [10, 15, 30, 45, 60];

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

export function AudioPlayer({
  ref,
  listenerId,
  session: opened,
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
  const [localTracks, setLocalTracks] = useState(() => isDownloaded ? playableDownload(opened, listenerId) : undefined);
  const session = localTracks ? { ...opened, tracks: localTracks, playbackMethod: undefined } : opened;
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

  const [sheet, setSheet] = useState<'chapters' | 'bookmarks' | 'queue' | 'speed' | 'sleep' | null>(null);
  const showChapters = sheet === 'chapters';
  const showBookmarks = sheet === 'bookmarks';
  useEffect(() => {
    if (!expanded) setSheet(null);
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
  const [playbackError, setPlaybackError] = useState<string | null>(null);
  const [needsTapToPlay, setNeedsTapToPlay] = useState(false);
  const [activeTrackIndex, setActiveTrackIndex] = useState(() =>
    trackIndexAt(session.tracks, session.currentTime)
  );
  const [globalTime, setGlobalTime] = useState(session.currentTime);
  const defaultSpeed = preferences?.defaultSpeed ?? 1;
  const speedKey = listenerId
    ? `audiostream:book-speed:${encodeURIComponent(listenerId)}:${encodeURIComponent(session.libraryItemId)}`
    : null;
  const [speed, setSpeed] = useState(() => readBookSpeed(speedKey) ?? defaultSpeed);
  const [rememberSpeed, setRememberSpeed] = useState(() => readBookSpeed(speedKey) !== null);
  useEffect(() => {
    const saved = readBookSpeed(speedKey);
    setSpeed(saved ?? defaultSpeed);
    setRememberSpeed(saved !== null);
  }, [speedKey, session.sessionId, defaultSpeed]);
  const [sleepUntilMs, setSleepUntilMs] = useState<number | null>(null);
  const [sleepChapter, setSleepChapter] = useState<{ end: number; next: boolean } | null>(null);
  const [sleepMinutes, setSleepMinutes] = useState('');
  const [sleepRemaining, setSleepRemaining] = useState(0);
  const [ambient, setAmbient] = useState<AmbientAccent>(() =>
    getFallbackAmbientAccent(session.coverUrl)
  );

  const listeningStartedAt = useRef<number | null>(null);
  const unreportedListeningMs = useRef(0);
  const playAfterLoad = useRef(false);
  const stoppedForSleep = useRef(false);
  const pendingSeekRef = useRef<number | null>(null);
  const lastReportedPosition = useRef(session.currentTime);
  const latestChangeAt = useRef(0);
  const currentChapterButton = useRef<HTMLButtonElement>(null);
  const syncLatestRef = useRef<(keepalive?: boolean) => void>(() => {});
  const observedPosition = useRef({ time: session.currentTime, timestamp: 0 });
  const isPlaying = useRef(false);
  const pendingUpload = useRef<PlaybackCheckpoint | null>(null);
  const lastUpload = useRef<Promise<void> | null>(null);
  const closing = useRef<Promise<void> | null>(null);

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
    if (showChapters) currentChapterButton.current?.scrollIntoView?.({ block: 'nearest' });
  }, [showChapters]);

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
    setBookmarks([]);
    setBookmarkTitle('');
    setBookmarkError(null);
  }, [session.libraryItemId]);

  useEffect(() => {
    if (!showBookmarks) return;
    let cancelled = false;
    setBookmarksLoading(true);
    setBookmarkError(null);

    void api
      .listBookmarks(session.libraryItemId)
      .then((data) => {
        if (!cancelled) {
          setBookmarks(data.bookmarks);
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
        if (!cancelled) setBookmarksLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [showBookmarks, session.libraryItemId]);

  const handleCreateBookmark = async (e: React.FormEvent) => {
    e.preventDefault();
    if (bookmarkSaving) return;
    const time = Math.max(0, Math.floor(globalTime));
    const title =
      bookmarkTitle.trim() || `Bookmark at ${formatTimestamp(time)}`;
    setBookmarkSaving(true);
    setBookmarkError(null);
    try {
      const { bookmark } = await api.createBookmark(
        session.libraryItemId,
        title,
        time
      );
      setBookmarks((prev) =>
        [...prev.filter((b) => b.time !== bookmark.time), bookmark].sort(
          (a, b) => a.time - b.time
        )
      );
      setBookmarkTitle('');
    } catch (err) {
      setBookmarkError(
        err instanceof Error ? err.message : 'Failed to create bookmark'
      );
    } finally {
      setBookmarkSaving(false);
    }
  };

  const handleDeleteBookmark = async (time: number) => {
    setBookmarkError(null);
    try {
      await api.deleteBookmark(session.libraryItemId, time);
      setBookmarks((prev) => prev.filter((b) => b.time !== time));
    } catch (err) {
      setBookmarkError(
        err instanceof Error ? err.message : 'Failed to delete bookmark'
      );
    }
  };

  const activeTrack: AudioTrack | undefined = session.tracks[activeTrackIndex];

  const activeChapterIndex = useMemo(() => {
    if (session.chapters.length === 0) return -1;
    const idx = session.chapters.findIndex(
      (c) => globalTime >= c.start && globalTime < c.end
    );
    if (idx >= 0) return idx;
    if (globalTime >= session.chapters[session.chapters.length - 1].end) {
      return session.chapters.length - 1;
    }
    return 0;
  }, [globalTime, session.chapters]);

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

  function takeCheckpoint(time: number): PlaybackCheckpoint | undefined {
    const timeListened = takeListeningSeconds();
    if (time === lastReportedPosition.current && timeListened <= 0) return undefined;

    const timestamp = observedPosition.current.timestamp > latestChangeAt.current
      ? observedPosition.current.timestamp
      : Math.max(Date.now(), latestChangeAt.current + 1);
    const moved = time !== lastReportedPosition.current && observedPosition.current.timestamp > 0;
    observedPosition.current = { time, timestamp };
    if (moved) onPassageCheckpoint?.(time, timestamp);
    onListeningPosition?.(session, time, timestamp);
    lastReportedPosition.current = time;
    latestChangeAt.current = timestamp;
    return {
      libraryItemId: session.libraryItemId,
      sessionId: session.sessionId,
      currentTime: time,
      timeListened,
      duration: session.duration,
      timestamp,
    };
  }

  function syncProgress(time: number, keepalive = false) {
    if (native || closing.current) return;
    const info = takeCheckpoint(time);
    if (!info) {
      if (keepalive && pendingUpload.current) onOfflineProgress?.(pendingUpload.current);
      return;
    }
    const { timestamp } = info;
    if (keepalive || navigator.onLine === false) onOfflineProgress?.(info);
    if (navigator.onLine === false) return;

    pendingUpload.current = info;
    const upload = session.sessionId.startsWith('offline-')
      ? api.syncItemProgress(session.libraryItemId, time, session.duration, timestamp, listenerId, keepalive)
      : api.syncSession(session.sessionId, time, info.timeListened, session.duration, {
        libraryItemId: session.libraryItemId, changedAt: timestamp, listenerId, keepalive,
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

  function closePlayback() {
    if (closing.current) return closing.current;
    if (native) return Promise.resolve();
    const { time } = captureLatestPosition();
    stopListening();
    if (session.sessionId.startsWith('offline-')) {
      syncProgress(time, true);
      closing.current = Promise.resolve();
    } else {
      const latest = takeCheckpoint(time);
      const { sessionId, libraryItemId } = session;
      const checkpoint = latest && {
        currentTime: latest.currentTime, timeListened: latest.timeListened, duration: latest.duration,
      };
      const timestamp = latest?.timestamp ?? Date.now();
      const deferClose = () => onOfflineClose?.({ sessionId, libraryItemId, timestamp, checkpoint });
      if (navigator.onLine === false) {
        deferClose();
        closing.current = Promise.resolve();
      } else {
        closing.current = Promise.resolve(lastUpload.current).then(async () => {
          try {
            await api.closeSession(sessionId, listenerId, checkpoint && {
              ...checkpoint, libraryItemId, changedAt: timestamp,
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

  async function resume() {
    if (native) {
      native.control(session.libraryItemId, 'play', 0);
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
    dismissSheet: () => {
      if (!sheet) return false;
      setSheet(null);
      return true;
    },
    resume: () => void resume(),
    close: closePlayback,
    passagePosition: captureLatestPosition,
    applyPosition: (libraryItemId, currentTime, rejectedAt) => {
      if (libraryItemId !== session.libraryItemId || observedPosition.current.timestamp > rejectedAt) return;
      lastReportedPosition.current = currentTime;
      seekToGlobal(currentTime, false);
    },
  }));

  async function togglePlay() {
    if (native) {
      native.control(session.libraryItemId, playing ? 'pause' : 'play', 0);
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
    setLocalTracks(tracks);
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
    setGlobalTime(session.currentTime);
    const initialTrackIndex = trackIndexAt(session.tracks, session.currentTime);
    setActiveTrackIndex(initialTrackIndex);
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

    const initialLocal = Math.max(0, session.currentTime - track.startOffset);
    pendingSeekRef.current = initialLocal;
    audio.playbackRate = speed;

    let cancelled = false;
    const startPlayback = () => {
      if (autoPlay && (canAutoplay?.() ?? true)) {
        audio.play()
          .then(() => { if (!cancelled) setNeedsTapToPlay(false); })
          .catch(error => {
            if (!cancelled && error?.name !== 'AbortError') {
              onAutoplayBlocked?.();
              setNeedsTapToPlay(true);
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
  }, [session.sessionId, session.playbackMethod]);

  // Apply playback speed
  useEffect(() => {
    native?.control(session.libraryItemId, 'speed', speed);
    if (audioRef.current) {
      audioRef.current.preservesPitch = true;
      audioRef.current.playbackRate = speed;
    }
  }, [speed, native, session.libraryItemId]);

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

  useEffect(() => {
    const checkpoint = () => syncLatestRef.current(true);
    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') checkpoint();
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    window.addEventListener('pagehide', checkpoint);
    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('pagehide', checkpoint);
      checkpoint();
    };
  }, [session.sessionId]);

  useEffect(() => {
    if (!playing || native) return;
    const { connection } = navigator as Navigator & {
      connection?: EventTarget & { type?: string; effectiveType?: string; saveData?: boolean };
    };
    let timer: ReturnType<typeof setInterval>;
    let interval: number;
    function scheduleCheckpoint() {
      const metered = connection?.saveData || connection?.type === 'cellular' ||
        ['slow-2g', '2g', '3g'].includes(connection?.effectiveType ?? '');
      const nextInterval = metered ? 30_000 : 15_000;
      if (nextInterval === interval) return;
      clearInterval(timer);
      interval = nextInterval;
      timer = setInterval(() => syncLatestRef.current(), interval);
    }
    scheduleCheckpoint();
    connection?.addEventListener?.('change', scheduleCheckpoint);
    return () => {
      clearInterval(timer);
      connection?.removeEventListener?.('change', scheduleCheckpoint);
    };
  }, [playing, native, session.sessionId]);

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
        native?.control(session.libraryItemId, 'pause', 0);
        setSleepUntilMs(null);
      }
    }
    updateCountdown();
    const id = setInterval(updateCountdown, 1000);
    return () => clearInterval(id);
  }, [sleepUntilMs, native, session.libraryItemId]);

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
    if (sleepChapter && state.position >= sleepChapter.end - 0.5) {
      native.control(session.libraryItemId, 'pause', 0);
      setSleepChapter(null);
    }
    const remaining = session.duration - state.position;
    if (!state.finished && session.duration > 0 && (
      state.position / session.duration >= 0.9 || (session.duration > 900 && remaining <= 900)
    )) onNearEnd?.({ globalTime: state.position, duration: session.duration });
    if (state.finished && !nativeFinished.current) {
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
    native?.control(session.libraryItemId, 'chapterSleep', sleepChapter?.end ?? -1);
  }, [native, session.libraryItemId, sleepChapter]);

  function startSleepCountdown(minutes: number) {
    setSleepChapter(null);
    setSleepUntilMs(Date.now() + minutes * 60_000);
    setSleepRemaining(minutes * 60);
    setSheet(null);
  }

  function sleepAtChapterEnd(end: number, next: boolean) {
    setSleepUntilMs(null);
    setSleepChapter({ end, next });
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

  function handlePreviousChapter() {
    if (!activeChapter) {
      seekToGlobal(0);
      return;
    }
    if (globalTime - activeChapter.start > 3 || activeChapterIndex <= 0) {
      seekToGlobal(activeChapter.start);
      return;
    }
    seekToGlobal(session.chapters[activeChapterIndex - 1].start);
  }

  function handleNextChapter() {
    if (
      activeChapterIndex >= 0 &&
      activeChapterIndex < session.chapters.length - 1
    ) {
      seekToGlobal(session.chapters[activeChapterIndex + 1].start);
    }
  }

  const chapterDuration = activeChapter
    ? Math.max(1, activeChapter.end - activeChapter.start)
    : 0;
  const chapterElapsed = activeChapter
    ? Math.max(0, Math.min(chapterDuration, globalTime - activeChapter.start))
    : 0;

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
  const chapterRemaining = Math.max(0, chapterDuration - chapterElapsed) / speed;

  const source = fromDownload ? 'On device' :
    !isOnline || waiting || playbackError ? 'Waiting for server' : 'Streaming';
  const pending = pendingSyncCount > 0 ? pendingSyncCount + ' pending sync' : '';

  return (
    <>
      <span role="status" className="sr-only">{source}</span>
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
            void resume();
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
          stoppedForSleep.current = false;
          onListeningPosition?.(session, observedPosition.current.time, Date.now());
          isPlaying.current = true;
          setPlaying(true);
          setNeedsTapToPlay(false);
        }}
        onPlaying={({ currentTarget: audio }) => {
          setBuffering(false);
          if (canAutoplay && !canAutoplay()) {
            audio.pause();
            onAutoplayBlocked?.();
            return;
          }
          onAudioStarted?.();
          startListening();
        }}
        onWaiting={() => { setBuffering(true); stopListening(); }}
        onSeeking={stopListening}
        onSeeked={({ currentTarget: audio }) => {
          // A seek within buffered audio can resume without another playing event.
          if (!audio.paused && !audio.seeking && audio.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA) {
            setBuffering(false);
            startListening();
          }
        }}
        onEmptied={stopListening}
        onError={() => {
          onAutoplayBlocked?.();
          stopListening();
          if (session.playbackMethod === 'hls') {
            setPlaybackError('Audiobookshelf streaming could not start or was interrupted.');
          }
        }}
        onPause={() => {
          setBuffering(false);
          stopListening();
          syncLatestRef.current();
          isPlaying.current = false;
          setPlaying(false);
        }}
        onEnded={() => {
          stopListening();
          isPlaying.current = false;
          const next = session.tracks[activeTrackIndex + 1];
          if (next) {
            pendingSeekRef.current = 0;
            setActiveTrackIndex(activeTrackIndex + 1);
            setGlobalTime(next.startOffset);
            playAfterLoad.current = !stoppedForSleep.current;
          } else {
            setPlaying(false);
            observePosition(session.duration);
            syncProgress(session.duration);
            if (!stoppedForSleep.current) onBookEnded?.();
          }
        }}
      />}

      {!expanded && (
        <section
          aria-label="Mini-player"
          className="fixed inset-x-0 bottom-[calc(4rem+env(safe-area-inset-bottom))] z-30 mx-auto max-w-lg px-2 pb-1 sm:px-0"
        >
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
      {expanded && (
        <div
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
                onClick={onClose}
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
              {onDownload && (
                <button
                  type="button"
                  onClick={() => onDownload(session.libraryItemId)}
                  disabled={controlsLocked || downloading || isDownloaded}
                  className="grid size-12 place-items-center rounded-xl disabled:opacity-75"
                  style={{
                    color: isDownloaded ? '#10b981' : 'var(--text-secondary)',
                  }}
                  aria-label={
                    downloading
                      ? `Downloading ${downloadProgress}%`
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
              )}
              <button
                disabled={controlsLocked}
                onClick={() => setSheet('queue')}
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

          {sheet === 'queue' && (
            <PlayerSheet title="Play Queue" onDismiss={() => setSheet(null)}>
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
            </PlayerSheet>
          )}
          {showBookmarks && (
            <PlayerSheet title="Bookmarks" onDismiss={() => setSheet(null)}>
              <div className="space-y-3">
                <div className="flex items-center justify-between">
                  <h3 className="text-sm font-semibold text-[var(--text-secondary)]">
                    Bookmarks ({bookmarks.length})
                  </h3>
                  <span className="text-xs text-[var(--text-muted)]">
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
                    className="flex-1 rounded-xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] px-3.5 py-2.5 text-sm text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none"
                  />
                  <button
                    type="submit"
                    disabled={bookmarkSaving}
                    aria-label={bookmarkSaving ? 'Saving...' : 'Save bookmark'}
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

                {bookmarksLoading ? (
                  <p className="text-xs text-[var(--text-muted)] py-4 text-center">
                    Loading bookmarks...
                  </p>
                ) : bookmarks.length === 0 ? (
                  <p className="text-xs text-[var(--text-muted)] py-4 text-center">
                    No bookmarks yet
                  </p>
                ) : (
                  <div className="space-y-1.5">
                    {bookmarks.map((bm) => (
                      <div
                        key={`${bm.libraryItemId}-${bm.time}`}
                        className="rounded-xl bg-[var(--bg-surface)]/80 border border-[var(--border-subtle)] flex items-center gap-2 pr-2"
                      >
                        <button
                          type="button"
                          disabled={controlsLocked}
                          onClick={() => {
                            seekToGlobal(bm.time);
                            setSheet(null);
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
                        <button
                          type="button"
                          onClick={() => handleDeleteBookmark(bm.time)}
                          aria-label={`Delete bookmark ${bm.title}`}
                          className="grid size-12 place-items-center rounded-xl text-[var(--text-muted)] hover:text-red-400 cursor-pointer shrink-0"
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
          {showChapters && (
            <PlayerSheet title="Chapters" onDismiss={() => setSheet(null)}>
              <div className="space-y-1.5">
                <h3 className="text-sm font-semibold text-[var(--text-secondary)] mb-3">
                  Chapters ({session.chapters.length})
                </h3>
                {session.chapters.map((ch, index) => {
                  const isCurrent = activeChapter?.id === ch.id;
                  return (
                    <button
                      key={ch.id}
                      ref={isCurrent ? currentChapterButton : undefined}
                      type="button"
                      disabled={controlsLocked}
                      aria-current={isCurrent ? 'true' : undefined}
                      onClick={() => {
                        seekToGlobal(ch.start);
                        setSheet(null);
                      }}
                      className={`w-full text-left rounded-xl px-4 py-3 flex items-center justify-between gap-3 cursor-pointer border ${
                        isCurrent
                          ? 'text-[var(--text-primary)]'
                          : 'bg-[var(--bg-surface)]/80 border-[var(--border-subtle)] text-[var(--text-primary)] hover:bg-[var(--bg-surface-elevated)]'
                      }`}
                      style={
                        isCurrent
                          ? {
                              backgroundColor: ambient.soft,
                              borderColor: ambient.primary,
                            }
                          : undefined
                      }
                    >
                      <span className="min-w-0 break-words text-sm font-medium">
                        {ch.title?.trim() || `Chapter ${index + 1}`}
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
                    onClick={() => setSheet('chapters')}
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
                      Remember speed for this book
                    </label>
                  )}
                </div>
                </PlayerSheet>
              )}

              {sheet === 'sleep' && (
                <PlayerSheet title="Sleep timer" onDismiss={() => setSheet(null)}>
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
                        setSheet(null);
                      }}
                    >
                      Turn off timer
                    </button>
                  )}
                </PlayerSheet>
              )}



              {playbackError && <p role="alert" className="text-sm text-[var(--text-secondary)]">{playbackError}</p>}
              {needsTapToPlay && (
                <p role="status" className="mb-2 text-center text-xs text-[var(--text-secondary)]">Tap Play to start listening.</p>
              )}
              <div className="player-dock grid grid-cols-4 gap-1 border-t border-[var(--border-subtle)] pt-2">
                <button
                  type="button"
                  disabled={controlsLocked}
                  onClick={() => setSheet('speed')}
                  className="player-dock-button"
                  aria-label={`${speed}x Speed`}
                  data-active={speed !== 1}
                >
                  <Gauge aria-hidden="true" className="size-5" />
                  <span>{speed}x Speed</span>
                </button>
                <button
                  type="button"
                  disabled={controlsLocked}
                  onClick={() => setSheet('sleep')}
                  className="player-dock-button"
                  aria-label={sleepUntilMs || sleepChapter ? `Sleep timer, ${sleepLabel}` : 'Sleep timer'}
                  data-active={Boolean(sleepUntilMs || sleepChapter)}
                >
                  <Moon aria-hidden="true" className="size-5" />
                  <span>{sleepLabel}</span>
                </button>
                <button
                  type="button"
                  disabled={controlsLocked}
                  onClick={() => setSheet('bookmarks')}
                  className="player-dock-button"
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
          </div>
          {expandedNavigation}
        </div>
      )}
    </>
  );
}
