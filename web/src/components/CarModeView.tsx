import { useEffect, useRef, useState } from 'react';
import {
  ArrowLeft,
  BookmarkPlus,
  Car,
  Hand,
  Moon,
  Pause,
  Play,
  RotateCcw,
  RotateCw,
  SkipBack,
  SkipForward,
  Sun,
} from 'lucide-react';
import type { AudioBookmark } from '@audiostream/shared';
import { formatTimestamp } from '../api';
import { classifyGesture, isInEdgeExclusionZone } from './gestureRecognizer';
import { useScreenWakeLock } from './useScreenWakeLock';

export type CarModeViewMode = 'car' | 'gesture';

export interface CarModeViewProps {
  title: string;
  chapterTitle: string | null;
  playing: boolean;
  globalTime: number;
  duration: number;
  skipBackSeconds: number;
  skipForwardSeconds: number;
  speed: number;
  sleepLabel: string;
  sleepActive: boolean;
  hasChapters: boolean;
  canNextChapter: boolean;
  onTogglePlay: () => void;
  onSkipBack: () => void;
  onSkipForward: () => void;
  onPreviousChapter: () => void;
  onNextChapter: () => void;
  onCycleSpeed: () => void;
  onQuickBookmark: () => Promise<AudioBookmark | null>;
  onExit: () => void;
  initialMode?: CarModeViewMode;
}

interface ActiveGesture {
  source: 'pointer' | 'touch';
  pointerId?: number;
  startX: number;
  startY: number;
  bounds: { left: number; right: number };
}

function getSurfaceBounds(element: HTMLElement): { left: number; right: number } {
  const rect = element.getBoundingClientRect();
  if (rect.width > 0) {
    return { left: rect.left, right: rect.right };
  }
  return { left: 0, right: window.innerWidth };
}

