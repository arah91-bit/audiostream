import { useCallback, useId, useState } from 'react';
import { ChevronDown, ListMusic } from 'lucide-react';
import type { AudioTrack, Chapter, LibraryItem } from '@audiostream/shared';
import { api } from '../api';
import { ChapterList } from './ChapterList';
import { useStatsRequest } from './listeningStats';

interface BookChapterListProps {
  itemId: string;
  partCount?: number;
  isOnline: boolean;
  initialChapters?: Chapter[];
  initialTracks?: AudioTrack[];
}

function LoadedChapters({
  itemId,
  partCount,
  isOnline,
}: {
  itemId: string;
  partCount?: number;
  isOnline: boolean;
}) {
  const load = useCallback(
    (signal: AbortSignal) => api.getItem(itemId, signal).then((res) => res.item),
    [itemId]
  );
  const result = useStatsRequest<LibraryItem>(load, isOnline);

  if (result.status !== 'ready') {
    const messages = {
      offline: 'Connect to the internet to see chapters.',
      error: 'Could not load chapters.',
      loading: 'Loading chapters…',
    };
    return <p role="status">{messages[result.status]}</p>;
  }

  const chapters = result.data.chapters ?? [];
  if (chapters.length === 0) {
    return <p>No chapters available.</p>;
  }

  return (
    <ChapterList
      chapters={chapters}
      tracks={result.data.tracks}
      partCount={partCount}
    />
  );
}

/**
 * Collapsible chapter inspector for an owned LibraryItem inside BookDetailModal.
 */
export function BookChapterList({
  itemId,
  partCount,
  isOnline,
  initialChapters,
  initialTracks,
}: BookChapterListProps) {
  const panelId = useId();
  const [open, setOpen] = useState(false);

  return (
    <section className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface-elevated)]">
      <button
        type="button"
        aria-controls={panelId}
        aria-expanded={open}
        onClick={() => setOpen((prev) => !prev)}
        className="flex min-h-11 w-full items-center gap-2 px-3 text-left text-sm font-semibold text-[var(--text-primary)] cursor-pointer"
      >
        <ListMusic className="h-4 w-4 text-[var(--accent)]" aria-hidden="true" />
        Chapters
        <ChevronDown
          className={`ml-auto h-4 w-4 ${open ? 'rotate-180' : ''}`}
          aria-hidden="true"
        />
      </button>
      <div
        id={panelId}
        hidden={!open}
        className="border-t border-[var(--border-subtle)] px-3 py-3 text-sm text-[var(--text-secondary)] max-h-72 overflow-y-auto"
      >
        {open &&
          (initialChapters && initialChapters.length > 0 ? (
            <ChapterList
              chapters={initialChapters}
              tracks={initialTracks}
              partCount={partCount}
            />
          ) : (
            <LoadedChapters
              itemId={itemId}
              partCount={partCount}
              isOnline={isOnline}
            />
          ))}
      </div>
    </section>
  );
}
