import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import {
  ArrowLeft,
  BookOpen,
  Building2,
  CheckCircle2,
  Download,
  Loader2,
  Mic,
  Play,
  Tag,
  User,
  Users,
} from 'lucide-react';
import {
  canGrabSeriesBook,
  getCatalogBookProgressRatio,
  isCatalogBookDownloaded,
  matchesLibraryStatusFilter,
  sortCatalogBooks,
  sortLibraryItems,
  upcomingReleaseDate,
  type CatalogBook,
  type CatalogCollectionType,
  type GrabJob,
  type SeriesCharacterNote,
} from '@audiostream/shared';
import { formatDuration } from '../api';
import {
  DEFAULT_COLLECTION_VIEW_CONTROLS,
  isCollectionSort,
  readLibraryViewControls,
  writeLibraryViewControls,
  type LibraryViewControls,
} from '../libraryControls';
import { GrabProgressBar, GrabStatusPill, isGrabInProgress } from './GrabProgress';
import { LibraryControlsBar } from './LibraryControlsBar';
import { SeriesCharacterGlossary } from './SeriesCharacterGlossary';

interface Props {
  type: CatalogCollectionType;
  name: string;
  items: CatalogBook[];
  loading: boolean;
  error: string | null;
  downloadedIds?: ReadonlySet<string>;
  onBack: () => void;
  onSelectBook?: (book: CatalogBook, launcher: HTMLButtonElement) => void;
  renderCard: (book: CatalogBook) => ReactNode;
  seriesNotes?: SeriesCharacterNote[];
  onSeriesNotesChanged?: (seriesName: string, notes: SeriesCharacterNote[]) => void;
  grabsByBookId?: Map<string, GrabJob>;
  onGrabSeries?: (seriesTitle: string, bookIds?: string[]) => Promise<void> | void;
  onPlayLibraryItem?: (itemId: string) => void;
}

const COLLECTION_META: Record<
  CatalogCollectionType,
  { eyebrow: string; defaultSortLabel: string }
> = {
  author: { eyebrow: 'Author Catalog', defaultSortLabel: 'Featured' },
  series: { eyebrow: 'Series Order', defaultSortLabel: 'Series Order' },
  narrator: { eyebrow: 'Narrator Catalog', defaultSortLabel: 'Featured' },
  publisher: { eyebrow: 'Publisher Catalog', defaultSortLabel: 'Featured' },
  genre: { eyebrow: 'Genre Catalog', defaultSortLabel: 'Featured' },
};

function CollectionIcon({ type }: { type: CatalogCollectionType }) {
  switch (type) {
    case 'author':
      return <User className="w-5 h-5 text-[var(--accent)]" aria-hidden="true" />;
    case 'series':
      return <BookOpen className="w-5 h-5 text-[var(--accent)]" aria-hidden="true" />;
    case 'narrator':
      return <Mic className="w-5 h-5 text-[var(--accent)]" aria-hidden="true" />;
    case 'publisher':
      return <Building2 className="w-5 h-5 text-[var(--accent)]" aria-hidden="true" />;
    case 'genre':
      return <Tag className="w-5 h-5 text-[var(--accent)]" aria-hidden="true" />;
  }
}

