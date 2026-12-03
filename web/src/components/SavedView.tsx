import { useMemo, useState } from 'react';
import {
  AlertCircle,
  Bookmark,
  CheckCircle2,
  Download,
  HardDriveDownload,
  ListMusic,
  Loader2,
  Pin,
  Play,
  Trash2,
} from 'lucide-react';
import {
  getCatalogBookProgressRatio,
  isCatalogBookDownloaded,
  matchesLibraryStatusFilter,
  sortLibraryItems,
  type CatalogBook,
  type GrabJob,
  type OfflineDownloadRecord,
  type PlayQueueItem,
  type SavedBook,
} from '@audiostream/shared';
import { formatDuration } from '../api';
import {
  DEFAULT_SAVED_VIEW_CONTROLS,
  readLibraryViewControls,
  writeLibraryViewControls,
  type LibraryViewControls,
} from '../libraryControls';
import { formatBytes } from '../offline/downloadManager';
import { LibraryControlsBar } from './LibraryControlsBar';
import { PlayQueueList } from './PlayQueueList';

interface SavedViewProps {
  items: SavedBook[];
  queue?: PlayQueueItem[];
  downloads?: OfflineDownloadRecord[];
  onSelectBook: (book: CatalogBook) => void;
  onPlayLibraryItem: (itemId: string) => void;
  onPlayDownload?: (itemId: string) => void;
  onToggleSave: (book: CatalogBook) => void;
  onTogglePin?: (item: SavedBook) => void;
  onPlayQueueItem?: (item: PlayQueueItem) => void;
  onReorderQueue?: (nextQueue: PlayQueueItem[]) => void;
  onRemoveFromQueue?: (bookId: string) => void;
  onClearQueue?: () => void;
  onRemoveDownload?: (libraryItemId: string) => void;
}

function GrabStatusPill({ grab }: { grab: GrabJob }) {
  if (grab.status === 'ready') {
    return (
      <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 border border-emerald-500/30 px-2.5 py-0.5 text-[11px] font-semibold text-emerald-500">
        <CheckCircle2 className="w-3 h-3" />
        Ready
      </span>
    );
  }
  if (grab.status === 'failed') {
    return (
      <span className="inline-flex items-center gap-1 rounded-full bg-red-500/15 border border-red-500/30 px-2.5 py-0.5 text-[11px] font-semibold text-red-400">
        <AlertCircle className="w-3 h-3" />
        Failed
      </span>
    );
  }
  const label =
    grab.status === 'processing'
      ? 'Importing…'
      : grab.status === 'downloading'
        ? grab.progress > 0
          ? `Downloading ${grab.progress}%`
          : 'Downloading…'
        : 'Searching…';

  return (
    <span className="inline-flex items-center gap-1.5 rounded-full bg-[var(--accent-soft)] border border-[var(--accent)]/30 px-2.5 py-0.5 text-[11px] font-semibold text-[var(--accent)]">
      <Loader2 className="w-3 h-3 animate-spin" />
      {label}
    </span>
  );
}

/**
 * Saved tab combining unstarted GrabJob items (with live SSE progress & Ready state),
 * bookmarked CatalogBooks, and an Offline Downloads placeholder.
 */
