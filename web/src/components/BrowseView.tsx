import { useEffect, useRef } from 'react';
import { Loader2, Search, X } from 'lucide-react';
import type { BrowseCategory, BrowseFeed, CatalogBook } from '@audiostream/shared';
import { CatalogCard } from './CatalogCard';

interface BrowseViewProps {
  query: string;
  onQueryChange: (q: string) => void;
  searchResults: CatalogBook[] | null;
  searching: boolean;
  searchHasMore?: boolean;
  loadingMoreSearch?: boolean;
  onLoadMoreSearch?: () => void;
  browseFeed: BrowseFeed | null;
  loadingBrowse: boolean;
  activeCategory: BrowseCategory | null;
  categoryResults: CatalogBook[] | null;
  loadingCategory: boolean;
  categoryHasMore?: boolean;
  loadingMoreCategory?: boolean;
  onLoadMoreCategory?: () => void;
  onSelectCategory: (category: BrowseCategory | null) => void;
  onSelectBook: (book: CatalogBook) => void;
  onSelectAuthor: (author: string) => void;
  onSelectSeries: (seriesTitle: string) => void;
}

/**
 * Catalog-first Browse tab with top search bar, genre/category chips, and discover sections.
 */
export function BrowseView({
  query,
  onQueryChange,
  searchResults,
  searching,
  searchHasMore = false,
  loadingMoreSearch = false,
  onLoadMoreSearch,
  browseFeed,
  loadingBrowse,
  activeCategory,
  categoryResults,
  loadingCategory,
  categoryHasMore = false,
  loadingMoreCategory = false,
  onLoadMoreCategory,
  onSelectCategory,
  onSelectBook,
  onSelectAuthor,
  onSelectSeries,
}: BrowseViewProps) {
  const categories = browseFeed?.categories ?? [];
  const sections = browseFeed?.sections ?? [];

  return (
    <div className="space-y-5">
      <h1 className="text-2xl font-bold tracking-tight text-[var(--text-primary)]">
        Browse
      </h1>

      <div className="relative">
        <Search className="w-4 h-4 text-[var(--text-secondary)] absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
        <input
          type="search"
          value={query}
          onChange={(e) => onQueryChange(e.target.value)}
          placeholder="Search any audiobook…"
          className="w-full rounded-2xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] pl-10 pr-9 py-3 text-sm text-[var(--text-primary)] placeholder-[var(--text-muted)] focus:outline-none focus:border-[var(--accent)]"
        />
        {query && (
          <button
            type="button"
            onClick={() => onQueryChange('')}
            className="absolute right-3 top-1/2 -translate-y-1/2 text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer"
            aria-label="Clear search"
          >
            <X className="w-4 h-4" />
          </button>
        )}
      </div>

      {categories.length > 0 && (
        <div
          role="group"
          aria-label="Browse categories"
          className="flex gap-2 overflow-x-auto no-scrollbar pb-1"
        >
          {categories.map((cat) => {
            const isActive = activeCategory?.id === cat.id && !query.trim();
            return (
              <button
                key={cat.id}
                type="button"
                aria-pressed={isActive}
                onClick={() => {
                  if (query.trim()) onQueryChange('');
                  onSelectCategory(isActive ? null : cat);
                }}
                className={`shrink-0 rounded-full px-3.5 py-1.5 text-xs font-semibold border transition cursor-pointer ${
                  isActive
                    ? 'bg-[var(--accent)] border-[var(--accent)] text-[var(--accent-contrast)]'
                    : 'bg-[var(--bg-surface)] border-[var(--border-subtle)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                }`}
              >
                {cat.label}
              </button>
            );
          })}
        </div>
      )}

      {searchResults !== null ? (
        <CatalogGridSection
          heading={searching ? 'Searching…' : `Results (${searchResults.length})`}
          loading={searching && searchResults.length === 0}
          emptyMessage={`No audiobooks found for "${query}".`}
          items={searchResults}
          hasMore={searchHasMore}
          loadingMore={loadingMoreSearch}
          onLoadMore={onLoadMoreSearch}
          onSelectBook={onSelectBook}
          onSelectAuthor={onSelectAuthor}
          onSelectSeries={onSelectSeries}
        />
      ) : activeCategory ? (
        <CatalogGridSection
          heading={
            loadingCategory
              ? `${activeCategory.label}…`
              : `${activeCategory.label} (${categoryResults?.length ?? 0})`
          }
          loading={loadingCategory && !categoryResults}
          emptyMessage={`No audiobooks found in ${activeCategory.label}.`}
          items={categoryResults ?? []}
          hasMore={categoryHasMore}
          loadingMore={loadingMoreCategory}
          onLoadMore={onLoadMoreCategory}
          onClear={() => onSelectCategory(null)}
          onSelectBook={onSelectBook}
          onSelectAuthor={onSelectAuthor}
          onSelectSeries={onSelectSeries}
        />
      ) : loadingBrowse && sections.length === 0 ? (
        <div className="flex justify-center py-12">
          <Loader2 className="w-6 h-6 animate-spin text-[var(--accent)]" />
        </div>
      ) : (
        <div className="space-y-8">
          {sections.map((section) => (
            <section key={section.id}>
              <h2 className="text-lg font-bold text-[var(--text-primary)] mb-3">
                {section.title}
              </h2>
              <div className="flex gap-3.5 overflow-x-auto no-scrollbar pb-2">
                {section.items.map((book) => (
                  <div key={book.id} className="w-36 sm:w-40 shrink-0">
                    <CatalogCard
                      book={book}
                      onClick={() => onSelectBook(book)}
                      onSelectAuthor={onSelectAuthor}
                      onSelectSeries={onSelectSeries}
                    />
                  </div>
                ))}
              </div>
            </section>
          ))}
        </div>
      )}
    </div>
  );
}

