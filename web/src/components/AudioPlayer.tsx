import { useEffect, useEffectEvent, useMemo, useRef, useState } from 'react';
import type Hls from 'hls.js';
import {
  Bookmark,
  CheckCircle2,
  ChevronDown,
  Download,
  ListMusic,
  ListOrdered,
  Loader2,
  Moon,
  Pause,
  Play,
  RotateCcw,
  RotateCw,
  SkipBack,
  SkipForward,
  SlidersHorizontal,
  Trash2,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import {
  DEFAULT_SLEEP_TIMER_PREFERENCES,
  isAtPlaybackEnd,
  HLS_MIME_TYPE,
  parseSeriesLabel,
  shouldAdoptServerAtCachedStart,
  type AudioBookmark,
  type AudioProcessingPreferences,
  type AudioTrack,
  type CatalogBook,
  type Edition,
  type ListeningEvent,
  type PlaybackPosition,
  type PlaybackSession,
  type PlayQueueItem,
  type UserPreferences,
  type UserPreferencesPatch,
} from '@audiostream/shared';
import {
  applyAmbientAccent,
  extractAmbientAccent,
  getFallbackAmbientAccent,
  type AmbientAccent,
} from '../ambientColor';
import { api, formatTimestamp, PLAYBACK_UNAVAILABLE } from '../api';
import { bookAudioOverride, DEFAULT_AUDIO_PROCESSING_PREFERENCES } from '../audioProcessing';
import { getPlaybackAudioGraph } from '../playbackAudioGraph';
import type { ResolvedTheme } from '../theme';
import { AudioProcessingSettings as AudioProcessingSettingsPanel } from './AudioProcessingSettings';
import type { ActivePlaybackState } from './BottomNav';
import { PlayQueueList } from './PlayQueueList';
import { useSleepTimer } from './useSleepTimer';
import {
  usePlaybackSessionSync,
  type OfflinePlaybackProgress,
} from './usePlaybackSessionSync';

interface Props {
  session: PlaybackSession;
  liveUpdate?: Extract<ListeningEvent, { type: 'progress' | 'resync' }>;
  onClose: () => void;
  autoPlay?: boolean;
  preferences?: UserPreferences;
  onUpdatePreferences?: (patch: UserPreferencesPatch) => void;
  theme?: ResolvedTheme;
  expanded?: boolean;
  onExpandedChange?: (expanded: boolean) => void;
  onPlaybackStateChange?: (state: ActivePlaybackState) => void;
  queue?: PlayQueueItem[];
  onAddToQueue?: (book: CatalogBook, edition: Edition) => void;
  onReorderQueue?: (nextQueue: PlayQueueItem[]) => void;
  onRemoveFromQueue?: (bookId: string) => void;
  onClearQueue?: () => void;
  onPlayQueueItem?: (item: PlayQueueItem) => void;
  onNearEnd?: (info: { globalTime: number; duration: number }) => void;
  onBookEnded?: () => void;
  onFinished?: (libraryItemId: string) => void;
  onRestart?: () => Promise<void>;
  onSelectAuthor?: (author: string) => void;
  onSelectSeries?: (seriesTitle: string) => void;
  isDownloaded?: boolean;
  downloading?: boolean;
  downloadProgress?: number;
  onDownload?: (libraryItemId: string) => void;
  onCancelDownload?: () => void;
  onOfflineProgress?: (info: OfflinePlaybackProgress) => void;
  onRemotePosition?: (position: PlaybackPosition) => void;
}

const SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2, 2.5, 3];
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

type PlayerPanel = 'chapters' | 'bookmarks' | 'queue';
const WIDE_VIEWPORT_QUERY = '(min-width: 768px)';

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

function shouldAutoFinish(session: PlaybackSession, time: number) {
  const lastChapter = session.chapters.at(-1);
  const inClosingChapter =
    lastChapter &&
    time >= lastChapter.start &&
    time < lastChapter.end &&
    CLOSING_CHAPTER.test(lastChapter.title.trim());
  return (
    time > 0 &&
    (inClosingChapter ||
      (session.duration > 0 &&
        session.duration - time <= Math.min(60, session.duration * 0.02)))
  );
}