export function CarModeView({
  title,
  chapterTitle,
  playing,
  globalTime,
  duration,
  skipBackSeconds,
  skipForwardSeconds,
  speed,
  sleepLabel,
  sleepActive,
  hasChapters,
  canNextChapter,
  onTogglePlay,
  onSkipBack,
  onSkipForward,
  onPreviousChapter,
  onNextChapter,
  onCycleSpeed,
  onQuickBookmark,
  onExit,
  initialMode = 'car',
}: CarModeViewProps) {
  const [mode, setMode] = useState<CarModeViewMode>(initialMode);
  const [bookmarkSaving, setBookmarkSaving] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);
  const feedbackTimerRef = useRef<number | null>(null);
  const activeGestureRef = useRef<ActiveGesture | null>(null);
  const wakeLockStatus = useScreenWakeLock(true);

  useEffect(() => {
    return () => {
      if (feedbackTimerRef.current !== null) {
        window.clearTimeout(feedbackTimerRef.current);
      }
    };
  }, []);

  function showFeedback(message: string) {
    if (feedbackTimerRef.current !== null) {
      window.clearTimeout(feedbackTimerRef.current);
    }
    setFeedback(message);
    feedbackTimerRef.current = window.setTimeout(() => {
      setFeedback(null);
      feedbackTimerRef.current = null;
    }, 2400);
  }

  async function triggerQuickBookmark() {
    if (bookmarkSaving) return;
    setBookmarkSaving(true);
    try {
      const saved = await onQuickBookmark();
      if (saved) {
        showFeedback(`Bookmark saved at ${formatTimestamp(saved.time)}`);
      } else {
        showFeedback('Failed to save bookmark');
      }
    } catch {
      showFeedback('Failed to save bookmark');
    } finally {
      setBookmarkSaving(false);
    }
  }

  function handleGestureStart(
    source: 'pointer' | 'touch',
    clientX: number,
    clientY: number,
    element: HTMLElement,
    pointerId?: number
  ) {
    if (!Number.isFinite(clientX) || !Number.isFinite(clientY)) return;
    if (source === 'touch' && activeGestureRef.current?.source === 'pointer') {
      return;
    }
    const bounds = getSurfaceBounds(element);
    if (isInEdgeExclusionZone(clientX, bounds)) {
      activeGestureRef.current = null;
      return;
    }
    activeGestureRef.current = {
      source,
      pointerId,
      startX: clientX,
      startY: clientY,
      bounds,
    };
  }

  function handleGestureEnd(
    source: 'pointer' | 'touch',
    clientX: number,
    clientY: number,
    pointerId?: number
  ) {
    const active = activeGestureRef.current;
    if (!active || active.source !== source) return;
    if (source === 'pointer' && active.pointerId !== pointerId) return;
    activeGestureRef.current = null;
    if (!Number.isFinite(clientX) || !Number.isFinite(clientY)) return;

    const gesture = classifyGesture({
      startX: active.startX,
      startY: active.startY,
      endX: clientX,
      endY: clientY,
      bounds: active.bounds,
    });

    switch (gesture.type) {
      case 'tap':
        onTogglePlay();
        showFeedback(playing ? 'Paused' : 'Playing');
        break;
      case 'swipe-left':
        onSkipBack();
        showFeedback(`-${skipBackSeconds}s`);
        break;
      case 'swipe-right':
        onSkipForward();
        showFeedback(`+${skipForwardSeconds}s`);
        break;
      case 'swipe-vertical':
        void triggerQuickBookmark();
        break;
      case 'ignored':
        break;
    }
  }

  const remainingTime = Math.max(0, duration - globalTime);

  return (
    <div
      role="dialog"
      aria-label="Car Mode"
      className="fixed inset-0 z-[60] bg-black text-white flex flex-col pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)] select-none"
    >
      {/* Header bar */}
      <div className="flex items-center justify-between gap-2 px-4 py-3 border-b border-white/15">
        <button
          type="button"
          onClick={onExit}
          aria-label="Exit Car Mode"
          className="inline-flex items-center gap-2 rounded-xl border border-white/25 bg-zinc-900 px-3.5 py-2.5 text-sm font-bold text-white hover:bg-zinc-800 cursor-pointer"
        >
          <ArrowLeft aria-hidden="true" className="w-5 h-5" />
          <span>Exit</span>
        </button>

        <div className="inline-flex rounded-xl border border-white/20 bg-zinc-900 p-1">
          <button
            type="button"
            onClick={() => setMode('car')}
            aria-pressed={mode === 'car'}
            className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-bold cursor-pointer ${
              mode === 'car'
                ? 'bg-amber-400 text-black'
                : 'text-zinc-300 hover:text-white'
            }`}
          >
            <Car aria-hidden="true" className="w-4 h-4" />
            <span>Car</span>
          </button>
          <button
            type="button"
            onClick={() => setMode('gesture')}
            aria-pressed={mode === 'gesture'}
            className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-bold cursor-pointer ${
              mode === 'gesture'
                ? 'bg-amber-400 text-black'
                : 'text-zinc-300 hover:text-white'
            }`}
          >
            <Hand aria-hidden="true" className="w-4 h-4" />
            <span>Gestures</span>
          </button>
        </div>

        <div className="flex items-center justify-end min-w-[76px]">
          {wakeLockStatus === 'active' && (
            <span
              className="inline-flex items-center gap-1 rounded-lg border border-amber-400/40 bg-amber-400/15 px-2.5 py-1 text-[11px] font-semibold text-amber-300"
              aria-label="Screen wake lock active"
            >
              <Sun aria-hidden="true" className="w-3.5 h-3.5" />
              <span>Awake</span>
            </span>
          )}
        </div>
      </div>

      {/* Book & status summary */}
      <div className="px-5 pt-4 pb-3 text-center space-y-1.5">
        <h2 className="text-xl font-extrabold tracking-tight text-white line-clamp-1">
          {title}
        </h2>
        {chapterTitle && (
          <p className="text-base font-semibold text-amber-300 line-clamp-1">
            {chapterTitle}
          </p>
        )}
        <p className="text-sm font-mono font-semibold text-zinc-300">
          {formatTimestamp(globalTime)} / -{formatTimestamp(remainingTime)}
        </p>

        <div className="flex items-center justify-center gap-3 pt-1">
          <button
            type="button"
            onClick={onCycleSpeed}
            aria-label={`Playback speed ${speed}x`}
            className="rounded-xl border border-white/25 bg-zinc-900 px-3.5 py-1.5 text-sm font-bold text-white hover:bg-zinc-800 cursor-pointer"
          >
            {speed}x Speed
          </button>
          <span
            aria-label="Sleep timer status"
            className={`inline-flex items-center gap-1.5 rounded-xl border px-3.5 py-1.5 text-sm font-bold ${
              sleepActive
                ? 'border-amber-400/60 bg-amber-400/15 text-amber-300'
                : 'border-white/20 bg-zinc-900 text-zinc-300'
            }`}
          >
            <Moon aria-hidden="true" className="w-4 h-4" />
            <span>Sleep: {sleepActive ? sleepLabel : 'Off'}</span>
          </span>
        </div>
      </div>

      {feedback && (
        <div
          role="status"
          aria-live="polite"
          className="mx-5 my-1 rounded-2xl border border-amber-400 bg-amber-400 px-4 py-3 text-center text-lg font-extrabold text-black shadow-lg"
        >
          {feedback}
        </div>
      )}

      {mode === 'car' ? (
        <div className="flex-1 flex flex-col justify-between px-5 pb-6 pt-3 max-w-lg w-full mx-auto gap-4">
          {/* Oversized Primary Transport */}
          <div className="flex-1 flex flex-col items-center justify-center gap-5">
            <button
              type="button"
              onClick={onTogglePlay}
              aria-label={playing ? 'Pause' : 'Play'}
              className="w-40 h-40 rounded-full bg-amber-400 text-black flex items-center justify-center shadow-2xl border-4 border-white/90 active:scale-95 transition cursor-pointer"
            >
              {playing ? (
                <Pause aria-hidden="true" className="w-20 h-20 fill-current" />
              ) : (
                <Play aria-hidden="true" className="w-20 h-20 fill-current ml-2" />
              )}
            </button>

            <div className="grid grid-cols-2 gap-4 w-full">
              <button
                type="button"
                onClick={onSkipBack}
                aria-label={`Back ${skipBackSeconds} seconds`}
                className="min-h-24 rounded-2xl border-2 border-white/30 bg-zinc-900 text-white flex flex-col items-center justify-center gap-1 active:scale-95 transition cursor-pointer"
              >
                <RotateCcw aria-hidden="true" className="w-10 h-10" />
                <span className="text-lg font-extrabold">-{skipBackSeconds}s</span>
              </button>

              <button
                type="button"
                onClick={onSkipForward}
                aria-label={`Forward ${skipForwardSeconds} seconds`}
                className="min-h-24 rounded-2xl border-2 border-white/30 bg-zinc-900 text-white flex flex-col items-center justify-center gap-1 active:scale-95 transition cursor-pointer"
              >
                <RotateCw aria-hidden="true" className="w-10 h-10" />
                <span className="text-lg font-extrabold">+{skipForwardSeconds}s</span>
              </button>
            </div>
          </div>

          {/* Chapter Jump & Quick Bookmark */}
          <div className="space-y-3">
            <div className="grid grid-cols-2 gap-3">
              <button
                type="button"
                onClick={onPreviousChapter}
                disabled={!hasChapters}
                aria-label="Previous chapter"
                className="min-h-16 rounded-2xl border border-white/25 bg-zinc-900 text-white px-4 flex items-center justify-center gap-2 text-base font-bold disabled:opacity-40 cursor-pointer"
              >
                <SkipBack aria-hidden="true" className="w-6 h-6" />
                <span>Prev Ch</span>
              </button>
              <button
                type="button"
                onClick={onNextChapter}
                disabled={!canNextChapter}
                aria-label="Next chapter"
                className="min-h-16 rounded-2xl border border-white/25 bg-zinc-900 text-white px-4 flex items-center justify-center gap-2 text-base font-bold disabled:opacity-40 cursor-pointer"
              >
                <span>Next Ch</span>
                <SkipForward aria-hidden="true" className="w-6 h-6" />
              </button>
            </div>

            <button
              type="button"
              onClick={() => void triggerQuickBookmark()}
              disabled={bookmarkSaving}
              aria-label="Quick bookmark"
              className="w-full min-h-16 rounded-2xl border-2 border-amber-400/80 bg-zinc-900 text-amber-300 px-5 flex items-center justify-center gap-3 text-lg font-extrabold disabled:opacity-50 cursor-pointer"
            >
              <BookmarkPlus aria-hidden="true" className="w-7 h-7" />
              <span>{bookmarkSaving ? 'Saving Bookmark...' : 'Quick Bookmark'}</span>
            </button>
          </div>
        </div>
      ) : (
        <div
          data-testid="gesture-surface"
          aria-label="Gesture control surface"
          style={{ touchAction: 'none' }}
          onPointerDown={(e) =>
            handleGestureStart('pointer', e.clientX, e.clientY, e.currentTarget, e.pointerId)
          }
          onPointerUp={(e) =>
            handleGestureEnd('pointer', e.clientX, e.clientY, e.pointerId)
          }
          onPointerCancel={() => {
            activeGestureRef.current = null;
          }}
          onTouchStart={(e) => {
            const touch = e.touches[0];
            if (touch) {
              handleGestureStart('touch', touch.clientX, touch.clientY, e.currentTarget);
            }
          }}
          onTouchEnd={(e) => {
            const touch = e.changedTouches[0];
            if (touch) {
              handleGestureEnd('touch', touch.clientX, touch.clientY);
            }
          }}
          onTouchCancel={() => {
            activeGestureRef.current = null;
          }}
          className="flex-1 flex flex-col items-center justify-center px-8 pb-8 text-center"
        >
          <div className="pointer-events-none space-y-6 max-w-sm">
            <div className="inline-flex items-center justify-center w-28 h-28 rounded-full border-2 border-amber-400/60 bg-amber-400/10 text-amber-300">
              {playing ? (
                <Pause aria-hidden="true" className="w-12 h-12" />
              ) : (
                <Play aria-hidden="true" className="w-12 h-12 ml-1" />
              )}
            </div>
            <p className="text-2xl font-extrabold text-white">
              {playing ? 'Playing' : 'Paused'}
            </p>
            <ul className="space-y-2 text-sm font-semibold text-zinc-300">
              <li>Tap anywhere to play or pause</li>
              <li>
                Swipe left (-{skipBackSeconds}s) or right (+{skipForwardSeconds}s) to skip
              </li>
              <li>Swipe up or down to drop a quick bookmark</li>
            </ul>
          </div>
        </div>
      )}
    </div>
  );
}