export function SavedView({
  items,
  queue = [],
  downloads = [],
  onSelectBook,
  onPlayLibraryItem,
  onPlayDownload = onPlayLibraryItem,
  onToggleSave,
  onTogglePin,
  onPlayQueueItem,
  onReorderQueue,
  onRemoveFromQueue,
  onClearQueue,
  onRemoveDownload,
}: SavedViewProps) {
  const [controls, setControls] = useState<LibraryViewControls>(() =>
    readLibraryViewControls('saved', DEFAULT_SAVED_VIEW_CONTROLS)
  );

  function updateControls(next: LibraryViewControls) {
    setControls(next);
    writeLibraryViewControls('saved', next);
  }

  const downloadedIds = useMemo(
    () => new Set(downloads.map((d) => d.libraryItemId)),
    [downloads]
  );

  const grabItems = items.filter((item) => item.unstartedGrab !== null);
  const allBookmarkedItems = items.filter((item) => item.isBookmarked);
  const displayedBookmarkedItems = useMemo(() => {
    const filtered = allBookmarkedItems.filter((item) =>
      matchesLibraryStatusFilter(item.book, controls.statusFilter, downloadedIds)
    );
    return sortLibraryItems(filtered, {
      sortBy: controls.sortBy,
      reversed: controls.sortReversed,
      getBook: (item) => item.book,
      getAddedAt: (item) => item.savedAt,
      isPinnedFirst: (item) => Boolean(item.isPinned),
      getPinnedAt: (item) => item.pinnedAt ?? null,
    });
  }, [allBookmarkedItems, controls, downloadedIds]);

  return (
    <div className="space-y-8">
      <h1 className="text-2xl font-bold tracking-tight text-[var(--text-primary)]">
        Saved
      </h1>

      {grabItems.length > 0 && (
        <section className="space-y-3">
          <h2 className="text-sm font-semibold uppercase tracking-wider text-[var(--text-secondary)]">
            Imports &amp; Ready to Play
          </h2>
          <div className="space-y-2.5">
            {grabItems.map((item) => {
              const grab = item.unstartedGrab!;
              const inProgress =
                grab.status === 'searching' ||
                grab.status === 'downloading' ||
                grab.status === 'processing';
              return (
                <div
                  key={`grab-${item.id}`}
                  className="rounded-2xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] p-3.5 space-y-2.5"
                >
                  <div className="flex items-center gap-3">
                    <button
                      type="button"
                      onClick={() => onSelectBook(item.book)}
                      className="flex items-center gap-3 min-w-0 flex-1 text-left cursor-pointer"
                    >
                      <img
                        src={
                          item.book.coverUrl ??
                          item.book.defaultEdition.coverUrl ??
                          '/icon.svg'
                        }
                        alt={item.book.title}
                        className="w-14 h-14 rounded-xl object-cover bg-[var(--bg-surface-elevated)] shrink-0"
                      />
                      <div className="min-w-0 flex-1">
                        <p className="text-sm font-semibold text-[var(--text-primary)] truncate">
                          {item.book.title}
                        </p>
                        {item.book.authors.length > 0 && (
                          <p className="text-xs text-[var(--text-secondary)] truncate">
                            {item.book.authors.join(', ')}
                          </p>
                        )}
                        <div className="mt-1.5">
                          <GrabStatusPill grab={grab} />
                        </div>
                      </div>
                    </button>

                    {grab.status === 'ready' && grab.libraryItemId && (
                      <button
                        type="button"
                        onClick={() => onPlayLibraryItem(grab.libraryItemId!)}
                        className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--accent)] text-[var(--accent-contrast)] px-3.5 py-2 text-xs font-bold shadow cursor-pointer shrink-0 hover:opacity-90"
                      >
                        <Play className="w-3.5 h-3.5 fill-current" />
                        Play
                      </button>
                    )}
                  </div>

                  {inProgress && (
                    <div className="h-1.5 w-full rounded-full bg-[var(--bg-surface-elevated)] overflow-hidden">
                      <div
                        className="h-full bg-[var(--accent)] transition-all duration-300"
                        style={{
                          width: `${
                            grab.status === 'searching'
                              ? 12
                              : grab.status === 'processing'
                                ? 95
                                : Math.max(15, grab.progress)
                          }%`,
                        }}
                      />
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </section>
      )}

      <section className="space-y-3" aria-label="Play Queue">
        <div className="flex items-center justify-between">
          <h2 className="text-sm font-semibold uppercase tracking-wider text-[var(--text-secondary)] flex items-center gap-1.5">
            <ListMusic className="w-4 h-4" />
            Play Queue ({queue.length})
          </h2>
          {queue.length > 0 && onClearQueue && (
            <button
              type="button"
              onClick={onClearQueue}
              aria-label="Clear queue"
              className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 text-xs font-semibold text-[var(--text-secondary)] hover:text-red-400 cursor-pointer"
            >
              Clear
            </button>
          )}
        </div>
        {queue.length === 0 ? (
          <div className="rounded-2xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] p-5 text-center space-y-1.5">
            <ListMusic className="w-6 h-6 text-[var(--text-muted)] mx-auto" />
            <p className="text-sm font-medium text-[var(--text-primary)]">
              Play queue is empty
            </p>
            <p className="text-xs text-[var(--text-secondary)]">
              Add books with + Queue or start a series to line up what plays next.
            </p>
          </div>
        ) : (
          <PlayQueueList
            queue={queue}
            onPlayQueueItem={onPlayQueueItem}
            onReorderQueue={onReorderQueue}
            onRemoveFromQueue={onRemoveFromQueue}
            itemSurfaceClassName="rounded-2xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] p-3 flex items-center gap-2.5"
          />
        )}
      </section>

      <section className="space-y-3" aria-label="Bookmarked">
        <h2 className="text-sm font-semibold uppercase tracking-wider text-[var(--text-secondary)]">
          Bookmarked
        </h2>
        {allBookmarkedItems.length > 0 && (
          <LibraryControlsBar controls={controls} onChange={updateControls} />
        )}
        {allBookmarkedItems.length === 0 ? (
          <div className="rounded-2xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] p-6 text-center space-y-1.5">
            <Bookmark className="w-7 h-7 text-[var(--accent)] mx-auto" />
            <p className="text-sm font-semibold text-[var(--text-primary)]">
              No bookmarked books yet
            </p>
            <p className="text-xs text-[var(--text-secondary)]">
              Tap Save on any book sheet to add it to your want-to-listen list.
            </p>
          </div>
        ) : displayedBookmarkedItems.length === 0 ? (
          <div className="rounded-2xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] p-6 text-center space-y-2">
            <p className="text-sm font-medium text-[var(--text-primary)]">
              No saved books match this filter.
            </p>
            <button
              type="button"
              onClick={() => updateControls({ ...controls, statusFilter: 'all' })}
              className="rounded-xl bg-[var(--bg-surface-elevated)] border border-[var(--border-subtle)] px-3 py-1.5 text-xs font-semibold text-[var(--accent)] hover:opacity-80 cursor-pointer"
            >
              Show All
            </button>
          </div>
        ) : (
          <div
            data-testid="saved-books-container"
            data-layout={controls.layout}
            className={
              controls.layout === 'grid'
                ? 'grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-4'
                : 'space-y-2.5'
            }
          >
            {displayedBookmarkedItems.map((item) => {
              const coverSrc =
                item.book.coverUrl ??
                item.book.defaultEdition.coverUrl ??
                '/icon.svg';
              const authorLabel =
                item.book.authors.join(', ') || 'Unknown Author';
              const downloaded = isCatalogBookDownloaded(
                item.book,
                downloadedIds
              );
              const progressRatio = getCatalogBookProgressRatio(item.book);
              const durationSec =
                item.book.progress?.duration && item.book.progress.duration > 0
                  ? item.book.progress.duration
                  : (item.book.defaultEdition.minutes ?? 0) * 60;
              const remainingSec =
                durationSec > 0 && progressRatio > 0 && progressRatio < 1
                  ? Math.max(0, durationSec * (1 - progressRatio))
                  : 0;

              const pinButton = onTogglePin ? (
                <button
                  type="button"
                  onClick={() => onTogglePin(item)}
                  aria-label={
                    item.isPinned
                      ? `Unpin ${item.book.title}`
                      : `Pin ${item.book.title}`
                  }
                  aria-pressed={Boolean(item.isPinned)}
                  className={`w-8 h-8 sm:w-9 sm:h-9 rounded-xl border flex items-center justify-center hover:opacity-80 cursor-pointer shrink-0 ${
                    item.isPinned
                      ? 'bg-[var(--accent-soft)] border-[var(--accent)]/40 text-[var(--accent)]'
                      : 'bg-[var(--bg-surface-elevated)] border-[var(--border-subtle)] text-[var(--text-secondary)]'
                  }`}
                >
                  <Pin
                    className={`w-3.5 h-3.5 sm:w-4 sm:h-4 ${item.isPinned ? 'fill-current' : ''}`}
                  />
                </button>
              ) : null;

              const saveButton = (
                <button
                  type="button"
                  onClick={() => onToggleSave(item.book)}
                  aria-label={`Remove ${item.book.title} from Saved`}
                  className="w-8 h-8 sm:w-9 sm:h-9 rounded-xl bg-[var(--bg-surface-elevated)] border border-[var(--border-subtle)] flex items-center justify-center text-[var(--accent)] hover:opacity-80 cursor-pointer shrink-0"
                >
                  <Bookmark className="w-3.5 h-3.5 sm:w-4 sm:h-4 fill-current" />
                </button>
              );

              if (controls.layout === 'grid') {
                return (
                  <div
                    key={`bm-${item.id}`}
                    className="rounded-2xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] p-2.5 flex flex-col gap-2"
                  >
                    <button
                      type="button"
                      onClick={() => onSelectBook(item.book)}
                      className="text-left cursor-pointer group"
                    >
                      <div className="relative aspect-square rounded-xl overflow-hidden bg-[var(--bg-surface-elevated)]">
                        <img
                          src={coverSrc}
                          alt={item.book.title}
                          className="w-full h-full object-cover group-hover:scale-105 transition duration-300"
                        />
                        {item.book.inLibrary && (
                          <span
                            aria-label="In Library"
                            className="absolute top-2 right-2 w-6 h-6 rounded-full bg-emerald-950/90 border border-emerald-500/50 text-emerald-400 flex items-center justify-center"
                          >
                            <CheckCircle2 className="w-3.5 h-3.5" />
                          </span>
                        )}
                        {progressRatio > 0 && progressRatio < 1 && (
                          <div className="absolute bottom-0 inset-x-0 h-1 bg-zinc-800/90">
                            <div
                              className="h-full bg-[var(--accent)]"
                              style={{
                                width: `${Math.round(progressRatio * 100)}%`,
                              }}
                            />
                          </div>
                        )}
                      </div>
                      <p className="text-sm font-semibold text-[var(--text-primary)] mt-2 truncate">
                        {item.book.title}
                      </p>
                      <p className="text-xs text-[var(--text-secondary)] truncate">
                        {authorLabel}
                      </p>
                    </button>
                    <div className="flex items-center justify-between gap-1.5 mt-auto pt-1">
                      <span className="text-[11px] text-[var(--text-muted)] truncate">
                        {item.book.progress?.isFinished
                          ? 'Finished'
                          : remainingSec > 0
                            ? `${formatDuration(remainingSec)} left`
                            : downloaded
                              ? 'Downloaded'
                              : durationSec > 0
                                ? formatDuration(durationSec)
                                : ''}
                      </span>
                      <div className="flex items-center gap-1 shrink-0">
                        {pinButton}
                        {saveButton}
                      </div>
                    </div>
                  </div>
                );
              }

              return (
                <div
                  key={`bm-${item.id}`}
                  className="flex items-center gap-3 rounded-2xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] p-3"
                >
                  <button
                    type="button"
                    onClick={() => onSelectBook(item.book)}
                    className="flex items-center gap-3 min-w-0 flex-1 text-left cursor-pointer"
                  >
                    <img
                      src={coverSrc}
                      alt={item.book.title}
                      className="w-14 h-14 rounded-xl object-cover bg-[var(--bg-surface-elevated)] shrink-0"
                    />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <p className="text-sm font-semibold text-[var(--text-primary)] truncate">
                          {item.book.title}
                        </p>
                        {item.book.inLibrary && (
                          <CheckCircle2
                            className="w-3.5 h-3.5 text-emerald-500 shrink-0"
                            aria-label="In Library"
                          />
                        )}
                      </div>
                      <p className="text-xs text-[var(--text-secondary)] truncate">
                        {authorLabel}
                      </p>
                      {(progressRatio > 0 || durationSec > 0 || downloaded) && (
                        <div className="mt-1 space-y-1">
                          {progressRatio > 0 && progressRatio < 1 && (
                            <div className="h-1 w-full rounded-full bg-[var(--bg-surface-elevated)] overflow-hidden">
                              <div
                                className="h-full bg-[var(--accent)]"
                                style={{
                                  width: `${Math.round(progressRatio * 100)}%`,
                                }}
                              />
                            </div>
                          )}
                          <p className="text-[11px] text-[var(--text-muted)]">
                            {item.book.progress?.isFinished
                              ? 'Finished'
                              : remainingSec > 0
                                ? `${formatDuration(remainingSec)} left`
                                : durationSec > 0
                                  ? formatDuration(durationSec)
                                  : null}
                            {downloaded ? ' · Downloaded' : ''}
                          </p>
                        </div>
                      )}
                    </div>
                  </button>
                  {pinButton}
                  {saveButton}
                </div>
              );
            })}
          </div>
        )}
      </section>

      <section className="space-y-3">
        <h2 className="text-sm font-semibold uppercase tracking-wider text-[var(--text-secondary)] flex items-center gap-1.5">
          <HardDriveDownload className="w-4 h-4" />
          Offline Downloads
        </h2>
        {downloads.length === 0 ? (
          <div className="rounded-2xl bg-[var(--bg-surface)] border border-dashed border-[var(--border-subtle)] p-5 text-center space-y-1.5">
            <Download className="w-6 h-6 text-[var(--text-muted)] mx-auto" />
            <p className="text-sm font-medium text-[var(--text-primary)]">
              No offline downloads
            </p>
            <p className="text-xs text-[var(--text-secondary)]">
              Downloaded audiobooks for offline listening will appear here.
            </p>
          </div>
        ) : (
          <div className="space-y-2.5">
            {downloads.map((dl) => (
              <div
                key={`dl-${dl.libraryItemId}`}
                className="flex items-center gap-3 rounded-2xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] p-3"
              >
                <button
                  type="button"
                  onClick={() => onSelectBook(dl.book)}
                  className="flex items-center gap-3 min-w-0 flex-1 text-left cursor-pointer"
                >
                  <img
                    src={
                      dl.session.coverUrl ??
                      dl.book.coverUrl ??
                      dl.book.defaultEdition.coverUrl ??
                      '/icon.svg'
                    }
                    alt={dl.book.title}
                    className="w-14 h-14 rounded-xl object-cover bg-[var(--bg-surface-elevated)] shrink-0"
                  />
                  <div className="min-w-0 flex-1">
                    <p className="text-sm font-semibold text-[var(--text-primary)] truncate">
                      {dl.book.title}
                    </p>
                    <p className="text-xs text-[var(--text-secondary)] truncate">
                      {dl.book.authors.join(', ') || dl.session.authorName}
                    </p>
                    <p className="text-[11px] text-emerald-500 font-medium mt-0.5">
                      Offline ready · {formatBytes(dl.totalBytes)}
                    </p>
                  </div>
                </button>
                <button
                  type="button"
                  onClick={() => onPlayDownload(dl.libraryItemId)}
                  aria-label={`Play ${dl.book.title} offline`}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--accent)] text-[var(--accent-contrast)] px-3 py-2 text-xs font-bold shadow cursor-pointer shrink-0 hover:opacity-90"
                >
                  <Play className="w-3.5 h-3.5 fill-current" />
                  Play
                </button>
                {onRemoveDownload && (
                  <button
                    type="button"
                    onClick={() => onRemoveDownload(dl.libraryItemId)}
                    aria-label={`Remove offline download ${dl.book.title}`}
                    className="w-9 h-9 rounded-xl bg-[var(--bg-surface-elevated)] border border-[var(--border-subtle)] flex items-center justify-center text-[var(--text-secondary)] hover:text-red-400 cursor-pointer shrink-0"
                  >
                    <Trash2 className="w-4 h-4" />
                  </button>
                )}
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