export function AudioPlayer({
  session: requestedSession,
  liveUpdate,
  onClose,
  autoPlay = true,
  preferences,
  onUpdatePreferences,
  theme = 'dark',
  expanded: controlledExpanded,
  onExpandedChange,
  onPlaybackStateChange,
  queue = [],
  onAddToQueue,
  onReorderQueue,
  onRemoveFromQueue,
  onClearQueue,
  onPlayQueueItem,
  onNearEnd,
  onBookEnded,
  onFinished,
  onRestart,
  onSelectAuthor,
  onSelectSeries,
  isDownloaded = false,
  downloading = false,
  downloadProgress = 0,
  onDownload,
  onCancelDownload,
  onOfflineProgress,
  onRemotePosition,
}: Props) {
  const [replacement, setReplacement] = useState<{ originalId: string; session: PlaybackSession }>();
  const session = replacement?.originalId === requestedSession.sessionId ? replacement.session : requestedSession;
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const nowPlayingDialogRef = useRef<HTMLDivElement | null>(null);
  const fallbackRequestRef = useRef<symbol | null>(null);
  const [playbackError, setPlaybackError] = useState(false);
  const [internalExpanded, setInternalExpanded] = useState(false);
  const expanded = controlledExpanded ?? internalExpanded;
  const setExpanded = (next: boolean) => {
    setInternalExpanded(next);
    onExpandedChange?.(next);
  };

  const skipBackSeconds = preferences?.skipBackSeconds ?? 15;
  const sleepPreferences = preferences?.sleepTimer ?? DEFAULT_SLEEP_TIMER_PREFERENCES;
  const skipForwardSeconds = preferences?.skipForwardSeconds ?? 30;
  const audioPreferences = preferences?.audioProcessing ?? DEFAULT_AUDIO_PROCESSING_PREFERENCES;
  const audioSettings = bookAudioOverride(audioPreferences, session.libraryItemId) ?? audioPreferences.defaults;
  const [showAudioSettings, setShowAudioSettings] = useState(false);

  function applyAudioSettings(next: AudioProcessingPreferences) {
    // Resume the context from this input gesture, before the preference write.
    if (audioRef.current && allowAudioGraph) {
      const settings = bookAudioOverride(next, session.libraryItemId) ?? next.defaults;
      void getPlaybackAudioGraph(audioRef.current).applyAudioProcessing(settings);
    }
    onUpdatePreferences?.({ audioProcessing: next });
    setShowAudioSettings(false);
  }

  const isWide = useWideViewport();
  const [activePanel, setActivePanel] = useState<PlayerPanel | null>(null);
  const showChapters = activePanel === 'chapters';
  const showBookmarks = activePanel === 'bookmarks';
  const showQueue = activePanel === 'queue';
  const sideTab: PlayerPanel = activePanel ?? 'chapters';
  const activeChapterRef = useRef<HTMLButtonElement | null>(null);
  const hasCenteredChapterRef = useRef(false);
  const [queueSearchQuery, setQueueSearchQuery] = useState('');
  const [queueSearchResults, setQueueSearchResults] = useState<CatalogBook[] | null>(null);
  const [queueSearching, setQueueSearching] = useState(false);
  const [bookmarks, setBookmarks] = useState<AudioBookmark[]>([]);
  const [bookmarksLoading, setBookmarksLoading] = useState(false);
  const [bookmarkError, setBookmarkError] = useState<string | null>(null);
  const [bookmarkTitle, setBookmarkTitle] = useState('');
  const [bookmarkSaving, setBookmarkSaving] = useState(false);
  const [showSpeedPicker, setShowSpeedPicker] = useState(false);
  const [showSleepPicker, setShowSleepPicker] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [muted, setMuted] = useState(false);
  const [shortcutStatus, setShortcutStatus] = useState<string | null>(null);
  const shortcutStatusTimerRef = useRef<number | null>(null);
  const [needsTapToPlay, setNeedsTapToPlay] = useState(false);
  const [globalTime, setGlobalTime] = useState(session.currentTime);
  const [speed, setSpeed] = useState(preferences?.defaultSpeed ?? 1);
  useEffect(() => {
    if (preferences?.defaultSpeed !== undefined) {
      setSpeed(preferences.defaultSpeed);
    }
  }, [preferences?.defaultSpeed]);
  const [ambient, setAmbient] = useState<AmbientAccent>(() =>
    getFallbackAmbientAccent(session.coverUrl, theme)
  );

  const pendingSeekRef = useRef<number | null>(null);
  const remoteTrackChangeRef = useRef(false);
  const restartingRef = useRef(false);
  const sleepRewoundRef = useRef(false);
  const continuingTrackRef = useRef(false);
  const resumeRequestRef = useRef<AbortController | null>(null);
  const playAfterSeekRef = useRef(false);
  const checkedPositionRef = useRef<{ revision: number; at: number } | null>(null);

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
    setActivePanel(null);
    setBookmarks([]);
    setBookmarkTitle('');
    setBookmarkError(null);
  }, [session.libraryItemId]);

  const bookmarksVisible = isWide ? (expanded && sideTab === 'bookmarks') : showBookmarks;
  useEffect(() => {
    if (!bookmarksVisible) return;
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
  }, [bookmarksVisible, session.libraryItemId]);

  const showShortcutNotice = (message: string) => {
    setShortcutStatus(message);
    if (shortcutStatusTimerRef.current !== null) {
      window.clearTimeout(shortcutStatusTimerRef.current);
    }
    shortcutStatusTimerRef.current = window.setTimeout(() => {
      setShortcutStatus(null);
      shortcutStatusTimerRef.current = null;
    }, 2500);
  };

  useEffect(() => {
    return () => {
      if (shortcutStatusTimerRef.current !== null) {
        window.clearTimeout(shortcutStatusTimerRef.current);
      }
    };
  }, []);

  const createBookmarkAtCurrentTime = async (customTitle?: string) => {
    if (bookmarkSaving) return;
    const time = Math.max(0, globalTime);
    const title = customTitle?.trim() || `Bookmark at ${formatTimestamp(time)}`;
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
      if (customTitle !== undefined) {
        setBookmarkTitle('');
      } else {
        showShortcutNotice(`Bookmark saved at ${formatTimestamp(time)}`);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to create bookmark';
      setBookmarkError(msg);
      if (customTitle === undefined) {
        showShortcutNotice(msg);
      }
    } finally {
      setBookmarkSaving(false);
    }
  };

  const handleCreateBookmark = async (e: React.FormEvent) => {
    e.preventDefault();
    await createBookmarkAtCurrentTime(bookmarkTitle);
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

  const activeTrackIndex = useMemo(() => {
    const idx = session.tracks.findIndex(
      (t) =>
        globalTime >= t.startOffset &&
        globalTime < t.startOffset + t.duration
    );
    return idx >= 0 ? idx : Math.max(0, session.tracks.length - 1);
  }, [globalTime, session.tracks]);

  const activeTrack: AudioTrack | undefined = session.tracks[activeTrackIndex];
  const usingHls = activeTrack?.mimeType === HLS_MIME_TYPE;
  const useHlsJs = useMemo(
    () => usingHls && !document.createElement('audio').canPlayType(HLS_MIME_TYPE),
    [usingHls]
  );
  const hlsSource = usingHls ? activeTrack.streamUrl : undefined;
  // Native HLS supplies no audio samples to Web Audio on WebKit.
  const nativeWebKitHls = usingHls && !useHlsJs && (
    navigator.vendor === 'Apple Computer, Inc.' || /iPhone|iPad|iPod/.test(navigator.userAgent)
  );
  const allowAudioGraph = !nativeWebKitHls;
  useEffect(() => {
    if (audioRef.current && allowAudioGraph) {
      void getPlaybackAudioGraph(audioRef.current).applyAudioProcessing(audioSettings);
    }
  }, [audioSettings, allowAudioGraph]);

  const sourceRef = useRef(activeTrack?.streamUrl);
  sourceRef.current = activeTrack?.streamUrl;
  const hlsStartedRef = useRef(false);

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

  const chaptersPanelVisible = expanded && (isWide ? sideTab === 'chapters' : showChapters);
  useEffect(() => {
    if (!chaptersPanelVisible) {
      hasCenteredChapterRef.current = false;
      return;
    }
    const activeEl = activeChapterRef.current;
    if (!activeEl) return;
    activeEl.scrollIntoView?.({
      block: 'center',
      behavior: hasCenteredChapterRef.current ? 'smooth' : 'auto',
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

  const progress = usePlaybackSessionSync(
    session,
    playing,
    refreshPosition,
    onOfflineProgress,
    (time) => preferences?.autoFinishNearEnd !== false && shouldAutoFinish(session, time),
    onFinished
  );

  const sleep = useSleepTimer({
    audioRef,
    session: requestedSession,
    position: globalTime,
    chapterIndex: activeChapterIndex,
    playing,
    speed,
    bedtime: sleepPreferences.bedtime,
    shakeToReset: sleepPreferences.shakeToReset,
    allowAudioGraph,
    onExpire: pauseForSleep,
  });

  function pauseForSleep() {
    const audio = audioRef.current;
    if (!audio) return;
    const rewind = sleepPreferences.rewindSeconds;
    if (rewind > 0 && activeTrack && pendingSeekRef.current === null) {
      const destination = activeTrack.startOffset + audio.currentTime - rewind;
      sleepRewoundRef.current = true;
      audio.pause();
      seekToGlobal(destination);
    } else {
      audio.pause();
    }
    setPlaying(false);
  }

  function refreshPosition() {
    const audio = audioRef.current;
    if (audio && activeTrack && !fallbackRequestRef.current && pendingSeekRef.current === null && !audio.seeking) {
      progress.recordPosition(activeTrack.startOffset + audio.currentTime, audio.playbackRate);
    }
  }

  function setAudioPosition(targetTime: number) {
    const clamped = Math.max(0, Math.min(session.duration, targetTime));
    const targetIdx = session.tracks.findIndex(
      (t) => clamped >= t.startOffset && clamped < t.startOffset + t.duration
    );
    const track =
      session.tracks[targetIdx >= 0 ? targetIdx : session.tracks.length - 1];
    setGlobalTime(clamped);
    const audio = audioRef.current;
    const trackChanged = Boolean(track && track.ino !== activeTrack?.ino);
    if (audio && track) {
      const localTime = Math.max(0, clamped - track.startOffset);
      if (!trackChanged && audio.readyState >= audio.HAVE_METADATA) {
        pendingSeekRef.current = null;
        audio.currentTime = localTime;
      } else {
        pendingSeekRef.current = localTime;
        if (!trackChanged) audio.currentTime = localTime;
      }
    }
    return { clamped, trackChanged };
  }

  function adoptRemotePosition(remote: PlaybackPosition & { isFinished?: boolean }) {
    const audio = audioRef.current;
    if (!audio?.paused || audio.seeking || fallbackRequestRef.current || progress.isFinished() ||
      !shouldAdoptServerAtCachedStart(progress.getPosition(), remote) ||
      isAtPlaybackEnd(remote.currentTime, session.duration)) return false;

    const { clamped, trackChanged } = setAudioPosition(remote.currentTime);
    if (trackChanged) remoteTrackChangeRef.current = true;
    const position = { currentTime: clamped, lastUpdate: remote.lastUpdate };
    progress.adoptPosition(position);
    onRemotePosition?.(position);
    return trackChanged;
  }

  function seekToGlobal(targetTime: number) {
    playAfterSeekRef.current = false;
    refreshPosition();
    progress.stop();
    const { clamped } = setAudioPosition(targetTime);
    progress.sync(clamped);
  }

  async function playAudio() {
    const audio = audioRef.current;
    const source = sourceRef.current;
    if (!audio || playbackError || fallbackRequestRef.current || (useHlsJs && !hlsStartedRef.current)) return;
    try {
      await audio.play();
      if (audioRef.current === audio && sourceRef.current === source && !fallbackRequestRef.current) setNeedsTapToPlay(false);
    } catch (error) {
      if (audioRef.current !== audio || sourceRef.current !== source || fallbackRequestRef.current) return;
      if (audio.error || (error instanceof DOMException && error.name === 'NotSupportedError')) {
        void handleMediaError(audio.error?.code);
      } else if (!(error instanceof DOMException && error.name === 'AbortError')) {
        setNeedsTapToPlay(true);
      }
    }
  }

  function showPlaybackError() {
    progress.stop();
    if (audioRef.current && !audioRef.current.paused) audioRef.current.pause();
    setPlaying(false);
    setNeedsTapToPlay(false);
    setPlaybackError(true);
  }

  async function handleMediaError(code?: number) {
    if (code === 1 || fallbackRequestRef.current || playbackError) return;
    if (usingHls || session.sessionId.startsWith('offline-') || !navigator.onLine) {
      showPlaybackError();
      return;
    }

    const request = Symbol();
    const position = progress.getPosition();
    fallbackRequestRef.current = request;
    resumeRequestRef.current?.abort();
    resumeRequestRef.current = null;
    progress.stop();
    setPlaying(false);
    setNeedsTapToPlay(false);
    const deadline = window.setTimeout(() => {
      if (fallbackRequestRef.current !== request) return;
      fallbackRequestRef.current = null;
      showPlaybackError();
    }, 25_000);
    try {
      // The upstream closes the old session when a new session starts on this device.
      await progress.close();
      if (fallbackRequestRef.current !== request) return;
      const { session: transcoded } = await api.startPlay(session.libraryItemId, true);
      if (fallbackRequestRef.current !== request || transcoded.tracks[0]?.mimeType !== HLS_MIME_TYPE) {
        void api.closeSession(transcoded.sessionId, { preserveProgress: true }).catch(() => {});
        if (fallbackRequestRef.current === request) showPlaybackError();
        return;
      }
      // Keep a newer upstream resume position if another device updated it meanwhile.
      const needsLocalPosition = (transcoded.positionUpdatedAt ?? 0) < position.lastUpdate;
      setReplacement({
        originalId: requestedSession.sessionId,
        session: needsLocalPosition ? {
          ...transcoded,
          currentTime: Math.min(position.currentTime, transcoded.duration),
          positionUpdatedAt: position.lastUpdate,
        } : transcoded,
      });
    } catch {
      if (fallbackRequestRef.current === request) showPlaybackError();
    } finally {
      window.clearTimeout(deadline);
    }
  }

  async function resumePlayback() {
    if (playbackError || fallbackRequestRef.current) return;
    if (onRestart && (progress.isFinished() || isAtPlaybackEnd(globalTime, session.duration))) {
      if (restartingRef.current) return;
      restartingRef.current = true;
      try {
        await progress.close();
        await onRestart();
      } finally {
        restartingRef.current = false;
      }
      return;
    }

    const audio = audioRef.current;
    if (!audio || !audio.paused || resumeRequestRef.current || playAfterSeekRef.current) return;
    sleep.preparePlayback();
    if (allowAudioGraph) void getPlaybackAudioGraph(audio).applyAudioProcessing(audioSettings);
    const local = progress.getPosition();
    const checked = checkedPositionRef.current;
    if (navigator.onLine && !(checked?.revision === local.revision && Date.now() - checked.at < 5000)) {
      const controller = new AbortController();
      resumeRequestRef.current = controller;
      const deadline = window.setTimeout(() => controller.abort(), 1500);
      let remote: Awaited<ReturnType<typeof api.getItemProgress>>['progress'] = null;
      try {
        ({ progress: remote } = await api.getItemProgress(session.libraryItemId, controller.signal));
      } catch {
        // Resume at the local position when the server is unreachable.
      } finally {
        window.clearTimeout(deadline);
      }
      if (resumeRequestRef.current !== controller || audioRef.current !== audio) return;
      resumeRequestRef.current = null;
      if (remote && progress.getPosition().revision === local.revision && adoptRemotePosition(remote)) {
        playAfterSeekRef.current = true;
      }
      // A second tap after browser autoplay rejection must keep its user gesture.
      checkedPositionRef.current = { revision: progress.getPosition().revision, at: Date.now() };
    }
    if (!playAfterSeekRef.current) await playAudio();
  }

  function togglePlay() {
    const audio = audioRef.current;
    if (!audio) return;
    if (audio.paused) {
      void resumePlayback();
    } else {
      audio.pause();
    }
  }

  // Initialize playback when session changes
  useEffect(() => {
    setGlobalTime(session.currentTime);
    setPlaybackError(false);
    const audio = audioRef.current;
    const initialTrack = session.tracks.find((track) =>
      session.currentTime >= track.startOffset && session.currentTime < track.startOffset + track.duration
    ) ?? session.tracks.at(-1);
    if (!audio || !initialTrack) {
      showPlaybackError();
      return;
    }

    const initialLocal = Math.max(
      0,
      session.currentTime - initialTrack.startOffset
    );
    pendingSeekRef.current = initialLocal;
    continuingTrackRef.current = false;
    audio.playbackRate = speed;

    if (!usingHls) {
      if (autoPlay === false) {
        audio.pause();
        setPlaying(false);
        setNeedsTapToPlay(false);
      } else if (session.sessionId.startsWith('offline-')) {
        void resumePlayback();
      } else {
        void playAudio();
      }
    }

    return () => {
      fallbackRequestRef.current = null;
      resumeRequestRef.current?.abort();
      resumeRequestRef.current = null;
      playAfterSeekRef.current = false;
      checkedPositionRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session.sessionId]);

  const startHlsPlayback = useEffectEvent(() => void playAudio());
  const failHlsPlayback = useEffectEvent(showPlaybackError);
  useEffect(() => {
    const audio = audioRef.current;
    if (!audio || !hlsSource) return;
    let disposed = false;
    let hls: Hls | undefined;
    function fail() {
      if (disposed) return;
      ready();
      hls?.destroy();
      hls = undefined;
      hlsStartedRef.current = false;
      failHlsPlayback();
    }
    const timeout = window.setTimeout(fail, 25_000);
    const ready = () => window.clearTimeout(timeout);
    audio.addEventListener('loadedmetadata', ready, { once: true });
    if (useHlsJs) {
      void import('hls.js/light').then(({ default: Hls }) => {
        if (disposed) return;
        if (!Hls.isSupported()) {
          fail();
          return;
        }
        hls = new Hls({ startPosition: pendingSeekRef.current ?? -1 });
        hls.on(Hls.Events.ERROR, (_, error) => {
          if (error.fatal) fail();
        });
        hls.on(Hls.Events.MEDIA_ATTACHED, () => {
          hlsStartedRef.current = true;
          hls?.loadSource(hlsSource);
          startHlsPlayback();
        });
        hls.attachMedia(audio);
      }).catch(fail);
    } else {
      // Native HLS can start loading at the restored position before metadata arrives.
      audio.currentTime = pendingSeekRef.current ?? 0;
      startHlsPlayback();
    }
    return () => {
      disposed = true;
      hlsStartedRef.current = false;
      ready();
      audio.removeEventListener('loadedmetadata', ready);
      hls?.destroy();
    };
  }, [hlsSource, useHlsJs]);

  useEffect(() => {
    if (!liveUpdate || !audioRef.current?.paused || fallbackRequestRef.current) return;
    refreshPosition();
    if (liveUpdate.type === 'progress') {
      adoptRemotePosition(liveUpdate);
      return;
    }

    const { revision } = progress.getPosition();
    const controller = new AbortController();
    const deadline = window.setTimeout(() => controller.abort(), 1500);
    void api.getItemProgress(session.libraryItemId, controller.signal)
      .then(({ progress: remote }) => {
        if (!remote || controller.signal.aborted) return;
        refreshPosition();
        if (progress.getPosition().revision === revision) adoptRemotePosition(remote);
      })
      .catch(() => {})
      .finally(() => window.clearTimeout(deadline));
    return () => {
      controller.abort();
      window.clearTimeout(deadline);
    };
    // Adoption runs only when a live event arrives.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [liveUpdate, progress, session.libraryItemId]);

  // Apply playback speed & mute state
  useEffect(() => {
    if (audioRef.current) {
      audioRef.current.playbackRate = speed;
    }
  }, [speed]);

  useEffect(() => {
    if (audioRef.current) {
      audioRef.current.muted = muted;
    }
  }, [muted]);

  useEffect(() => {
    onPlaybackStateChange?.({
      playing,
      globalTime,
      duration: session.duration,
    });
  }, [playing, globalTime, session.duration, onPlaybackStateChange]);

  // Lock-screen mediaSession controls
  useEffect(() => {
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
      void resumePlayback();
    });
    safeSetHandler('pause', () => {
      resumeRequestRef.current?.abort();
      resumeRequestRef.current = null;
      playAfterSeekRef.current = false;
      audioRef.current?.pause();
    });
    safeSetHandler('seekbackward', (details) => {
      seekToGlobal(globalTime - (details?.seekOffset ?? skipBackSeconds));
    });
    safeSetHandler('seekforward', (details) => {
      seekToGlobal(globalTime + (details?.seekOffset ?? skipForwardSeconds));
    });
    safeSetHandler('seekto', (details) => {
      if (typeof details?.seekTime === 'number' && Number.isFinite(details.seekTime)) {
        seekToGlobal(details.seekTime);
      }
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

  const handleShortcutKeyDown = useEffectEvent((event: KeyboardEvent) => {
    if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) {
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
      setSpeed((prev) => Math.max(0.5, Math.min(3, Math.round((prev - 0.25) * 100) / 100)));
      return;
    }
    if (event.key === ']') {
      event.preventDefault();
      setSpeed((prev) => Math.max(0.5, Math.min(3, Math.round((prev + 0.25) * 100) / 100)));
      return;
    }
    if (event.key.toLowerCase() === 'b') {
      if (event.repeat) return;
      event.preventDefault();
      void createBookmarkAtCurrentTime();
      return;
    }
    if (event.key.toLowerCase() === 'm') {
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

  const chapterDuration = activeChapter ? Math.max(0, activeChapter.end - activeChapter.start) : 0;
  const chapterElapsed = activeChapter
    ? Math.max(0, Math.min(chapterDuration, globalTime - activeChapter.start))
    : 0;

  const sleepLabel = sleep.timer?.mode === 'chapters'
    ? sleep.timer.count === 1 ? 'Ch. End' : `${sleep.timer.count} Ch.`
    : sleep.timer
      ? `${Math.max(1, Math.ceil(sleep.remainingMs / 60_000))}m`
      : 'Sleep';

  const sleepRemainingSeconds = sleep.chapterEnd !== null
    ? Math.max(0, (sleep.chapterEnd - globalTime) / speed)
    : sleep.remainingMs / 1000;
  const sleepTotalSeconds = sleep.timer?.mode === 'chapters'
    ? ((sleep.chapterEnd ?? 0) - sleep.timer.start) / speed
    : (sleep.timer?.duration ?? 0) / 1000;

  const progressPct =
    session.duration > 0
      ? Math.min(100, (globalTime / session.duration) * 100)
      : 0;

  const toggleMobilePanel = (panel: PlayerPanel) => {
    setActivePanel((current) => (current === panel ? null : panel));
  };

  const renderPanelContent = (panel: PlayerPanel) => {
    if (panel === 'queue') {
      return (
        <>
          <div className="flex items-center justify-between">
            <h3 className="text-sm font-semibold text-[var(--text-secondary)]">
              Up Next ({queue.length})
            </h3>
            {queue.length > 0 && (
              <button
                type="button"
                onClick={() => onClearQueue?.()}
                aria-label="Clear queue"
                className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 text-xs font-semibold text-[var(--text-secondary)] hover:text-red-400 cursor-pointer"
              >
                Clear
              </button>
            )}
          </div>

          {onAddToQueue && (
            <div className="space-y-2">
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  const trimmed = queueSearchQuery.trim();
                  if (!trimmed) {
                    setQueueSearchResults(null);
                    return;
                  }
                  setQueueSearching(true);
                  void api
                    .search(trimmed)
                    .then((res) => setQueueSearchResults(res.items))
                    .catch(() => setQueueSearchResults([]))
                    .finally(() => setQueueSearching(false));
                }}
                className="flex gap-2"
              >
                <input
                  type="search"
                  value={queueSearchQuery}
                  onChange={(e) => {
                    setQueueSearchQuery(e.target.value);
                    if (!e.target.value.trim()) {
                      setQueueSearchResults(null);
                    }
                  }}
                  placeholder="Search catalog to add..."
                  aria-label="Search catalog to add to queue"
                  className="flex-1 rounded-xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] px-3.5 py-2 text-sm text-[var(--text-primary)] placeholder:text-[var(--text-secondary)] focus:outline-none"
                />
                <button
                  type="submit"
                  disabled={queueSearching}
                  style={{
                    backgroundColor: ambient.primary,
                    color: 'var(--accent-contrast)',
                  }}
                  className="rounded-xl px-3.5 py-2 text-xs font-semibold shrink-0 disabled:opacity-50 cursor-pointer"
                >
                  {queueSearching ? 'Searching...' : 'Search'}
                </button>
              </form>

              {queueSearchResults && (
                <div className="space-y-1.5 rounded-xl bg-[var(--bg-surface)]/50 border border-[var(--border-subtle)] p-2">
                  {queueSearchResults.length === 0 ? (
                    <p className="text-xs text-[var(--text-secondary)] py-2 text-center">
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
            <p className="text-xs text-[var(--text-secondary)] py-8 text-center">
              Play queue is empty. Add books with + Queue or start a series.
            </p>
          ) : (
            <PlayQueueList
              queue={queue}
              onPlayQueueItem={(item) => {
                onPlayQueueItem?.(item);
                if (!isWide) setActivePanel(null);
              }}
              onReorderQueue={onReorderQueue}
              onRemoveFromQueue={onRemoveFromQueue}
            />
          )}
        </>
      );
    }

    if (panel === 'bookmarks') {
      return (
        <>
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
              className="flex-1 rounded-xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] px-3.5 py-2.5 text-sm text-[var(--text-primary)] placeholder:text-[var(--text-secondary)] focus:outline-none"
            />
            <button
              type="submit"
              disabled={bookmarkSaving}
              aria-label="Add bookmark"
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
            <p className="text-xs text-[var(--text-secondary)] py-4 text-center">
              Loading bookmarks...
            </p>
          ) : bookmarks.length === 0 ? (
            <p className="text-xs text-[var(--text-secondary)] py-4 text-center">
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
                    onClick={() => {
                      seekToGlobal(bm.time);
                      if (!isWide) setActivePanel(null);
                    }}
                    className="flex-1 text-left px-4 py-3 flex items-center justify-between gap-3 cursor-pointer min-w-0"
                  >
                    <span className="text-sm font-medium truncate text-[var(--text-primary)]">
                      {bm.title}
                    </span>
                    <span
                      className="text-xs font-medium shrink-0"
                      style={{ color: ambient.primary }}
                    >
                      {formatTimestamp(bm.time)}
                    </span>
                  </button>
                  <button
                    type="button"
                    onClick={() => handleDeleteBookmark(bm.time)}
                    aria-label={`Delete bookmark ${bm.title}`}
                    className="p-2 text-[var(--text-secondary)] hover:text-red-400 cursor-pointer shrink-0"
                  >
                    <Trash2 className="w-4 h-4" />
                  </button>
                </div>
              ))}
            </div>
          )}
        </>
      );
    }

    return (
      <div className="space-y-1.5">
        <h3 className="text-sm font-semibold text-[var(--text-secondary)] mb-3">
          Chapters ({session.chapters.length})
        </h3>
        {session.chapters.map((ch) => {
          const isCurrent = activeChapter?.id === ch.id;
          return (
            <button
              key={ch.id}
              ref={isCurrent ? activeChapterRef : undefined}
              aria-current={isCurrent ? 'true' : undefined}
              onClick={() => {
                seekToGlobal(ch.start);
                if (!isWide) setActivePanel(null);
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
              <span className="text-sm font-medium truncate">
                {ch.title}
              </span>
              <span className="text-xs text-[var(--text-secondary)] shrink-0">
                {formatTimestamp(ch.start)}
              </span>
            </button>
          );
        })}
      </div>
    );
  };

  return (
    <>
      <audio
        key={nativeWebKitHls ? 'native-hls' : 'audio'}
        ref={audioRef}
        src={useHlsJs ? undefined : activeTrack?.streamUrl}
        muted={muted}
        preload="metadata"
        onError={({ currentTarget: audio }) => {
          if (audio.error) void handleMediaError(audio.error.code);
        }}
        onLoadedMetadata={() => {
          remoteTrackChangeRef.current = false;
          if (pendingSeekRef.current !== null && audioRef.current) {
            audioRef.current.currentTime = pendingSeekRef.current;
            pendingSeekRef.current = null;
          }
          if (audioRef.current) {
            audioRef.current.playbackRate = speed;
          }
          if (playAfterSeekRef.current) {
            playAfterSeekRef.current = false;
            void playAudio();
          }
        }}
        onTimeUpdate={() => {
          const audio = audioRef.current;
          if (!audio || !activeTrack || fallbackRequestRef.current || remoteTrackChangeRef.current) return;
          if (sleepRewoundRef.current && pendingSeekRef.current !== null) return;
          refreshPosition();
          const nextGlobal = activeTrack.startOffset + audio.currentTime;
          setGlobalTime(nextGlobal);
          if (pendingSeekRef.current === null && !audio.seeking && sleep.checkChapter(nextGlobal)) return;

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
          if (fallbackRequestRef.current) return;
          sleepRewoundRef.current = false;
          if (!continuingTrackRef.current) sleep.beginPlayback();
          continuingTrackRef.current = false;
          checkedPositionRef.current = null;
          setPlaying(true);
          setNeedsTapToPlay(false);
        }}
        onPlaying={({ currentTarget: audio }) => {
          if (activeTrack && pendingSeekRef.current === null) {
            progress.start(activeTrack.startOffset + audio.currentTime, audio.playbackRate);
          }
        }}
        onWaiting={() => {
          refreshPosition();
          progress.stop();
        }}
        onSeeking={() => progress.stop()}
        onSeeked={({ currentTarget: audio }) => {
          if (activeTrack && !audio.paused && audio.readyState >= audio.HAVE_FUTURE_DATA) {
            progress.start(activeTrack.startOffset + audio.currentTime, audio.playbackRate);
          }
        }}
        onRateChange={refreshPosition}
        onPause={({ currentTarget: audio }) => {
          refreshPosition();
          progress.stop();
          setPlaying(false);
          if (!audio.ended && !sleepRewoundRef.current) void progress.pause();
        }}
        onEnded={() => {
          if (fallbackRequestRef.current) return;
          refreshPosition();
          progress.stop();
          const next = session.tracks[activeTrackIndex + 1];
          if (activeTrack && sleep.checkChapter(activeTrack.startOffset + activeTrack.duration)) {
            if (!sleepRewoundRef.current) {
              if (next) seekToGlobal(next.startOffset);
              else void progress.finish();
            }
          } else if (next) {
            pendingSeekRef.current = 0;
            continuingTrackRef.current = true;
            setGlobalTime(next.startOffset);
            setTimeout(() => {
              void audioRef.current?.play().catch(() => {
                continuingTrackRef.current = false;
                setNeedsTapToPlay(true);
              });
            }, 50);
          } else {
            setPlaying(false);
            void progress.finish();
            onBookEnded?.();
          }
        }}
      />

      {playbackError && (
        <div
          role="alert"
          className="fixed inset-x-4 bottom-24 z-[55] mx-auto max-w-md rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface-elevated)] px-4 py-3 text-sm text-[var(--text-primary)] shadow-lg"
        >
          {PLAYBACK_UNAVAILABLE}
        </div>
      )}

      {/* Full Screen Player */}
      {expanded && (
        <div
          ref={nowPlayingDialogRef}
          role="dialog"
          aria-label="Now Playing"
          className="fixed inset-0 z-50 bg-[var(--bg-app)] text-[var(--text-primary)] flex flex-col pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)] overflow-hidden"
        >
          <div
            data-testid="now-playing-backdrop"
            aria-hidden="true"
            className="pointer-events-none absolute inset-0"
            style={{
              background: `radial-gradient(circle at 50% 18%, ${ambient.glow}, ${ambient.soft} 38%, transparent 72%)`,
            }}
          />

          <div className="relative z-10 flex items-center justify-between px-5 py-4">
            <button
              onClick={() => setExpanded(false)}
              className="p-2 -ml-2 text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer"
              aria-label="Minimize"
            >
              <ChevronDown className="w-6 h-6" />
            </button>
            <span className="text-xs font-medium uppercase tracking-widest text-[var(--text-secondary)]">
              Now Playing
            </span>
            <div className="flex items-center gap-1 -mr-2">
              {onDownload && (
                <button
                  type="button"
                  onClick={() => {
                    if (downloading) {
                      onCancelDownload?.();
                    } else {
                      onDownload(session.libraryItemId);
                    }
                  }}
                  disabled={downloading ? !onCancelDownload : isDownloaded}
                  className="p-2 cursor-pointer disabled:opacity-75"
                  style={{
                    color: isDownloaded ? '#10b981' : 'var(--text-secondary)',
                  }}
                  aria-label={
                    downloading
                      ? onCancelDownload
                        ? `Cancel offline download (${downloadProgress}%)`
                        : `Downloading ${downloadProgress}%`
                      : isDownloaded
                        ? 'Downloaded'
                        : 'Download for offline'
                  }
                >
                  {downloading && onCancelDownload ? (
                    <span className="flex items-center gap-1 text-xs">
                      {downloadProgress}%
                      <X className="w-4 h-4" />
                    </span>
                  ) : downloading ? (
                    <Loader2 className="w-5 h-5 animate-spin" />
                  ) : isDownloaded ? (
                    <CheckCircle2 className="w-5 h-5" />
                  ) : (
                    <Download className="w-5 h-5" />
                  )}
                </button>
              )}
              {!isWide && (
                <>
                  <button
                    onClick={() => toggleMobilePanel('queue')}
                    className="relative p-2 cursor-pointer"
                    style={{
                      color: showQueue ? ambient.primary : 'var(--text-secondary)',
                    }}
                    aria-label={queue.length > 0 ? `Queue (${queue.length})` : 'Queue'}
                  >
                    <ListOrdered className="w-5 h-5" />
                    {queue.length > 0 && (
                      <span
                        aria-hidden="true"
                        className="absolute -top-0.5 -right-0.5 min-w-[16px] h-4 px-1 rounded-full text-[10px] font-bold flex items-center justify-center"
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
                    onClick={() => toggleMobilePanel('bookmarks')}
                    className="p-2 cursor-pointer"
                    style={{
                      color: showBookmarks ? ambient.primary : 'var(--text-secondary)',
                    }}
                    aria-label="Bookmarks"
                  >
                    <Bookmark className="w-5 h-5" />
                  </button>
                  <button
                    onClick={() => toggleMobilePanel('chapters')}
                    className="p-2 cursor-pointer"
                    style={{
                      color: showChapters ? ambient.primary : 'var(--text-secondary)',
                    }}
                    aria-label="Chapters"
                  >
                    <ListMusic className="w-5 h-5" />
                  </button>
                </>
              )}
              <button
                type="button"
                onClick={() => {
                  refreshPosition();
                  progress.close();
                  onClose();
                }}
                className="p-2 text-[var(--text-secondary)] cursor-pointer"
                aria-label="Close player"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
          </div>

          {(() => {
            const playerColumn = (
              <>
                <div className="flex-1 flex items-center justify-center py-3">
                  <img
                    src={session.coverUrl}
                    alt={session.title}
                    className="w-60 h-60 sm:w-72 sm:h-72 rounded-3xl object-cover border border-[var(--border-subtle)] bg-[var(--bg-surface)]"
                    style={{
                      boxShadow: `0 24px 60px -12px ${ambient.glow}`,
                    }}
                  />
                </div>

              <div>
                <div className="text-center mb-5">
                  <h2 className="text-xl font-bold text-[var(--text-primary)] line-clamp-2">
                    {session.title}
                  </h2>
                  <div className="flex flex-wrap items-center justify-center gap-x-2 gap-y-0.5 mt-1">
                    {sessionAuthors.length > 0 ? (
                      sessionAuthors.map((author) =>
                        onSelectAuthor ? (
                          <button
                            key={author}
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
                    <p
                      className="text-xs font-medium mt-1 truncate"
                      style={{ color: ambient.primary }}
                    >
                      {activeChapter.title}
                    </p>
                  )}
                </div>

                {/* Chapter & Total Book Scrubbers */}
                <div className="space-y-3 mb-5">
                  {activeChapter && (
                    <div>
                      <div className="flex justify-between text-[11px] text-[var(--text-secondary)] mb-1">
                        <span className="truncate pr-2">Chapter</span>
                        <span className="font-mono shrink-0">
                          {formatTimestamp(chapterElapsed)} / -
                          {formatTimestamp(
                            Math.max(0, chapterDuration - chapterElapsed)
                          )}
                        </span>
                      </div>
                      <input
                        type="range"
                        aria-label="Chapter progress"
                        step="any"
                        min={0}
                        max={chapterDuration}
                        value={chapterElapsed}
                        onChange={(e) =>
                          seekToGlobal(
                            activeChapter.start + Number(e.target.value)
                          )
                        }
                        style={{ accentColor: ambient.primary }}
                        className="w-full cursor-pointer"
                      />
                    </div>
                  )}

                  <div>
                    <input
                      type="range"
                      aria-label="Book progress"
                      step="any"
                      min={0}
                      max={session.duration}
                      value={globalTime}
                      onChange={(e) => seekToGlobal(Number(e.target.value))}
                      style={{ accentColor: ambient.primary }}
                      className="w-full cursor-pointer"
                    />
                    <div className="flex justify-between text-xs text-[var(--text-secondary)] mt-1 font-mono">
                      <span>{formatTimestamp(globalTime)}</span>
                      <span>
                        -{formatTimestamp(Math.max(0, session.duration - globalTime))}
                      </span>
                    </div>
                  </div>
                </div>

                {/* Transport */}
                <div className="flex items-center justify-center gap-4 mb-6">
                  <button
                    type="button"
                    onClick={handlePreviousChapter}
                    disabled={session.chapters.length === 0}
                    className="p-2.5 text-[var(--text-secondary)] hover:text-[var(--text-primary)] disabled:opacity-40 cursor-pointer"
                    aria-label="Previous chapter"
                  >
                    <SkipBack className="w-5 h-5" />
                  </button>

                  <button
                    type="button"
                    onClick={() => seekToGlobal(globalTime - skipBackSeconds)}
                    className="p-2.5 text-[var(--text-primary)] cursor-pointer flex flex-col items-center"
                    aria-label={`Back ${skipBackSeconds} seconds`}
                  >
                    <RotateCcw className="w-7 h-7" />
                    <span className="text-[10px] font-semibold mt-0.5">
                      {skipBackSeconds}s
                    </span>
                  </button>

                  <button
                    type="button"
                    onClick={() => void togglePlay()}
                    style={{
                      backgroundColor: ambient.primary,
                      color: 'var(--accent-contrast)',
                    }}
                    className="w-16 h-16 rounded-full flex items-center justify-center shadow-xl cursor-pointer"
                    aria-label={playing ? 'Pause' : 'Play'}
                  >
                    {playing ? (
                      <Pause className="w-7 h-7 fill-current" />
                    ) : (
                      <Play className="w-7 h-7 fill-current ml-0.5" />
                    )}
                  </button>

                  <button
                    type="button"
                    onClick={() => seekToGlobal(globalTime + skipForwardSeconds)}
                    className="p-2.5 text-[var(--text-primary)] cursor-pointer flex flex-col items-center"
                    aria-label={`Forward ${skipForwardSeconds} seconds`}
                  >
                    <RotateCw className="w-7 h-7" />
                    <span className="text-[10px] font-semibold mt-0.5">
                      {skipForwardSeconds}s
                    </span>
                  </button>

                  <button
                    type="button"
                    onClick={handleNextChapter}
                    disabled={
                      activeChapterIndex < 0 ||
                      activeChapterIndex >= session.chapters.length - 1
                    }
                    className="p-2.5 text-[var(--text-secondary)] hover:text-[var(--text-primary)] disabled:opacity-40 cursor-pointer"
                    aria-label="Next chapter"
                  >
                    <SkipForward className="w-5 h-5" />
                  </button>
                </div>

                {/* Speed & Sleep Pickers */}
                {showSpeedPicker && (
                  <div
                    role="region"
                    aria-label="Playback speed"
                    className="mb-3 rounded-2xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] p-3 space-y-2.5"
                  >
                    <div className="flex flex-wrap gap-1.5 justify-center">
                      {SPEEDS.map((s) => {
                        const active = Math.abs(speed - s) < 0.01;
                        return (
                          <button
                            key={s}
                            type="button"
                            onClick={() => {
                              setSpeed(s);
                              setShowSpeedPicker(false);
                            }}
                            style={
                              active
                                ? {
                                    backgroundColor: ambient.soft,
                                    borderColor: ambient.primary,
                                    color: ambient.primary,
                                  }
                                : undefined
                            }
                            className={`rounded-lg px-2.5 py-1.5 text-xs font-semibold border cursor-pointer ${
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
                    <input
                      type="range"
                      aria-label="Fine playback speed"
                      min={0.5}
                      max={3}
                      step={0.05}
                      value={speed}
                      onChange={(e) => setSpeed(Number(e.target.value))}
                      style={{ accentColor: ambient.primary }}
                      className="w-full cursor-pointer"
                    />
                  </div>
                )}

                {showSleepPicker && (
                  <div
                    role="region"
                    aria-label="Sleep timer"
                    className="mb-3 rounded-2xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] p-3 flex flex-wrap gap-1.5 justify-center"
                  >
                    {sleepPreferences.presetsMinutes.map((mins) => (
                      <button
                        key={mins}
                        type="button"
                        onClick={() => {
                          sleep.armMinutes(mins);
                          setShowSleepPicker(false);
                        }}
                        className="rounded-lg px-3 py-1.5 text-xs font-semibold border bg-[var(--bg-surface-elevated)] border-[var(--border-subtle)] text-[var(--text-primary)] cursor-pointer"
                      >
                        {mins}m
                      </button>
                    ))}
                    {activeChapter && [1, 2, 3].map((count) => (
                      <button
                        key={count}
                        type="button"
                        onClick={() => {
                          sleep.armChapters(count);
                          setShowSleepPicker(false);
                        }}
                        className="rounded-lg px-3 py-1.5 text-xs font-semibold border bg-[var(--bg-surface-elevated)] border-[var(--border-subtle)] text-[var(--text-primary)] cursor-pointer"
                      >
                        {count === 1 ? 'End of Chapter' : `${count} chapters`}
                      </button>
                    ))}
                    {sleep.timer && (
                      <>
                        {[5, 15].map((minutes) => (
                          <button
                            key={minutes}
                            type="button"
                            onClick={() => sleep.extend(minutes)}
                            className="rounded-lg px-3 py-1.5 text-xs font-semibold border border-[var(--border-subtle)] text-[var(--text-primary)] cursor-pointer"
                          >
                            +{minutes}m
                          </button>
                        ))}
                        <button
                          type="button"
                          onClick={() => {
                            sleep.cancel();
                            setShowSleepPicker(false);
                          }}
                          className="rounded-lg px-3 py-1.5 text-xs font-semibold border border-red-500/40 text-red-400 cursor-pointer"
                        >
                          Off
                        </button>
                      </>
                    )}
                  </div>
                )}

                {sleep.timer && (
                  <div className="mb-2 flex items-center gap-3 px-4 text-xs text-[var(--text-secondary)]">
                    <progress
                      aria-label="Sleep timer time remaining"
                      className="h-1 min-w-0 flex-1"
                      style={{ accentColor: ambient.primary }}
                      value={Math.min(sleepRemainingSeconds, Math.max(1, sleepTotalSeconds))}
                      max={Math.max(1, sleepTotalSeconds)}
                    />
                    <span className="tabular-nums">{formatTimestamp(Math.ceil(sleepRemainingSeconds))} remaining</span>
                  </div>
                )}

                {showAudioSettings && (nativeWebKitHls ? (
                  <p role="status" className="px-4 pb-3 text-sm text-[var(--text-secondary)]">
                    Audio effects are unavailable for this stream in Safari.
                  </p>
                ) : (
                  <AudioProcessingSettingsPanel
                    key={session.libraryItemId}
                    preferences={audioPreferences}
                    libraryItemId={session.libraryItemId}
                    onApply={applyAudioSettings}
                  />
                ))}

                {shortcutStatus && (
                  <p role="status" className="px-4 pb-2 text-center text-xs text-[var(--text-secondary)]">
                    {shortcutStatus}
                  </p>
                )}

                <div className="flex flex-wrap items-center justify-between gap-2 px-4">
                  <button
                    type="button"
                    onClick={() => {
                      setShowAudioSettings(false);
                      setShowSleepPicker(false);
                      setShowSpeedPicker((v) => !v);
                    }}
                    className="rounded-xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] px-4 py-2 text-xs font-semibold text-[var(--text-primary)] cursor-pointer"
                  >
                    {speed}x Speed
                  </button>

                  <button
                    type="button"
                    aria-label={muted ? 'Unmute' : 'Mute'}
                    aria-pressed={muted}
                    title={muted ? 'Unmute (M)' : 'Mute (M)'}
                    onClick={() => setMuted((prev) => !prev)}
                    style={
                      muted
                        ? {
                            backgroundColor: ambient.soft,
                            borderColor: ambient.primary,
                            color: ambient.primary,
                          }
                        : undefined
                    }
                    className={`rounded-xl border px-3 py-2 text-xs font-semibold flex items-center gap-1.5 cursor-pointer ${
                      muted
                        ? ''
                        : 'bg-[var(--bg-surface)] border-[var(--border-subtle)] text-[var(--text-primary)]'
                    }`}
                  >
                    {muted ? (
                      <VolumeX aria-hidden="true" className="w-3.5 h-3.5" />
                    ) : (
                      <Volume2 aria-hidden="true" className="w-3.5 h-3.5" />
                    )}
                  </button>

                  {onUpdatePreferences && (
                    <button
                      type="button"
                      aria-label="Audio settings"
                      aria-expanded={showAudioSettings}
                      onClick={() => {
                        setShowSpeedPicker(false);
                        setShowSleepPicker(false);
                        setShowAudioSettings((visible) => !visible);
                      }}
                      className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 text-xs font-semibold flex items-center gap-1.5 cursor-pointer"
                    >
                      <SlidersHorizontal aria-hidden="true" className="w-3.5 h-3.5" />
                      Audio
                    </button>
                  )}

                  <button
                    type="button"
                    onClick={() => {
                      setShowAudioSettings(false);
                      setShowSpeedPicker(false);
                      setShowSleepPicker((v) => !v);
                    }}
                    style={
                      sleep.timer
                        ? {
                            backgroundColor: ambient.soft,
                            borderColor: ambient.primary,
                            color: ambient.primary,
                          }
                        : undefined
                    }
                    className={`rounded-xl border px-4 py-2 text-xs font-semibold flex items-center gap-1.5 cursor-pointer ${
                      sleep.timer
                        ? ''
                        : 'bg-[var(--bg-surface)] border-[var(--border-subtle)] text-[var(--text-primary)]'
                    }`}
                  >
                    <Moon className="w-3.5 h-3.5" />
                    {sleepLabel}
                  </button>
                </div>
              </div>
              </>
            );

            if (isWide) {
              return (
                <div
                  data-testid="now-playing-split"
                  className="relative z-10 flex-1 min-h-0 w-full max-w-5xl mx-auto px-6 pb-6 grid grid-cols-1 md:grid-cols-2 gap-6 lg:gap-10 items-stretch"
                >
                  <div className="flex min-h-0 flex-col justify-between overflow-y-auto max-w-md w-full mx-auto">
                    {playerColumn}
                  </div>
                  <aside
                    aria-label="Playback panels"
                    className="flex flex-col min-h-0 overflow-hidden rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]/50 backdrop-blur-sm p-4"
                  >
                    <div
                      role="tablist"
                      aria-label="Now Playing sections"
                      className="flex items-center gap-1.5 border-b border-[var(--border-subtle)] pb-3 shrink-0"
                    >
                      {(
                        [
                          { id: 'chapters', label: `Chapters (${session.chapters.length})` },
                          { id: 'queue', label: queue.length > 0 ? `Queue (${queue.length})` : 'Queue' },
                          { id: 'bookmarks', label: 'Bookmarks' },
                        ] as const
                      ).map((tab) => {
                        const selected = sideTab === tab.id;
                        return (
                          <button
                            key={tab.id}
                            type="button"
                            role="tab"
                            aria-selected={selected}
                            onClick={() => setActivePanel(tab.id)}
                            style={
                              selected
                                ? {
                                    backgroundColor: ambient.soft,
                                    borderColor: ambient.primary,
                                    color: ambient.primary,
                                  }
                                : undefined
                            }
                            className={`rounded-xl border px-3 py-1.5 text-xs font-semibold cursor-pointer ${
                              selected
                                ? ''
                                : 'bg-[var(--bg-surface)] border-[var(--border-subtle)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                            }`}
                          >
                            {tab.label}
                          </button>
                        );
                      })}
                    </div>
                    <div role="tabpanel" className="flex-1 min-h-0 overflow-y-auto pt-3 space-y-2">
                      {renderPanelContent(sideTab)}
                    </div>
                  </aside>
                </div>
              );
            }

            if (activePanel) {
              return (
                <div className="relative z-10 flex-1 overflow-y-auto px-5 pb-6 space-y-3">
                  {renderPanelContent(activePanel)}
                </div>
              );
            }

            return (
              <div className="relative z-10 flex min-h-0 flex-1 flex-col justify-between overflow-y-auto px-6 pb-8 max-w-md w-full mx-auto">
                {playerColumn}
              </div>
            );
          })()}
        </div>
      )}
    </>
  );
}
