import { useEffect, useId, useMemo, useRef } from 'react';
import { Loader2, Search, X } from 'lucide-react';
import {
  sortCatalogBooks,
  type BrowseCategory,
  type BrowseFeed,
  type CatalogBook,
  type CatalogSortOption,
  type SavedBook,
} from '@audiostream/shared';
import { MissingRecordingRequest } from './MissingRecordingRequest';
import { CatalogCard } from './CatalogCard';

interface BrowseViewProps {
  query: string;
  onQueryChange: (q: string) => void;
  onRecordingRequested?: (item: SavedBook) => void;
  sort?: CatalogSortOption;
  onSortChange?: (sort: CatalogSortOption) => void;
  searchResults: CatalogBook[] | null;
  searching: boolean;
  searchHasMore?: boolean;
  searchNextOffset?: number;
  loadingMoreSearch?: boolean;
  onLoadMoreSearch?: () => void;
  browseFeed: BrowseFeed | null;
  loadingBrowse: boolean;
  activeCategory: BrowseCategory | null;
  categoryResults: CatalogBook[] | null;
  loadingCategory: boolean;
  categoryHasMore?: boolean;
  categoryNextOffset?: number;
  loadingMoreCategory?: boolean;
  onLoadMoreCategory?: () => void;
  onSelectCategory: (category: BrowseCategory | null) => void;
  onSelectBook: (book: CatalogBook, launcher: HTMLButtonElement) => void;
  onSelectAuthor: (author: string) => void;
  onSelectSeries: (seriesTitle: string) => void;
}

/**
 * Catalog-first Browse tab with top search bar, genre/category chips, sort controls, and discover sections.
 */
