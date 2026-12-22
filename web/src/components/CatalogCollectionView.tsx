import { upcomingRelease } from '../upcomingRelease';
import { getEditionLibraryItemId } from '@audiostream/shared';
import { CatalogPageTrigger } from './CatalogPageTrigger';
import { useEffect, useId, useMemo, useState, type ReactNode } from 'react';
import {
  ArrowLeft,
  BookOpen,
  Building2,
  Loader2,
  Mic,
  Tag,
  User,
} from 'lucide-react';
import {
  sortCatalogBooks,
  type CatalogBook,
  type CatalogCollectionType,
  type CatalogSortOption,
} from '@audiostream/shared';

interface Props {
  type: CatalogCollectionType;
  name: string;
  items: CatalogBook[];
  loading: boolean;
  error: string | null;
  onBack: () => void;
  onContinue?: (book: CatalogBook) => void;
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
  onBack,
  renderCard, onContinue,
}: Props) {
  const [sort, setSort] = useState<CatalogSortOption>('featured');
  const [visibleCount, setVisibleCount] = useState(24);
  const sortSelectId = useId();
  const meta = COLLECTION_META[type];
  const next = type === 'series' && items.find(book => !book.progress?.isFinished);
  const number = next && next.series.find(series => series.title === name)?.seq;

  useEffect(() => {
    setSort('featured');
  }, [type, name]);

  const sortedItems = useMemo(
    () => sortCatalogBooks(items, sort),
    [items, sort]
  );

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
          <div className="flex items-start gap-3 min-w-0 flex-[1_1_18rem]">
            <div className="w-10 h-10 rounded-2xl bg-[var(--accent-soft)] flex items-center justify-center shrink-0">
              <CollectionIcon type={type} />
            </div>
            <div className="min-w-0 flex-1">
              <p className="text-xs font-semibold text-[var(--accent)]">
                {meta.eyebrow}
              </p>
              <h1 className="text-[1.7rem] leading-tight listening-title [overflow-wrap:anywhere]">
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

          {!loading && !error && items.length > 1 && (
            <div className="flex items-center gap-2 max-w-full">
              <label
                htmlFor={sortSelectId}
                className="text-xs font-medium text-[var(--text-secondary)]"
              >
                Sort
              </label>
              <select
                id={sortSelectId}
                name="sort"
                value={sort}
                onChange={(e) => {
                  setSort(e.target.value as CatalogSortOption);
                  setVisibleCount(24);
                }}
                className="min-h-11 min-w-0 rounded-xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] px-3 py-1.5 text-xs font-semibold text-[var(--text-primary)] focus:outline-none focus:border-[var(--accent)] cursor-pointer"
              >
                <option value="featured">{meta.defaultSortLabel}</option>
                <option value="rating-desc">Average Rating</option>
                <option value="length-desc">Length: Longest</option>
                <option value="length-asc">Length: Shortest</option>
                <option value="release-desc">Newest Release</option>
                <option value="title-asc">Title: A–Z</option>
                <option value="in-library">In Library First</option>
              </select>
            </div>
          )}
        </div>
      </header>

      {!loading && !error && next && onContinue && <div className="space-y-2 rounded-xl bg-[var(--bg-surface)] p-4">
        <p className="font-semibold">Continue series{number && ' · Volume ' + number}</p>
        <p>{next.title}</p>
        <button type="button" className="brand-action min-h-11 rounded-full px-4" onClick={() => onContinue(next)}>
          {getEditionLibraryItemId(next, next.defaultEdition) ? next.progress?.currentTime ? 'Resume' : 'Play'
            : upcomingRelease(next.defaultEdition) ? 'View upcoming release' : 'View request options'}
        </button>
      </div>}
      {loading ? (
        <div className="flex justify-center py-16">
          <Loader2 className="w-7 h-7 animate-spin text-[var(--accent)]" />
        </div>
      ) : error ? (
        <div className="rounded-2xl bg-[var(--bg-surface)] border border-[var(--danger)]/30 p-6 text-center text-sm text-[var(--danger)]">
          {error}
        </div>
      ) : sortedItems.length === 0 ? (
        <div className="rounded-2xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] p-8 text-center text-sm text-[var(--text-secondary)]">
          No catalog books found for {name}.
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-1">
          {sortedItems.slice(0, visibleCount).map((book) => (
            <div key={book.id}>{renderCard(book)}</div>
          ))}
        </div>
      )}
      {!loading && !error && visibleCount < sortedItems.length && (
        <CatalogPageTrigger pageOffset={visibleCount} onLoadMore={() => setVisibleCount(visibleCount + 24)} />
      )}
    </div>
  );
}
