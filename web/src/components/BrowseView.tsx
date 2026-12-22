import { CatalogRow, noFilters, recordingFor, type Filters } from './CatalogRow';
import { getEditionLibraryItemId } from '@audiostream/shared';
import { PageTitle } from './Brand';
import { useId, useMemo, useRef } from 'react';
import { Loader2, Search, X } from 'lucide-react';
import {
  sortCatalogBooks,
  type BrowseCategory,
  type BrowseFeed,
  type CatalogBook,
  type CatalogSortOption,
} from '@audiostream/shared';
import { CatalogPageTrigger } from './CatalogPageTrigger';
import { CatalogCard } from './CatalogCard';
import { ShelfStrip } from './ShelfStrip';

interface BrowseViewProps {
  filters?: Filters;
  onFilters?: (filters: Filters) => void;
  allowCatalog?: boolean;
  localBooks?: CatalogBook[];
  status?: (id: string) => string;
  paired?: (book: CatalogBook) => boolean;
  query: string;
  onQueryChange: (q: string) => void;
  sort?: CatalogSortOption;
  onSortChange?: (sort: CatalogSortOption) => void;
  searchResults: CatalogBook[] | null;
  searchIssue: string | null;
  onRetrySearch: () => void;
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
  categoryFailed: boolean;
  onRetryCategory: () => void;
  categoryHasMore?: boolean;
  categoryNextOffset?: number;
  loadingMoreCategory?: boolean;
  onLoadMoreCategory?: () => void;
  onSelectCategory: (category: BrowseCategory | null) => void;
  onSelectBook: (book: CatalogBook) => void;
  onSelectAuthor: (author: string) => void;
  onSelectSeries: (seriesTitle: string) => void;
}

/**
 * Catalog-first Browse tab with top search bar, genre/category chips, sort controls, and discover sections.
 */
