import type { FastifyInstance } from 'fastify';
import {
  parseCatalogSortOption,
  sortCatalogBooks,
  type BrowseCategory,
  type BrowseCategoryResponse,
  type BrowseFeed,
  type CatalogBook,
  type QualityProfile,
} from '@audiostream/shared';
import type { AbsClient } from '../clients/abs.js';
import type { SpokarrBook, SpokarrClient } from '../clients/spokarr.js';
import type { GroupingCorrectionStore } from '../db/grouping-correction-store.js';
import type { AppConfig } from '../config.js';
import { makeAuthGuard } from '../lib/auth-guard.js';
import {
  paginateItems,
  parsePaginationParams,
  TtlCache,
} from '../lib/pagination.js';
import {
  dedupeAbsItems,
  filterGenreCatalogInputs,
  mergeDiscoverySearch,
  toAbsMatchCandidates,
} from '../services/catalog.js';
import { correctShelfBooks } from '../services/discovery-grouping.js';
import { groupCatalogBooks } from '../services/grouping.js';
import { buildListeningProfile, relatedBookSections } from '../services/listening-profile.js';
import { rankBookEditions } from '../services/quality-ranking.js';

export const BROWSE_CATEGORIES: BrowseCategory[] = [
  { id: 'fantasy', label: 'Fantasy', query: 'fantasy' },
  { id: 'sci-fi', label: 'Sci-Fi', query: 'science fiction' },
  { id: 'litrpg', label: 'LitRPG', query: 'litrpg' },
  { id: 'mystery', label: 'Mystery & Thriller', query: 'mystery thriller' },
  { id: 'horror', label: 'Horror', query: 'horror' },
  { id: 'romance', label: 'Romance', query: 'romance' },
  { id: 'non-fiction', label: 'Non-Fiction', query: 'nonfiction' },
  { id: 'history', label: 'History', query: 'history' },
  { id: 'graphic-audio', label: 'GraphicAudio', query: 'GraphicAudio' },
  { id: 'classics', label: 'Classics', query: 'classics' },
];

export function registerBrowseRoutes(
  app: FastifyInstance,
  abs: AbsClient,
  spokarr: SpokarrClient,
  config: AppConfig,
  activeQualityProfile?: () => QualityProfile,
  groupingCorrections?: GroupingCorrectionStore,
): void {
  const requireAuth = makeAuthGuard(config);
  const rank = (items: CatalogBook[]) => {
    const profile = activeQualityProfile?.();
    return profile ? items.map((book) => rankBookEditions(book, profile)) : items;
  };
  const categoryCache = new TtlCache<CatalogBook[]>();

  app.get('/api/browse', { preHandler: requireAuth }, async (request) => {
    const token = request.session!.absToken;
    const [discoverRaw, absItems, seconds, progress] = await Promise.all([
      spokarr.discover().catch(() => []),
      abs.getLibraryItems(token).catch(() => []),
      Promise.resolve().then(() => abs.getListeningSeconds(token)).catch(() => new Map()),
      Promise.resolve().then(() => abs.getMeProgress(token)).catch(() => new Map()),
    ]);

    const absCandidates = toAbsMatchCandidates(absItems);

    // Group once across the feed so later shelves can contribute Editions.
    const recordings = new Map<string, SpokarrBook>();
    const firstShelf = new Map<string, number>();
    discoverRaw.forEach((row, index) => {
      for (const recording of row.items) {
        if (recordings.has(recording.asin)) continue;
        recordings.set(recording.asin, recording);
        firstShelf.set(recording.asin, index);
      }
    });
    const grouped = groupCatalogBooks([...recordings.values()], absCandidates);
    const books = rank(correctShelfBooks(grouped, groupingCorrections));
    const rows = discoverRaw.map(({ id, title }) => ({
      id, title, kind: 'discovery' as const, items: [] as CatalogBook[],
    }));
    for (const book of books.slice(0, 60)) {
      const index = Math.min(...book.editions.flatMap(edition =>
        edition.asins.map(asin => firstShelf.get(asin)!)));
      rows[index].items.push(book);
    }
    const sections = rows.filter(row => row.items.length > 0);

    if (!sections.length && absItems.length) {
      const items = rank(mergeDiscoverySearch(absItems.slice(0, 24), [], [], groupingCorrections));
      if (items.length) sections.push({ kind: 'discovery', id: 'library', title: 'Your library', items });
    }

    const profile = buildListeningProfile(absItems, seconds, progress);
    const related = await relatedBookSections(profile, absItems, spokarr, groupingCorrections).catch(() => []);
    const seen = new Set(profile.excludedIds);
    const selected = (profile.interests.length ? related : sections).map(section => {
      const items = section.items.filter(book => {
        if (seen.has(book.id) || (book.libraryItemId && seen.has(`abs::${book.libraryItemId}`))) return false;
        seen.add(book.id);
        return true;
      });
      return { ...section, items: rank(items) };
    });
    let remaining = 60;
    const feed: BrowseFeed = {
      categories: BROWSE_CATEGORIES,
      sections: selected.flatMap(section => {
        const items = section.items.slice(0, remaining);
        remaining -= items.length;
        return items.length ? [{ ...section, items }] : [];
      }),
    };
    return feed;
  });

  app.get<{
    Params: { categoryId: string };
    Querystring: { offset?: string; limit?: string; sort?: string };
  }>(
    '/api/browse/categories/:categoryId',
    { preHandler: requireAuth },
    async (request, reply) => {
      const category = BROWSE_CATEGORIES.find(
        (c) => c.id === request.params.categoryId
      );
      if (!category) {
        return reply.code(404).send({ error: 'Category not found' });
      }

      const token = request.session!.absToken;
      const pagination = parsePaginationParams(request.query);
      const sort = parseCatalogSortOption(request.query?.sort);
      const allItems = await categoryCache.getOrLoad(
        `${token}:${category.id}`,
        async () => {
          const [spokarrRaw, absSearchRaw, absLibraryRaw] = await Promise.all([
            spokarr
              .search('', 250, { genre: category.query, continueGenre: true })
              .catch(() => []),
            abs.searchLibrary(token, category.query).catch(() => []),
            abs.getLibraryItems(token).catch(() => []),
          ]);

          const absItems = dedupeAbsItems([...absSearchRaw, ...absLibraryRaw]);
          if (!spokarrRaw.length) {
            const byGenre = [category.query, category.label].flatMap((genre) =>
              filterGenreCatalogInputs(genre, [], absItems).abs
            );
            return mergeDiscoverySearch(dedupeAbsItems(byGenre), []);
          }

          const absCandidates = toAbsMatchCandidates(absItems);

          return groupCatalogBooks(spokarrRaw, absCandidates);
        }
      );

      const sortedItems = sortCatalogBooks(rank(correctShelfBooks(allItems, groupingCorrections)), sort);
      const page = paginateItems(sortedItems, pagination);
      const response: BrowseCategoryResponse = {
        category,
        ...page,
      };
      return response;
    }
  );
}
