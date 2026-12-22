import { discoveryFor } from '../standalone/access.js';
import type { FastifyInstance } from 'fastify';
import {
  parseCatalogSortOption,
  sortCatalogBooks,
  type BrowseCategory,
  type BrowseCategoryResponse,
  type BrowseFeed,
  type CatalogBook,
} from '@audiostream/shared';
import { publicCategoryBooks } from '../clients/audible-category.js';
import type { ListenerLibrary } from '../clients/abs.js';
import type { SpokarrBook, SpokarrClient } from '../clients/spokarr.js';
import type { AppConfig } from '../config.js';
import { makeAuthGuard } from '../lib/auth-guard.js';
import {
  paginateItems,
  parsePaginationParams,
  TtlCache,
} from '../lib/pagination.js';
import { mergeAndAnnotateCatalog, toAbsMatchCandidates } from '../services/catalog.js';
import { groupCatalogBooks } from '../services/grouping.js';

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
  abs: ListenerLibrary,
  spokarr: SpokarrClient,
  config: AppConfig
): void {
  const local = config.mode === 'standalone';
  const library = { id: 'library', label: 'All books', query: '' };
  const requireAuth = makeAuthGuard(config);
  const publicCatalog = new TtlCache<SpokarrBook[]>(60 * 60_000);
  // An outage can make an owned recording look unowned. Serve partial
  // results for this request, but recheck ownership on the next one.
  const categoryCache = new TtlCache<{ items: CatalogBook[]; complete: boolean }>(
    result => result.complete ? 15 * 60_000 : 0
  );

  app.get('/api/browse', { preHandler: requireAuth }, async (request) => {
    const token = request.session!.absToken;
    const [discoverRaw, absItems] = await Promise.all([
      discoveryFor(request, spokarr).discover().catch(() => []),
      abs.getLibraryItems(token).catch(() => []),
    ]);

    const absCandidates = toAbsMatchCandidates(absItems);

    const sections = discoverRaw
      .map((row) => ({
        id: row.id,
        title: row.title,
        items: groupCatalogBooks(row.items, absCandidates),
      }))
      .filter((row) => row.items.length > 0);

    if (local && absItems.length) {
      const items = mergeAndAnnotateCatalog([],absItems.slice(0,24).reverse(),await abs.getMeProgress(token));
      sections.unshift({ id: 'library', title: 'Your library', items: items.slice(0,24) });
    }
    const feed: BrowseFeed = {
      categories: local ? [library,...BROWSE_CATEGORIES] : BROWSE_CATEGORIES,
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
      const category = request.params.categoryId === library.id ? library : BROWSE_CATEGORIES.find(
        (c) => c.id === request.params.categoryId
      );
      if (!category) {
        return reply.code(404).send({ error: 'Category not found' });
      }

      const token = request.session!.absToken;
      const pagination = parsePaginationParams(request.query);
      const sort = parseCatalogSortOption(request.query?.sort);
      if (local || category.id === library.id) {
        const [raw, progress] = await Promise.all([
          category.id === library.id ? abs.getLibraryItems(token) : abs.searchLibrary(token, category.query),
          abs.getMeProgress(token),
        ]);
        const items = sortCatalogBooks(mergeAndAnnotateCatalog([],raw,progress),sort);
        return { category, ...paginateItems(items,pagination) };
      }
      const { items: allItems } = await categoryCache.getOrLoad(
        `${token}:${category.id}`,
        async () => {
          let complete = true;
          const missing = (): never[] => {
            complete = false;
            return [];
          };
          const [spokarrRaw, absSearchRaw, absLibraryRaw] = await Promise.all([
            spokarr
              .search('', 250, { genre: category.query, timeoutMs: 60_000 })
              .catch(() => publicCatalog.getOrLoad(category.id, () =>
                publicCategoryBooks(category.id, category.query)))
              .catch(() => {
                throw Object.assign(new Error('Catalog temporarily unavailable'), { statusCode: 503 });
              }),
            abs.searchLibrary(token, category.query).catch(missing),
            abs.getLibraryItems(token).catch(missing),
          ]);

          const absCandidates = toAbsMatchCandidates([
            ...absSearchRaw,
            ...absLibraryRaw,
          ]);

          return { items: groupCatalogBooks(spokarrRaw, absCandidates), complete };
        }
      );

      const sortedItems = sortCatalogBooks(allItems, sort);
      const page = paginateItems(sortedItems, pagination);
      const response: BrowseCategoryResponse = {
        category,
        ...page,
      };
      return response;
    }
  );
}
