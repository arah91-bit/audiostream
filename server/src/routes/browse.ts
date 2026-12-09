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
import type { SpokarrClient } from '../clients/spokarr.js';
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
    const [discoverRaw, absItems] = await Promise.all([
      spokarr.discover().catch(() => []),
      abs.getLibraryItems(token).catch(() => []),
    ]);

    const absCandidates = toAbsMatchCandidates(absItems);

    const sections = discoverRaw
      .map((row) => ({
        id: row.id,
        title: row.title,
        items: rank(correctShelfBooks(groupCatalogBooks(row.items, absCandidates), groupingCorrections)),
      }))
      .filter((row) => row.items.length > 0);

    if (!sections.length && absItems.length) {
      const items = rank(mergeDiscoverySearch(absItems.slice(0, 24), [], [], groupingCorrections));
      if (items.length) sections.push({ id: 'library', title: 'Your library', items });
    }

    const feed: BrowseFeed = {
      categories: BROWSE_CATEGORIES,
      sections,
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