export function BrowseView({
  filters = noFilters, onFilters, allowCatalog = true, localBooks = [], status, paired,
  query,
  onQueryChange,
  sort = 'featured',
  onSortChange,
  searchResults: matches,
  searchIssue,
  onRetrySearch,
  searching,
  searchHasMore = false,
  searchNextOffset = 0,
  loadingMoreSearch = false,
  onLoadMoreSearch,
  browseFeed,
  loadingBrowse,
  activeCategory,
  categoryResults: categoryBooks,
  loadingCategory,
  categoryFailed,
  onRetryCategory,
  categoryHasMore = false,
  categoryNextOffset = 0,
  loadingMoreCategory = false,
  onLoadMoreCategory,
  onSelectCategory,
  onSelectBook,
  onSelectAuthor,
  onSelectSeries,
}: BrowseViewProps) {
  const library = browseFeed?.categories?.find(category => category.id === 'library') ?? {id:'library',label:'All books',query:''};
  const categories = browseFeed?.categories?.filter(category => category.id !== 'library') ?? [];
  const local = new Set(localBooks.map(book => book.libraryItemId ?? ''));
  function filter(books: CatalogBook[]) {
    return books.flatMap(book => {
      if (!filters.device && query.trim() && activeCategory && activeCategory.id !== 'library' &&
          !book.genres?.some(genre => genre.toLowerCase().includes(activeCategory.label.toLowerCase())) &&
          !categoryBooks?.some(candidate => candidate.id === book.id)) return [];
      // Each device row already represents a specific copy. Never substitute a different recording.
      const edition = recordingFor(book, filters, filters.device ? new Set([book.libraryItemId ?? '']) : local);
      return edition ? [{...book, defaultEdition: edition}] : [];
    });
  }
  const localMatches = localBooks.filter(book => [book.title,...book.authors,...book.series.map(s => s.title),
    ...book.defaultEdition.narrators].join(' ').toLowerCase().includes(query.trim().toLowerCase()));
  const searchResults = filters.device ? filter(localMatches) : matches && filter(matches);
  const categoryResults = categoryBooks && filter(categoryBooks);
  if (filters.device) { searching = false; searchIssue = null; searchHasMore = false; }
  function update(changes: Partial<Filters>) {
    const next = { ...filters, ...changes };
    onFilters?.(next);
    if (!query.trim() && !activeCategory && !next.device) onSelectCategory(library);
  }
  const sections = browseFeed?.sections ?? [];
  const searchInputId = useId();
  const input = useRef<HTMLInputElement>(null);
  const resultCount = searchResults?.length ?? 0;
  const settled = Boolean(query.trim()) && searchResults !== null && !searching;
  const reportCount = !searchIssue || resultCount > 0;

  return (
    <div className="space-y-5">
      <PageTitle>Browse</PageTitle>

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
            ref={input}
            id={searchInputId}
            type="search"
            value={query}
            onChange={(e) => onQueryChange(e.target.value)}
            placeholder="Search any audiobook…"
            className="catalog-query w-full min-h-12 rounded-2xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] pl-10 pr-14 py-3 text-base text-[var(--text-primary)] placeholder-[var(--text-muted)] focus:outline-none focus:border-[var(--accent)]"
          />
          {query && (
            <button
              type="button"
              onClick={() => {
                onQueryChange('');
                input.current?.focus();
              }}
              className="absolute right-0 grid size-12 place-items-center rounded-2xl top-1/2 -translate-y-1/2 text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer"
              aria-label="Clear search"
            >
              <X className="w-4 h-4" aria-hidden="true" />
            </button>
          )}
        </div>
      </search>

      {onFilters && <div className="space-y-2">
        <div className="filter-bar" role="group" aria-label="Library scope">
          <button type="button" aria-pressed={filters.scope === 'library'} onClick={() => {
            onFilters({...filters, scope:'library'}); onSelectCategory(library);
          }}>Your library</button>
          {allowCatalog && <button type="button" aria-pressed={filters.scope === 'all'} onClick={() => {
            onFilters({...filters, scope:'all'}); onSelectCategory(null);
          }}>Full catalog</button>}
          <button type="button" aria-pressed={filters.device} onClick={() => update({device: !filters.device})}>On this device</button>
          <select aria-label="Listening progress" value={filters.progress} onChange={e => update({progress:e.target.value})}>
            <option value="">All progress</option>
            {['In progress','Unstarted','Finished'].map(choice => <option key={choice}>{choice}</option>)}
          </select>
        </div>
        <details className="filter-bar">
          <summary>More filters{(filters.series || filters.length || filters.narrator) && ' · Active'}</summary>
          <div className="filter-bar mt-2">
            <input placeholder="Narrator" aria-label="Narrator" value={filters.narrator} onChange={e => update({narrator:e.target.value})} />
            <input placeholder="Series" aria-label="Series" value={filters.series} onChange={e => update({series:e.target.value})} />
            <select aria-label="Length" value={filters.length} onChange={e => update({length:e.target.value})}>
              <option value="">Any length</option>
              {['Under 5 hours','5–10 hours','Over 10 hours'].map(choice => <option key={choice}>{choice}</option>)}
            </select>
            <button type="button" onClick={() => {onFilters(noFilters); onSelectCategory(null);}}>Clear filters</button>
          </div>
        </details>
      </div>}
      {categories.length > 0 && !filters.device && (!query.trim() || (activeCategory && activeCategory.id !== 'library')) && (
        <section>
          <ShelfStrip title="Genres" categories heading={<h2 className="text-sm font-semibold">Genres</h2>}>
            {categories.map((cat) => {
              const isActive = activeCategory?.id === cat.id;
              return (
                <button
                  key={cat.id}
                  type="button"
                  aria-pressed={isActive}
                  onClick={() => {
                    onSelectCategory(isActive ? null : cat);
                  }}
                  className={`genre-chip shrink-0 min-h-10 rounded-full px-3.5 py-1.5 text-xs font-semibold border transition cursor-pointer ${
                    isActive
                      ? 'bg-[var(--accent)] border-[var(--accent)] text-[var(--accent-contrast)]'
                      : 'bg-[var(--bg-surface)] border-[var(--border-subtle)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  {cat.label}
                </button>
              );
            })}
          </ShelfStrip>
        </section>
      )}

      <div className={settled && searchIssue ? 'flex flex-wrap items-center justify-between gap-3 rounded-xl bg-[var(--bg-surface)] px-4 py-2 text-sm' : 'sr-only'}>
        <p role="status" aria-atomic="true">
          {settled && reportCount && (
            <span className="sr-only">{resultCount} {resultCount === 1 ? 'result' : 'results'} for {query.trim()}. </span>
          )}
          {settled && searchIssue}
        </p>
        {settled && searchIssue && (
          <button type="button" className="min-h-12 px-2 font-semibold text-[var(--accent)] underline" onClick={onRetrySearch}>
            Retry search
          </button>
        )}
      </div>

      {settled && !reportCount ? null : searchResults !== null ? (
        <CatalogGridSection status={status} paired={paired}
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
      ) : activeCategory && categoryFailed ? (
        <div>
          <p role="alert">Couldn’t load {activeCategory.label} audiobooks.</p>
          <button type="button" className="text-[var(--accent)]" onClick={onRetryCategory}>Retry</button>
        </div>
      ) : activeCategory ? (
        <CatalogGridSection status={status} paired={paired}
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
          onClear={() => { onSelectCategory(null); onFilters?.(noFilters); }}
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
              <ShelfStrip title={section.title} heading={
                <h2 className="text-lg font-bold text-[var(--text-primary)]">
                  {section.title}
                </h2>
              }>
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
              </ShelfStrip>
            </section>
          ))}
        </div>
      )}
    </div>
  );
}

function CatalogGridSection({
  status, paired,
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
  status?: (id: string) => string;
  paired?: (book: CatalogBook) => boolean;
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
  onSelectBook: (book: CatalogBook) => void;
  onSelectAuthor: (author: string) => void;
  onSelectSeries: (seriesTitle: string) => void;
}) {
  const sortSelectId = useId();
  const displayItems = useMemo(
    () => sortCatalogBooks(items, sort),
    [items, sort]
  );

  return (
    <section>
      <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
        <h2 className="text-base font-bold text-[var(--text-primary)]">
          {heading}
        </h2>
        <div className="flex flex-wrap items-center gap-3 ml-auto max-w-full">
          {onSortChange && (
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
                onChange={(e) =>
                  onSortChange(e.target.value as CatalogSortOption)
                }
                className="min-w-0 min-h-11 rounded-xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] px-2.5 py-1.5 text-xs font-semibold text-[var(--text-primary)] focus:outline-none focus:border-[var(--accent)] cursor-pointer"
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
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-x-6">
            {displayItems.map((book) => (
              <CatalogRow
                status={status?.(getEditionLibraryItemId(book, book.defaultEdition) ?? '')}
                paired={paired?.(book)}
                key={book.id + ":" + book.defaultEdition.primaryAsin}
                book={book}
                onClick={() => onSelectBook(book)}
                onSelectAuthor={onSelectAuthor}
                onSelectSeries={onSelectSeries}
              />
            ))}
          </div>
        </>
      )}
      {hasMore && !loading && <CatalogPageTrigger pageOffset={pageOffset} loadingMore={loadingMore} onLoadMore={onLoadMore} />}
    </section>
  );
}
