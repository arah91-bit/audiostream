import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ChevronDown,
  ListMusic,
  Moon,
  Pause,
  Play,
  RotateCcw,
  RotateCw,
  X,
} from 'lucide-react';
import type {
  AudioTrack,
  PlaybackSession,
  UserPreferences,
} from '@audiostream/shared';
import { api, formatTimestamp } from '../api';
import type { ActivePlaybackState } from './BottomNav';

interface Props {
  session: PlaybackSession;
  onClose: () => void;
  preferences?: UserPreferences;
  expanded?: boolean;
  onExpandedChange?: (expanded: boolean) => void;
  hideMiniPlayer?: boolean;
  onPlaybackStateChange?: (state: ActivePlaybackState) => void;
}

const SPEEDS = [0.75, 1, 1.25, 1.5, 1.75, 2, 2.5];

export function AudioPlayer({
  session,
  onClose,
  preferences,
  expanded: controlledExpanded,
  onExpandedChange,
  hideMiniPlayer = false,
  onPlaybackStateChange,
}: Props) {
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const [internalExpanded, setInternalExpanded] = useState(false);
  const expanded = controlledExpanded ?? internalExpanded;
  const setExpanded = (next: boolean) => {
    setInternalExpanded(next);
    onExpandedChange?.(next);
  };

  const skipBackSeconds = preferences?.skipBackSeconds ?? 15;
  const skipForwardSeconds = preferences?.skipForwardSeconds ?? 30;

  const [showChapters, setShowChapters] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [needsTapToPlay, setNeedsTapToPlay] = useState(false);
  const [globalTime, setGlobalTime] = useState(session.currentTime);
  const [speed, setSpeed] = useState(preferences?.defaultSpeed ?? 1);
  const [sleepUntilMs, setSleepUntilMs] = useState<number | null>(null);
  const [sleepEndOfChapter, setSleepEndOfChapter] = useState(false);

  const lastSyncTimeRef = useRef(Date.now());
  const pendingSeekRef = useRef<number | null>(null);

  const activeTrackIndex = useMemo(() => {
    const idx = session.tracks.findIndex(
      (t) =>
        globalTime >= t.startOffset &&
        globalTime < t.startOffset + t.duration
    );
    return idx >= 0 ? idx : Math.max(0, session.tracks.length - 1);
  }, [globalTime, session.tracks]);

  const activeTrack: AudioTrack | undefined = session.tracks[activeTrackIndex];

  const activeChapter = useMemo(() => {
    return (
      session.chapters.find(
        (c) => globalTime >= c.start && globalTime < c.end
      ) ?? null
    );
  }, [globalTime, session.chapters]);

  function syncProgress(time: number) {
    const now = Date.now();
    const listened = Math.max(0, (now - lastSyncTimeRef.current) / 1000);
    lastSyncTimeRef.current = now;
    void api
      .syncSession(session.sessionId, time, listened, session.duration)
      .catch(() => {});
  }

  function seekToGlobal(targetTime: number) {
    const clamped = Math.max(0, Math.min(session.duration, targetTime));
    const targetIdx = session.tracks.findIndex(
      (t) => clamped >= t.startOffset && clamped < t.startOffset + t.duration
    );
    const track =
      session.tracks[targetIdx >= 0 ? targetIdx : session.tracks.length - 1];
    setGlobalTime(clamped);
    if (audioRef.current && track) {
      const localTime = Math.max(0, clamped - track.startOffset);
      if (track.ino === activeTrack?.ino) {
        audioRef.current.currentTime = localTime;
      } else {
        pendingSeekRef.current = localTime;
      }
    }
    syncProgress(clamped);
  }

  async function togglePlay() {
    const audio = audioRef.current;
    if (!audio) return;
    if (audio.paused) {
      try {
        await audio.play();
        setNeedsTapToPlay(false);
      } catch {
        setNeedsTapToPlay(true);
      }
    } else {
      audio.pause();
      syncProgress(globalTime);
    }
  }

  // Initialize playback when session changes
  useEffect(() => {
    setGlobalTime(session.currentTime);
    lastSyncTimeRef.current = Date.now();
    const audio = audioRef.current;
    if (!audio || !activeTrack) return;

    const initialLocal = Math.max(
      0,
      session.currentTime - activeTrack.startOffset
    );
    pendingSeekRef.current = initialLocal;
    audio.playbackRate = speed;

    audio
      .play()
      .then(() => setNeedsTapToPlay(false))
      .catch(() => setNeedsTapToPlay(true));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session.sessionId]);

  // Apply playback speed
  useEffect(() => {
    if (audioRef.current) {
      audioRef.current.playbackRate = speed;
    }
  }, [speed]);

  useEffect(() => {
    onPlaybackStateChange?.({
      playing,
      globalTime,
      duration: session.duration,
    });
  }, [playing, globalTime, session.duration, onPlaybackStateChange]);

  // Periodic sync every 15s while playing
  useEffect(() => {
    if (!playing) return;
    const id = setInterval(() => {
      syncProgress(globalTime);
    }, 15000);
    return () => clearInterval(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [playing, globalTime]);

  // Sleep timer check
  useEffect(() => {
    if (!sleepUntilMs || !playing) return;
    const id = setInterval(() => {
      if (Date.now() >= sleepUntilMs) {
        audioRef.current?.pause();
        setSleepUntilMs(null);
      }
    }, 1000);
    return () => clearInterval(id);
  }, [sleepUntilMs, playing]);

  // Lock-screen mediaSession controls
  useEffect(() => {
    if (!('mediaSession' in navigator)) return;
    navigator.mediaSession.metadata = new MediaMetadata({
      title: session.title,
      artist: session.authorName,
      album: activeChapter?.title ?? session.narratorName ?? 'AudioStream',
      artwork: [{ src: session.coverUrl, sizes: '512x512', type: 'image/jpeg' }],
    });
    navigator.mediaSession.setActionHandler('play', () => void togglePlay());
    navigator.mediaSession.setActionHandler('pause', () => {
      audioRef.current?.pause();
      syncProgress(globalTime);
    });
    navigator.mediaSession.setActionHandler('seekbackward', () =>
      seekToGlobal(globalTime - skipBackSeconds)
    );
    navigator.mediaSession.setActionHandler('seekforward', () =>
      seekToGlobal(globalTime + skipForwardSeconds)
    );
  });

  function cycleSleepTimer() {
    if (!sleepUntilMs && !sleepEndOfChapter) {
      setSleepUntilMs(Date.now() + 15 * 60 * 1000);
    } else if (sleepUntilMs && sleepUntilMs - Date.now() <= 16 * 60 * 1000) {
      setSleepUntilMs(Date.now() + 30 * 60 * 1000);
    } else if (sleepUntilMs) {
      setSleepUntilMs(null);
      setSleepEndOfChapter(true);
    } else {
      setSleepEndOfChapter(false);
    }
  }

  const sleepLabel = sleepEndOfChapter
    ? 'Ch. End'
    : sleepUntilMs
      ? `${Math.max(1, Math.ceil((sleepUntilMs - Date.now()) / 60000))}m`
      : 'Sleep';

  const progressPct =
    session.duration > 0
      ? Math.min(100, (globalTime / session.duration) * 100)
      : 0;

  return (
    <>
      <audio
        ref={audioRef}
        src={activeTrack?.streamUrl}
        preload="metadata"
        onLoadedMetadata={() => {
          if (pendingSeekRef.current !== null && audioRef.current) {
            audioRef.current.currentTime = pendingSeekRef.current;
            pendingSeekRef.current = null;
          }
          if (audioRef.current) {
            audioRef.current.playbackRate = speed;
          }
        }}
        onTimeUpdate={() => {
          if (!audioRef.current || !activeTrack) return;
          const nextGlobal =
            activeTrack.startOffset + audioRef.current.currentTime;
          if (
            sleepEndOfChapter &&
            activeChapter &&
            nextGlobal >= activeChapter.end - 0.5
          ) {
            audioRef.current.pause();
            setSleepEndOfChapter(false);
          }
          setGlobalTime(nextGlobal);
        }}
        onPlay={() => {
          setPlaying(true);
          setNeedsTapToPlay(false);
          lastSyncTimeRef.current = Date.now();
        }}
        onPause={() => {
          setPlaying(false);
        }}
        onEnded={() => {
          const next = session.tracks[activeTrackIndex + 1];
          if (next) {
            pendingSeekRef.current = 0;
            setGlobalTime(next.startOffset);
            setTimeout(() => void audioRef.current?.play(), 50);
          } else {
            setPlaying(false);
            syncProgress(session.duration);
          }
        }}
      />

      {/* Persistent Mini-Player (hidden when bottom-bar Now Playing launcher is active) */}
      {!expanded && !hideMiniPlayer && (
        <div className="fixed bottom-0 inset-x-0 z-30 pb-[env(safe-area-inset-bottom)] bg-[#121724]/95 backdrop-blur-lg border-t border-white/10">
          <div className="h-0.5 w-full bg-zinc-800">
            <div
              className="h-full bg-amber-500 transition-all"
              style={{ width: `${progressPct}%` }}
            />
          </div>
          <div className="max-w-3xl mx-auto px-4 py-2.5 flex items-center gap-3">
            <button
              onClick={() => setExpanded(true)}
              className="flex items-center gap-3 min-w-0 flex-1 text-left cursor-pointer"
            >
              <img
                src={session.coverUrl}
                alt={session.title}
                className="w-11 h-11 rounded-lg object-cover bg-zinc-800 shrink-0"
              />
              <div className="min-w-0 flex-1">
                <p className="text-sm font-semibold text-white truncate">
                  {session.title}
                </p>
                <p className="text-xs text-zinc-400 truncate">
                  {needsTapToPlay
                    ? 'Ready — Tap Play to start'
                    : activeChapter?.title ?? session.authorName}
                </p>
              </div>
            </button>

            <button
              onClick={() => void togglePlay()}
              className={`h-10 px-3.5 rounded-full flex items-center justify-center gap-1.5 font-semibold text-xs transition cursor-pointer shrink-0 ${
                needsTapToPlay
                  ? 'bg-amber-500 text-zinc-950 animate-pulse'
                  : 'bg-white text-zinc-950 hover:bg-zinc-200'
              }`}
              aria-label={playing ? 'Pause' : 'Play'}
            >
              {playing ? (
                <Pause className="w-4 h-4 fill-current" />
              ) : (
                <>
                  <Play className="w-4 h-4 fill-current" />
                  {needsTapToPlay && <span>Tap to Play</span>}
                </>
              )}
            </button>

            <button
              onClick={() => {
                syncProgress(globalTime);
                onClose();
              }}
              className="p-2 text-zinc-400 hover:text-white cursor-pointer"
              aria-label="Close player"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>
      )}

      {/* Full Screen Player */}
      {expanded && (
        <div
          role="dialog"
          aria-label="Now Playing"
          className="fixed inset-0 z-50 bg-[var(--bg-app)] text-[var(--text-primary)] flex flex-col pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)]"
        >
          <div className="flex items-center justify-between px-5 py-4">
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
            <button
              onClick={() => setShowChapters((s) => !s)}
              className={`p-2 -mr-2 cursor-pointer ${
                showChapters
                  ? 'text-[var(--accent)]'
                  : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
              }`}
              aria-label="Chapters"
            >
              <ListMusic className="w-5 h-5" />
            </button>
          </div>

          {showChapters ? (
            <div className="flex-1 overflow-y-auto px-5 pb-6 space-y-1.5">
              <h3 className="text-sm font-semibold text-zinc-400 mb-3">
                Chapters ({session.chapters.length})
              </h3>
              {session.chapters.map((ch) => {
                const isCurrent = activeChapter?.id === ch.id;
                return (
                  <button
                    key={ch.id}
                    onClick={() => {
                      seekToGlobal(ch.start);
                      setShowChapters(false);
                    }}
                    className={`w-full text-left rounded-xl px-4 py-3 flex items-center justify-between gap-3 cursor-pointer ${
                      isCurrent
                        ? 'bg-amber-500/15 text-amber-300 border border-amber-500/30'
                        : 'bg-zinc-900/60 text-zinc-200 hover:bg-zinc-900'
                    }`}
                  >
                    <span className="text-sm font-medium truncate">
                      {ch.title}
                    </span>
                    <span className="text-xs text-zinc-400 shrink-0">
                      {formatTimestamp(ch.start)}
                    </span>
                  </button>
                );
              })}
            </div>
          ) : (
            <div className="flex-1 flex flex-col justify-between px-6 pb-8 max-w-md w-full mx-auto">
              <div className="flex-1 flex items-center justify-center py-4">
                <img
                  src={session.coverUrl}
                  alt={session.title}
                  className="w-64 h-64 sm:w-72 sm:h-72 rounded-3xl object-cover shadow-2xl border border-white/10 bg-zinc-900"
                />
              </div>

              <div>
                <div className="text-center mb-6">
                  <h2 className="text-xl font-bold text-white line-clamp-2">
                    {session.title}
                  </h2>
                  <p className="text-sm text-zinc-400 mt-1">
                    {session.authorName}
                  </p>
                  {activeChapter && (
                    <p className="text-xs text-amber-400/90 mt-1 truncate">
                      {activeChapter.title}
                    </p>
                  )}
                </div>

                {/* Scrubber */}
                <div className="mb-6">
                  <input
                    type="range"
                    min={0}
                    max={Math.max(1, session.duration)}
                    value={globalTime}
                    onChange={(e) => seekToGlobal(Number(e.target.value))}
                    className="w-full accent-amber-500 cursor-pointer"
                  />
                  <div className="flex justify-between text-xs text-zinc-400 mt-1.5 font-mono">
                    <span>{formatTimestamp(globalTime)}</span>
                    <span>-{formatTimestamp(Math.max(0, session.duration - globalTime))}</span>
                  </div>
                </div>

                {/* Transport */}
                <div className="flex items-center justify-center gap-8 mb-8">
                  <button
                    onClick={() => seekToGlobal(globalTime - skipBackSeconds)}
                    className="p-3 text-[var(--text-primary)] cursor-pointer flex flex-col items-center"
                    aria-label={`Back ${skipBackSeconds} seconds`}
                  >
                    <RotateCcw className="w-7 h-7" />
                    <span className="text-[10px] font-semibold mt-0.5">
                      {skipBackSeconds}s
                    </span>
                  </button>

                  <button
                    onClick={() => void togglePlay()}
                    className="w-16 h-16 rounded-full bg-[var(--accent)] text-[var(--accent-contrast)] flex items-center justify-center shadow-xl cursor-pointer"
                    aria-label={playing ? 'Pause' : 'Play'}
                  >
                    {playing ? (
                      <Pause className="w-7 h-7 fill-current" />
                    ) : (
                      <Play className="w-7 h-7 fill-current ml-0.5" />
                    )}
                  </button>

                  <button
                    onClick={() => seekToGlobal(globalTime + skipForwardSeconds)}
                    className="p-3 text-[var(--text-primary)] cursor-pointer flex flex-col items-center"
                    aria-label={`Forward ${skipForwardSeconds} seconds`}
                  >
                    <RotateCw className="w-7 h-7" />
                    <span className="text-[10px] font-semibold mt-0.5">
                      {skipForwardSeconds}s
                    </span>
                  </button>
                </div>

                {/* Speed & Sleep */}
                <div className="flex items-center justify-between px-4">
                  <button
                    onClick={() =>
                      setSpeed((s) => {
                        const idx = SPEEDS.indexOf(s);
                        const next = idx >= 0 ? (idx + 1) % SPEEDS.length : 1;
                        return SPEEDS[next];
                      })
                    }
                    className="rounded-xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] px-4 py-2 text-xs font-semibold text-[var(--text-primary)] cursor-pointer"
                  >
                    {speed}x Speed
                  </button>

                  <button
                    onClick={cycleSleepTimer}
                    className={`rounded-xl border px-4 py-2 text-xs font-semibold flex items-center gap-1.5 cursor-pointer ${
                      sleepUntilMs || sleepEndOfChapter
                        ? 'bg-amber-500/15 border-amber-500/40 text-amber-300'
                        : 'bg-zinc-900 border-white/10 text-zinc-200'
                    }`}
                  >
                    <Moon className="w-3.5 h-3.5" />
                    {sleepLabel}
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>
      )}
    </>
  );
}
