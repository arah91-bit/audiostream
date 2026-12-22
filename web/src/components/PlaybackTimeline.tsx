import { listenedPercent } from '../playbackDisplay';
import { useRef, useState, type CSSProperties } from 'react';
import { ChevronDown } from 'lucide-react';
import type { PlaybackSession } from '@audiostream/shared';
import { seekDescription } from './seekDescription';
import { formatTimestamp } from '../api';

interface Props {
  session: PlaybackSession;
  bookmarks?: {time: number}[];
  position: number;
  speed: number;
  locked: boolean;
  onJump: (time: number) => void;
  onChapters: () => void;
}

export function chapterAt(chapters: PlaybackSession['chapters'], time: number) {
  // Keep the preceding chapter selected through gaps between cues and at book end.
  if (!chapters.length) return -1;
  const next = chapters.findIndex((chapter) => chapter.start > time);
  return next < 0 ? chapters.length - 1 : Math.max(0, next - 1);
}

export function PlaybackTimeline({ session, position, speed, locked, onJump, onChapters, bookmarks = [] }: Props) {
  const { chapters, duration } = session;
  const [preview, setPreview] = useState<number>();
  const drag = useRef<{ pointer: number; chapter?: number; target?: number } | null>(null);
  const time = preview ?? position;
  const index = drag.current?.chapter ?? chapterAt(chapters, time);
  const chapter = chapters[index];

  // Only draw one tick per visual slot. The chapter and bookmark lists retain every entry.
  const ticks = new Map<number, boolean>();
  function tick(at: number, bookmark: boolean) {
    if (!(duration > 0) || at < 0 || at > duration) return;
    const slot = Math.round(60 * at / duration);
    ticks.set(slot, bookmark || Boolean(ticks.get(slot)));
  }
  if (chapters.length > 1) chapters.slice(1).forEach(ch => tick(ch.start, false));
  bookmarks.forEach(mark => tick(mark.time, true));

  function slider(label: string, start: number, end: number, chapterIndex?: number) {
    const length = Math.max(0, end - start);
    const elapsed = Math.min(length, Math.max(0, time - start));
    const percent = length ? elapsed / length * 100 : 0;

    function finish(pointer: number, commit: boolean) {
      if (drag.current?.pointer !== pointer) return;
      const { target } = drag.current;
      drag.current = null;
      setPreview(undefined);
      if (commit && target !== undefined && !locked) onJump(target);
    }

    return (
      <input type="range" aria-label={label}
        aria-valuetext={seekDescription(elapsed, (length - elapsed) / speed)}
        min={0} max={length} step="any" value={elapsed} disabled={locked || length === 0}
        style={{ '--range-fill': percent + '%' } as CSSProperties}
        className="player-range w-full cursor-pointer disabled:cursor-default disabled:opacity-50"
        onKeyDown={(event) => {
          if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
          event.preventDefault();
          const interval = event.shiftKey ? 30 : 5;
          onJump(Math.min(end, Math.max(start, time + (event.key === 'ArrowLeft' ? -interval : interval))));
        }}
        onPointerDown={(event) => {
          if (event.isPrimary === false || event.button > 0 || drag.current) return;
          event.currentTarget.setPointerCapture?.(event.pointerId);
          drag.current = { pointer: event.pointerId, chapter: chapterIndex };
        }}
        onChange={(event) => {
          const target = start + Number(event.currentTarget.value);
          // Keyboard and assistive technology can change the value without a pointer.
          if (!drag.current) return onJump(target);
          drag.current.target = target;
          setPreview(target);
        }}
        onPointerUp={(event) => finish(event.pointerId, true)}
        onPointerCancel={(event) => finish(event.pointerId, false)}
        onLostPointerCapture={(event) => finish(event.pointerId, false)}
      />
    );
  }

  return (
    <div className="playback-timeline" data-preview={preview !== undefined}>
      {chapter && (
        <div>
          <button type="button" onClick={onChapters} disabled={locked}
            className="player-tint flex min-h-9 w-full items-center gap-1 text-sm font-semibold">
            <span className="truncate">{chapter.title}</span>
            <ChevronDown className="size-4 shrink-0" aria-hidden="true" />
            <span className="ml-auto shrink-0 pl-2 text-xs font-medium text-[var(--text-secondary)]">
              {index + 1} of {chapters.length}
            </span>
          </button>
          {slider('Chapter progress', chapter.start, chapter.end, index)}
          <div className="timeline-times">
            <span>Chapter · {formatTimestamp(time - chapter.start)}</span>
            <span>{formatTimestamp((chapter.end - time) / speed)} left</span>
          </div>
        </div>
      )}
      <div className={chapter ? 'book-timeline' : ''}>
        <div className="relative">
          {slider('Book progress', 0, duration)}
          <div className="timeline-marks" aria-hidden="true">
            {[...ticks].map(([slot, mark]) => <span key={slot} data-bookmark={mark} style={{ left: slot / 60 * 100 + '%' }} />)}
          </div>
        </div>
        <div className="timeline-times">
          <span>Book · {formatTimestamp(time)}</span>
          <span>{listenedPercent(time, duration)}% of book</span>
          <span>{formatTimestamp((duration - time) / speed)} left</span>
        </div>
      </div>
    </div>
  );
}
