import { useEffect, useId, useMemo, useState, type ReactNode } from 'react';
import {
  ArrowLeft,
  BookOpen,
  Building2,
  Loader2,
  Mic,
  Tag,
  User,
  Users,
} from 'lucide-react';
import {
  sortCatalogBooks,
  type CatalogBook,
  type CatalogCollectionType,
  type CatalogSortOption,
  type SeriesCharacterNote,
} from '@audiostream/shared';
import { SeriesCharacterGlossary } from './SeriesCharacterGlossary';

interface Props {
  type: CatalogCollectionType;
  name: string;
  items: CatalogBook[];
  loading: boolean;
  error: string | null;
  onBack: () => void;
  renderCard: (book: CatalogBook) => ReactNode;
  seriesNotes?: SeriesCharacterNote[];
  onSeriesNotesChanged?: (seriesName: string, notes: SeriesCharacterNote[]) => void;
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
  renderCard,
  seriesNotes,
  onSeriesNotesChanged,
}: Props) {
  const [sort, setSort] = useState<CatalogSortOption>('featured');
  const [showGlossary, setShowGlossary] = useState(false);
  const sortSelectId = useId();
  const meta = COLLECTION_META[type];

  useEffect(() => {
    setSort('featured');
    setShowGlossary(false);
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

          {type === 'series' && (
            <button
              type="button"
              aria-expanded={showGlossary}
              onClick={() => setShowGlossary((open) => !open)}
              className={`inline-flex items-center gap-1.5 rounded-xl border px-3 py-1.5 text-xs font-semibold cursor-pointer shrink-0 transition ${
                showGlossary
                  ? 'bg-[var(--accent-soft)] border-[var(--accent)]/50 text-[var(--accent)]'
                  : 'bg-[var(--bg-surface)] border-[var(--border-subtle)] text-[var(--text-primary)] hover:border-[var(--accent)]/40'
              }`}
            >
              <Users className="w-3.5 h-3.5" aria-hidden="true" />
              Character Glossary
            </button>
          )}

          {!loading && !error && items.length > 1 && (
            <div className="flex items-center gap-2 shrink-0">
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
                onChange={(e) => setSort(e.target.value as CatalogSortOption)}
                className="rounded-xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] px-3 py-1.5 text-xs font-semibold text-[var(--text-primary)] focus:outline-none focus:border-[var(--accent)] cursor-pointer"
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

      {type === 'series' && showGlossary && (
        <SeriesCharacterGlossary
          seriesName={name}
          cachedNotes={seriesNotes}
          onNotesChanged={onSeriesNotesChanged}
        />
      )}

      {loading ? (
        <div className="flex justify-center py-16">
          <Loader2 className="w-7 h-7 animate-spin text-[var(--accent)]" />
        </div>
      ) : error ? (
        <div className="rounded-2xl bg-[var(--bg-surface)] border border-red-500/30 p-6 text-center text-sm text-red-400">
          {error}
        </div>
      ) : sortedItems.length === 0 ? (
        <div className="rounded-2xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] p-8 text-center text-sm text-[var(--text-secondary)]">
          No catalog books found for {name}.
        </div>
      ) : (
        <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-4">
          {sortedItems.map((book) => (
            <div key={book.id}>{renderCard(book)}</div>
          ))}
        </div>
      )}
    </div>
  );
}