function CatalogGridSection({
  heading,
  loading,
  emptyMessage,
  items,
  hasMore = false,
  loadingMore = false,
  onLoadMore,
  onClear,
  onSelectBook,
  onSelectAuthor,
  onSelectSeries,
}: {
  heading: string;
  loading: boolean;
  emptyMessage: string;
  items: CatalogBook[];
  hasMore?: boolean;
  loadingMore?: boolean;
  onLoadMore?: () => void;
  onClear?: () => void;
  onSelectBook: (book: CatalogBook) => void;
  onSelectAuthor: (author: string) => void;
  onSelectSeries: (seriesTitle: string) => void;
}) {
  const sentinelRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!hasMore || loadingMore || !onLoadMore) return;
    const el = sentinelRef.current;
    if (!el) return;

    let observer: IntersectionObserver | null = null;
    if (typeof IntersectionObserver !== 'undefined') {
      observer = new IntersectionObserver(
        (entries) => {
          if (entries.some((entry) => entry.isIntersecting)) {
            onLoadMore();
          }
        },
        { rootMargin: '200px 0px' }
      );
      observer.observe(el);
    }

    const handleScroll = () => {
      const rect = el.getBoundingClientRect();
      if (rect.top <= window.innerHeight + 200) {
        onLoadMore();
      }
    };
    window.addEventListener('scroll', handleScroll, { passive: true });

    return () => {
      observer?.disconnect();
      window.removeEventListener('scroll', handleScroll);
    };
  }, [hasMore, loadingMore, onLoadMore, items.length]);

  return (
    <section>
      <div className="flex items-center justify-between mb-4">
        <h2 className="text-base font-bold text-[var(--text-primary)]">
          {heading}
        </h2>
        {onClear && (
          <button
            type="button"
            onClick={onClear}
            className="text-xs font-medium text-[var(--accent)] hover:underline cursor-pointer"
          >
            All Categories
          </button>
        )}
      </div>

      {loading ? (
        <div className="flex justify-center py-12">
          <Loader2 className="w-6 h-6 animate-spin text-[var(--accent)]" />
        </div>
      ) : items.length === 0 ? (
        <p className="text-sm text-[var(--text-secondary)] py-8 text-center">
          {emptyMessage}
        </p>
      ) : (
        <>
          <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-4">
            {items.map((book) => (
              <CatalogCard
                key={book.id}
                book={book}
                onClick={() => onSelectBook(book)}
                onSelectAuthor={onSelectAuthor}
                onSelectSeries={onSelectSeries}
              />
            ))}
          </div>
          {hasMore && (
            <div ref={sentinelRef} className="py-6 flex justify-center">
              {loadingMore ? (
                <Loader2
                  className="w-5 h-5 animate-spin text-[var(--accent)]"
                  aria-label="Loading more"
                />
              ) : (
                <button
                  type="button"
                  onClick={onLoadMore}
                  className="rounded-xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] px-4 py-2 text-xs font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer"
                >
                  Load more
                </button>
              )}
            </div>
          )}
        </>
      )}
    </section>
  );
}
