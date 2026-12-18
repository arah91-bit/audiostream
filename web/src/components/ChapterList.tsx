import { useMemo, type CSSProperties, type Ref } from 'react';
import type { AudioTrack, Chapter } from '@audiostream/shared';
import { formatTimestamp } from '../api';
import { groupChaptersByPart } from '../chapters';
import { formatChapterDuration } from '../playbackTime';

interface ChapterListProps {
  chapters: Chapter[];
  tracks?: AudioTrack[];
  partCount?: number;
  activeChapterId?: number | null;
  activeChapterRef?: Ref<HTMLButtonElement>;
  activeStyle?: CSSProperties;
  onSelectChapter?: (chapter: Chapter) => void;
}

/**
 * Renders chapter rows with individual durations alongside start timestamps,
 * grouped under Part dividers for multi-part editions.
 */
export function ChapterList({
  chapters,
  tracks,
  partCount,
  activeChapterId = null,
  activeChapterRef,
  activeStyle,
  onSelectChapter,
}: ChapterListProps) {
  const groups = useMemo(
    () => groupChaptersByPart(chapters, { tracks, partCount }),
    [chapters, tracks, partCount]
  );

  return (
    <div className="space-y-3">
      {groups.map((group, groupIndex) => (
        <div
          key={group.partLabel ?? `group-${groupIndex}`}
          className="space-y-1.5"
        >
          {group.partLabel && (
            <div
              role="separator"
              aria-label={group.partLabel}
              className="flex items-center gap-2 pt-1 text-[11px] font-semibold uppercase tracking-wider text-[var(--text-muted)]"
            >
              <span>{group.partLabel}</span>
              <span className="h-px flex-1 bg-[var(--border-subtle)]" aria-hidden="true" />
            </div>
          )}
          {group.chapters.map(({ chapter, duration }) => {
            const isCurrent = activeChapterId !== null && activeChapterId === chapter.id;
            const meta = (
              <span className="flex items-center gap-2 text-xs text-[var(--text-secondary)] shrink-0 tabular-nums">
                <span>{formatChapterDuration(duration)}</span>
                <span aria-hidden="true">·</span>
                <span>{formatTimestamp(chapter.start)}</span>
              </span>
            );

            if (onSelectChapter) {
              return (
                <button
                  key={chapter.id}
                  ref={isCurrent ? activeChapterRef : undefined}
                  type="button"
                  aria-current={isCurrent ? 'true' : undefined}
                  onClick={() => onSelectChapter(chapter)}
                  className={`w-full text-left rounded-xl px-4 py-3 flex items-center justify-between gap-3 cursor-pointer border ${
                    isCurrent
                      ? 'text-[var(--text-primary)]'
                      : 'bg-[var(--bg-surface)]/80 border-[var(--border-subtle)] text-[var(--text-primary)] hover:bg-[var(--bg-surface-elevated)]'
                  }`}
                  style={isCurrent ? activeStyle : undefined}
                >
                  <span className="text-sm font-medium truncate">
                    {chapter.title}
                  </span>
                  {meta}
                </button>
              );
            }

            return (
              <div
                key={chapter.id}
                className="w-full rounded-xl px-3 py-2.5 flex items-center justify-between gap-3 bg-[var(--bg-surface)] border border-[var(--border-subtle)] text-[var(--text-primary)]"
              >
                <span className="text-sm font-medium truncate">
                  {chapter.title}
                </span>
                {meta}
              </div>
            );
          })}
        </div>
      ))}
    </div>
  );
}