export function CatalogCollectionView({
  type,
  name,
  items,
  loading,
  error,
  downloadedIds,
  onBack,
  onSelectBook,
  renderCard,
  seriesNotes,
  onSeriesNotesChanged,
  grabsByBookId,
  onGrabSeries,
  onPlayLibraryItem,
}: Props) {
  const controlKey = `collection:${type}`;
  const [controls, setControls] = useState<LibraryViewControls>(() =>
    readLibraryViewControls(controlKey, DEFAULT_COLLECTION_VIEW_CONTROLS)
  );
  const [showGlossary, setShowGlossary] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [submittingGrab, setSubmittingGrab] = useState(false);
  const meta = COLLECTION_META[type];

  useEffect(() => {
    setControls(
      readLibraryViewControls(controlKey, DEFAULT_COLLECTION_VIEW_CONTROLS)
    );
    setShowGlossary(false);
    setSelectedIds(new Set());
  }, [controlKey, name]);

  function updateControls(next: LibraryViewControls) {
    setControls(next);
    writeLibraryViewControls(controlKey, next);
  }

  const displayedItems = useMemo(() => {
    const filtered = items.filter((book) =>
      matchesLibraryStatusFilter(book, controls.statusFilter, downloadedIds)
    );
    if (isCollectionSort(controls.sortBy)) {
      const sorted = sortCatalogBooks(filtered, controls.sortBy);
      return controls.sortReversed ? sorted.reverse() : sorted;
    }
    return sortLibraryItems(filtered, {
      sortBy: controls.sortBy,
      reversed: controls.sortReversed,
      getBook: (book) => book,
    });
  }, [items, controls, downloadedIds]);

  const today = new Date(Date.now()).toISOString().slice(0, 10);

  const isBookSelectable = useCallback(
    (book: CatalogBook) => {
      if (type !== 'series' || !onGrabSeries) return false;
      if (!canGrabSeriesBook(book, today)) return false;
      const grab = grabsByBookId?.get(book.id);
      return !grab || grab.status === 'failed';
    },
    [type, onGrabSeries, today, grabsByBookId]
  );

  const missingBooks = useMemo(
    () => (type === 'series' ? items.filter(isBookSelectable) : []),
    [type, items, isBookSelectable]
  );

  const selectableIdSet = useMemo(
    () => new Set(missingBooks.map((b) => b.id)),
    [missingBooks]
  );

  const effectiveSelectedIds = useMemo(
    () => [...selectedIds].filter((id) => selectableIdSet.has(id)),
    [selectedIds, selectableIdSet]
  );

  const activeGrabCount = useMemo(() => {
    if (type !== 'series' || !grabsByBookId) return 0;
    return items.filter((book) => {
      const grab = grabsByBookId.get(book.id);
      return grab ? isGrabInProgress(grab) : false;
    }).length;
  }, [type, items, grabsByBookId]);

  function toggleBookSelection(bookId: string) {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(bookId)) {
        next.delete(bookId);
      } else {
        next.add(bookId);
      }
      return next;
    });
  }

  async function triggerSeriesGrab(bookIds?: string[]) {
    if (!onGrabSeries || submittingGrab) return;
    setSubmittingGrab(true);
    try {
      await onGrabSeries(name, bookIds);
      setSelectedIds(new Set());
    } finally {
      setSubmittingGrab(false);
    }
  }

  return (
    <div className="space-y-5">
      <header className="space-y-3">
        <button
          type="button"
          onClick={onBack}
          aria-label="Back"
          className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] px-3 py-1.5 text-xs font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer"
        >
          <ArrowLeft className="w-3.5 h-3.5" aria-hidden="true" />
          Back
        </button>

        <div className="flex flex-wrap items-end justify-between gap-3">
          <div className="flex items-start gap-3 min-w-0 flex-[1_1_14rem]">
            <div className="w-10 h-10 rounded-2xl bg-[var(--accent-soft)] flex items-center justify-center shrink-0">
              <CollectionIcon type={type} />
            </div>
            <div className="min-w-0 flex-1">
              <p className="text-[11px] font-semibold uppercase tracking-wider text-[var(--accent)]">
                {meta.eyebrow}
              </p>
              <h1 className="text-2xl font-bold tracking-tight text-[var(--text-primary)] break-words">
                {name}
              </h1>
              {!loading && !error && (
                <p className="text-xs text-[var(--text-secondary)] mt-0.5">
                  {items.length} {items.length === 1 ? 'book' : 'books'} in full
                  catalog
                </p>
              )}
            </div>
          </div>
          {type === 'series' && (
            <button
              type="button"
              aria-expanded={showGlossary}
              onClick={() => setShowGlossary((open) => !open)}
              className={`inline-flex items-center gap-1.5 rounded-xl border px-3 py-1.5 text-xs font-semibold cursor-pointer max-w-full min-h-[44px] [overflow-wrap:anywhere] transition ${
                showGlossary
                  ? 'bg-[var(--accent-soft)] border-[var(--accent)]/50 text-[var(--accent)]'
                  : 'bg-[var(--bg-surface)] border-[var(--border-subtle)] text-[var(--text-primary)] hover:border-[var(--accent)]/40'
              }`}
            >
              <Users className="w-3.5 h-3.5" aria-hidden="true" />
              Character Glossary
            </button>
          )}
        </div>

        {!loading && !error && items.length > 0 && (
          <LibraryControlsBar
            controls={controls}
            onChange={updateControls}
            defaultSortLabel={meta.defaultSortLabel}
          />
        )}
      </header>

      {type === 'series' && showGlossary && (
        <SeriesCharacterGlossary
          seriesName={name}
          cachedNotes={seriesNotes}
          onNotesChanged={onSeriesNotesChanged}
        />
      )}

      {type === 'series' &&
        !loading &&
        !error &&
        onGrabSeries &&
        (missingBooks.length > 0 || activeGrabCount > 0) && (
          <div className="flex flex-wrap items-center justify-between gap-2.5 rounded-2xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] px-4 py-3">
            <div className="flex flex-wrap items-center gap-2">
              {effectiveSelectedIds.length > 0 && (
                <>
                  <button
                    type="button"
                    disabled={submittingGrab}
                    onClick={() => void triggerSeriesGrab(effectiveSelectedIds)}
                    className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--accent)] text-[var(--accent-contrast)] px-3.5 py-2 text-xs font-bold shadow cursor-pointer hover:opacity-90 disabled:opacity-50"
                  >
                    <Download className="w-3.5 h-3.5" aria-hidden="true" />
                    Grab Selected ({effectiveSelectedIds.length})
                  </button>
                  <button
                    type="button"
                    disabled={submittingGrab}
                    onClick={() => setSelectedIds(new Set())}
                    className="rounded-xl bg-[var(--bg-surface-elevated)] border border-[var(--border-subtle)] px-3 py-2 text-xs font-semibold text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer disabled:opacity-50"
                  >
                    Clear
                  </button>
                </>
              )}
              {missingBooks.length > 0 && (
                <button
                  type="button"
                  disabled={submittingGrab}
                  onClick={() => void triggerSeriesGrab()}
                  className={`inline-flex items-center gap-1.5 rounded-xl px-3.5 py-2 text-xs font-bold cursor-pointer transition disabled:opacity-50 ${
                    effectiveSelectedIds.length > 0
                      ? 'bg-[var(--bg-surface-elevated)] border border-[var(--border-subtle)] text-[var(--text-primary)] hover:border-[var(--accent)]/40'
                      : 'bg-[var(--accent)] text-[var(--accent-contrast)] shadow hover:opacity-90'
                  }`}
                >
                  <Download className="w-3.5 h-3.5" aria-hidden="true" />
                  Grab All Missing ({missingBooks.length})
                </button>
              )}
            </div>
            {activeGrabCount > 0 && (
              <span className="text-xs font-medium text-[var(--accent)]">
                Grabbing {activeGrabCount}{' '}
                {activeGrabCount === 1 ? 'book' : 'books'} in queue…
              </span>
            )}
          </div>
        )}

      {loading ? (
        <div className="flex justify-center py-16">
          <Loader2 className="w-7 h-7 animate-spin text-[var(--accent)]" />
        </div>
      ) : error ? (
        <div className="rounded-2xl bg-[var(--bg-surface)] border border-red-500/30 p-6 text-center text-sm text-red-400">
          {error}
        </div>
      ) : items.length === 0 ? (
        <div className="rounded-2xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] p-8 text-center text-sm text-[var(--text-secondary)]">
          No catalog books found for {name}.
        </div>
      ) : displayedItems.length === 0 ? (
        <div className="rounded-2xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] p-8 text-center space-y-2">
          <p className="text-sm text-[var(--text-secondary)]">
            No books match this filter in {name}.
          </p>
          <button
            type="button"
            onClick={() =>
              updateControls({ ...controls, statusFilter: 'all' })
            }
            className="rounded-xl bg-[var(--bg-surface-elevated)] border border-[var(--border-subtle)] px-3 py-1.5 text-xs font-semibold text-[var(--accent)] hover:opacity-80 cursor-pointer"
          >
            Show All
          </button>
        </div>
      ) : (
        <div
          data-testid="collection-books-container"
          data-layout={controls.layout}
          className={
            controls.layout === 'grid'
              ? 'grid grid-cols-[repeat(auto-fit,minmax(min(8rem,100%),1fr))] sm:grid-cols-3 md:grid-cols-4 gap-4'
              : 'space-y-2.5'
          }
        >
          {displayedItems.map((book) => {
            const grab = type === 'series' ? grabsByBookId?.get(book.id) : undefined;
            const selectable = isBookSelectable(book);
            const isSelected = selectable && selectedIds.has(book.id);
            const upcomingDate =
              type === 'series' && !book.inLibrary && !book.libraryItemId
                ? upcomingReleaseDate(book, today)
                : null;

            const grabSection = (
              <>
                {grab && (
                  <div className="space-y-1.5 pt-0.5">
                    <div className="flex items-center justify-between gap-2">
                      <GrabStatusPill grab={grab} />
                      {grab.status === 'ready' &&
                        grab.libraryItemId &&
                        onPlayLibraryItem && (
                          <button
                            type="button"
                            onClick={() => onPlayLibraryItem(grab.libraryItemId!)}
                            aria-label={`Play ${book.title}`}
                            className="inline-flex items-center gap-1 rounded-lg bg-[var(--accent)] text-[var(--accent-contrast)] px-2 py-0.5 text-[11px] font-bold cursor-pointer hover:opacity-90"
                          >
                            <Play className="w-3 h-3 fill-current" />
                            Play
                          </button>
                        )}
                    </div>
                    {isGrabInProgress(grab) && <GrabProgressBar grab={grab} />}
                  </div>
                )}
                {!grab && upcomingDate && (
                  <p className="text-[11px] font-medium text-[var(--text-muted)]">
                    Upcoming · {upcomingDate}
                  </p>
                )}
              </>
            );

            if (controls.layout === 'grid' || !onSelectBook) {
              return (
                <div key={book.id} className="relative space-y-2">
                  {selectable && (
                    <input
                      type="checkbox"
                      checked={isSelected}
                      onChange={() => toggleBookSelection(book.id)}
                      onClick={(e) => e.stopPropagation()}
                      aria-label={`Select ${book.title}`}
                      className="absolute top-2 right-2 z-10 w-5 h-5 rounded accent-[var(--accent)] cursor-pointer shadow"
                    />
                  )}
                  {renderCard(book)}
                  {grabSection}
                </div>
              );
            }

            const progressRatio = getCatalogBookProgressRatio(book);
            const durationSec =
              book.progress?.duration && book.progress.duration > 0
                ? book.progress.duration
                : (book.defaultEdition.minutes ?? 0) * 60;
            const remainingSec =
              durationSec > 0 && progressRatio > 0 && progressRatio < 1
                ? Math.max(0, durationSec * (1 - progressRatio))
                : 0;
            const downloaded = isCatalogBookDownloaded(book, downloadedIds);

            return (
              <div
                key={book.id}
                className="rounded-2xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] p-3 space-y-2"
              >
                <div className="flex items-center gap-3">
                  {selectable && (
                    <input
                      type="checkbox"
                      checked={isSelected}
                      onChange={() => toggleBookSelection(book.id)}
                      aria-label={`Select ${book.title}`}
                      className="w-4 h-4 rounded accent-[var(--accent)] cursor-pointer shrink-0"
                    />
                  )}
                  <button
                    type="button"
                    onClick={(event) => onSelectBook(book, event.currentTarget)}
                    className="flex items-center gap-3 min-w-0 flex-1 text-left cursor-pointer"
                  >
                    <img
                      src={book.coverUrl ?? '/icon.svg'}
                      alt=""
                      className="size-[56px] rounded-xl object-cover bg-[var(--bg-surface-elevated)] shrink-0"
                    />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <p className="text-sm font-semibold text-[var(--text-primary)] truncate">
                          {book.title}
                        </p>
                        {book.inLibrary && (
                          <CheckCircle2
                            className="w-3.5 h-3.5 text-emerald-500 shrink-0"
                            aria-label="In library"
                          />
                        )}
                      </div>
                      <p className="text-xs text-[var(--text-secondary)] truncate">
                        {book.authors.join(', ') || 'Unknown Author'}
                        {book.series[0]
                          ? ` · ${book.series[0].title}${book.series[0].seq ? ` #${book.series[0].seq}` : ''}`
                          : ''}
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
                            {book.progress?.isFinished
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
                </div>
                {grabSection}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
