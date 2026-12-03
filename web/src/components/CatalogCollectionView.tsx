import { useEffect, useMemo, useState, type ReactNode } from 'react';
import {
  ArrowLeft,
  BookOpen,
  Building2,
  CheckCircle2,
  Loader2,
  Mic,
  Tag,
  User,
} from 'lucide-react';
import {
  getCatalogBookProgressRatio,
  isCatalogBookDownloaded,
  matchesLibraryStatusFilter,
  sortLibraryItems,
  type CatalogBook,
  type CatalogCollectionType,
} from '@audiostream/shared';
import { formatDuration } from '../api';
import {
  DEFAULT_COLLECTION_VIEW_CONTROLS,
  readLibraryViewControls,
  writeLibraryViewControls,
  type LibraryViewControls,
} from '../libraryControls';
import { LibraryControlsBar } from './LibraryControlsBar';

interface Props {
  type: CatalogCollectionType;
  name: string;
  items: CatalogBook[];
  loading: boolean;
  error: string | null;
  downloadedIds?: ReadonlySet<string>;
  onBack: () => void;
  onSelectBook?: (book: CatalogBook) => void;
  renderCard: (book: CatalogBook) => ReactNode;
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
}: Props) {
  const controlKey = `collection:${type}`;
  const [controls, setControls] = useState<LibraryViewControls>(() =>
    readLibraryViewControls(controlKey, DEFAULT_COLLECTION_VIEW_CONTROLS)
  );
  const meta = COLLECTION_META[type];

  useEffect(() => {
    setControls(
      readLibraryViewControls(controlKey, DEFAULT_COLLECTION_VIEW_CONTROLS)
    );
  }, [controlKey]);

  function updateControls(next: LibraryViewControls) {
    setControls(next);
    writeLibraryViewControls(controlKey, next);
  }

  const displayedItems = useMemo(() => {
    const filtered = items.filter((book) =>
      matchesLibraryStatusFilter(book, controls.statusFilter, downloadedIds)
    );
    return sortLibraryItems(filtered, {
      sortBy: controls.sortBy,
      reversed: controls.sortReversed,
      getBook: (book) => book,
    });
  }, [items, controls, downloadedIds]);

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
          <div className="flex items-start gap-3 min-w-0 flex-1">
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
        </div>

        {!loading && !error && items.length > 0 && (
          <LibraryControlsBar
            controls={controls}
            onChange={updateControls}
            defaultSortLabel={meta.defaultSortLabel}
          />
        )}
      </header>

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
              ? 'grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-4'
              : 'space-y-2.5'
          }
        >
          {displayedItems.map((book) => {
            if (controls.layout === 'grid' || !onSelectBook) {
              return <div key={book.id}>{renderCard(book)}</div>;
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
              <button
                key={book.id}
                type="button"
                onClick={() => onSelectBook(book)}
                className="w-full flex items-center gap-3 rounded-2xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] p-3 text-left hover:border-[var(--accent)]/40 transition cursor-pointer"
              >
                <img
                  src={book.coverUrl ?? '/icon.svg'}
                  alt={book.title}
                  className="w-14 h-14 rounded-xl object-cover bg-[var(--bg-surface-elevated)] shrink-0"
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
            );
          })}
        </div>
      )}
    </div>
  );
}