export function BrowseView({
  query,
  onQueryChange,
  onRecordingRequested,
  sort = 'featured',
  onSortChange,
  searchResults,
  searching,
  searchHasMore = false,
  searchNextOffset = 0,
  loadingMoreSearch = false,
  onLoadMoreSearch,
  browseFeed,
  loadingBrowse,
  activeCategory,
  categoryResults,
  loadingCategory,
  categoryHasMore = false,
  categoryNextOffset = 0,
  loadingMoreCategory = false,
  onLoadMoreCategory,
  onSelectCategory,
  onSelectBook,
  onSelectAuthor,
  onSelectSeries,
}: BrowseViewProps) {
  const categories = browseFeed?.categories ?? [];
  const sections = browseFeed?.sections ?? [];
  const searchInputId = useId();

  return (
    <div className="space-y-5">
      <h1 className="text-2xl font-bold tracking-tight text-[var(--text-primary)]">
        Browse
      </h1>

      <search>
        <div className="relative">
          <label htmlFor={searchInputId} className="sr-only">
            Search audiobooks
          </label>
          <Search
            aria-hidden="true"
            className="w-4 h-4 text-[var(--text-secondary)] absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none"
          />
          <input
            id={searchInputId}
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
              <X className="w-4 h-4" aria-hidden="true" />
            </button>
          )}
        </div>
      </search>

      {categories.length > 0 && (
        <section>
          <h2 className="text-sm font-semibold mb-2">Genres</h2>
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
        </section>
      )}

      {!query.trim() && !activeCategory && (
        <h2 className="text-xl font-bold">For You</h2>
      )}

      {query.trim() && searchResults !== null && !searching && onRecordingRequested && (
        <MissingRecordingRequest key={query} query={query} onSaved={onRecordingRequested} />
      )}

      {searchResults !== null ? (
        <CatalogGridSection
          key={JSON.stringify([query.trim(), sort])}
          pageOffset={searchNextOffset}
          heading={searching ? 'Searching…' : `Results (${searchResults.length})`}
          loading={searching && searchResults.length === 0}
          emptyMessage={`No audiobooks found for "${query}".`}
          items={searchResults}
          sort={sort}
          onSortChange={onSortChange}
          hasMore={searchHasMore}
          loadingMore={loadingMoreSearch}
          onLoadMore={onLoadMoreSearch}
          onSelectBook={onSelectBook}
          onSelectAuthor={onSelectAuthor}
          onSelectSeries={onSelectSeries}
        />
      ) : activeCategory ? (
        <CatalogGridSection
          key={JSON.stringify([activeCategory.id, sort])}
          pageOffset={categoryNextOffset}
          heading={
            loadingCategory
              ? `${activeCategory.label}…`
              : `${activeCategory.label} (${categoryResults?.length ?? 0})`
          }
          loading={loadingCategory && !categoryResults}
          emptyMessage={`No audiobooks found in ${activeCategory.label}.`}
          items={categoryResults ?? []}
          sort={sort}
          onSortChange={onSortChange}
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
          {sections.length === 0 && (
            <p className="text-sm text-[var(--text-secondary)]">No discovery picks available yet.</p>
          )}
          {sections.map((section) => (
            <section key={section.id}>
              <header className="mb-3">
                {section.kind === 'discovery' && (
                  <p className="text-xs font-medium text-[var(--text-secondary)]">Discovery picks</p>
                )}
                <h3 className="text-lg font-bold text-[var(--text-primary)]">{section.title}</h3>
                {section.reason && (
                  <p className="mt-0.5 text-sm text-[var(--text-secondary)]">{section.reason}</p>
                )}
              </header>
              <div className="flex gap-3.5 overflow-x-auto no-scrollbar pb-2">
                {section.items.map((book) => (
                  <div key={book.id} className="w-36 sm:w-40 shrink-0">
                    <CatalogCard
                      book={book}
                      onClick={(event) => onSelectBook(book, event.currentTarget)}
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
  sort = 'featured',
  onSortChange,
  hasMore = false,
  pageOffset,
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
  sort?: CatalogSortOption;
  onSortChange?: (sort: CatalogSortOption) => void;
  hasMore?: boolean;
  pageOffset: number;
  loadingMore?: boolean;
  onLoadMore?: () => void;
  onClear?: () => void;
  onSelectBook: (book: CatalogBook, launcher: HTMLButtonElement) => void;
  onSelectAuthor: (author: string) => void;
  onSelectSeries: (seriesTitle: string) => void;
}) {
  const lastRequestedOffset = useRef<number | undefined>(undefined);
  const sentinelRef = useRef<HTMLDivElement | null>(null);
  const sortSelectId = useId();
  const displayItems = useMemo(
    () => sortCatalogBooks(items, sort),
    [items, sort]
  );

  useEffect(() => {
    if (!hasMore || loadingMore || !onLoadMore) return;
    const el = sentinelRef.current;
    if (!el) return;

    const viewport = window.visualViewport;
    const check = () => {
      const { top, bottom } = el.getBoundingClientRect();
      const visibleTop = viewport?.offsetTop ?? 0;
      const visibleBottom = visibleTop + (viewport?.height ?? window.innerHeight);
      if (top > visibleBottom + 200 || bottom < visibleTop) {
        lastRequestedOffset.current = undefined;
      } else if (lastRequestedOffset.current !== pageOffset) {
        lastRequestedOffset.current = pageOffset;
        onLoadMore();
      }
    };
    const observer = typeof IntersectionObserver === 'undefined'
      ? null
      : new IntersectionObserver(check, { rootMargin: '200px 0px' });
    observer?.observe(el);
    window.addEventListener('scroll', check, { capture: true, passive: true });
    window.addEventListener('resize', check);
    viewport?.addEventListener('resize', check);
    viewport?.addEventListener('scroll', check);
    const initialCheck = window.requestAnimationFrame(check);

    return () => {
      observer?.disconnect();
      window.cancelAnimationFrame(initialCheck);
      window.removeEventListener('scroll', check, true);
      window.removeEventListener('resize', check);
      viewport?.removeEventListener('resize', check);
      viewport?.removeEventListener('scroll', check);
    };
  }, [hasMore, loadingMore, onLoadMore, pageOffset, displayItems.length]);

  return (
    <section>
      <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
        <h2 className="text-base font-bold text-[var(--text-primary)]">
          {heading}
        </h2>
        <div className="flex items-center gap-3 ml-auto">
          {onSortChange && (
            <div className="flex items-center gap-2">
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
                onChange={(e) =>
                  onSortChange(e.target.value as CatalogSortOption)
                }
                className="rounded-xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] px-2.5 py-1.5 text-xs font-semibold text-[var(--text-primary)] focus:outline-none focus:border-[var(--accent)] cursor-pointer"
              >
                <option value="featured">Featured</option>
                <option value="rating-desc">Average Rating</option>
                <option value="length-desc">Length: Longest</option>
                <option value="length-asc">Length: Shortest</option>
                <option value="release-desc">Newest Release</option>
                <option value="title-asc">Title: A–Z</option>
                <option value="in-library">In Library First</option>
              </select>
            </div>
          )}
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
      </div>

      {loading ? (
        <div className="flex justify-center py-12">
          <Loader2 className="w-6 h-6 animate-spin text-[var(--accent)]" />
        </div>
      ) : displayItems.length === 0 ? (
        <p className="text-sm text-[var(--text-secondary)] py-8 text-center">
          {emptyMessage}
        </p>
      ) : (
        <>
          <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-4">
            {displayItems.map((book) => (
              <CatalogCard
                key={book.id}
                book={book}
                onClick={(event) => onSelectBook(book, event.currentTarget)}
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
