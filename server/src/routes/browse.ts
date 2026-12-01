import type { FastifyInstance } from 'fastify';
import type {
  BrowseCategory,
  BrowseCategoryResponse,
  BrowseFeed,
} from '@audiostream/shared';
import type { AbsClient } from '../clients/abs.js';
import type { SpokarrClient } from '../clients/spokarr.js';
import type { AppConfig } from '../config.js';
import { makeAuthGuard } from '../lib/auth-guard.js';
import {
  groupCatalogBooks,
  type AbsMatchCandidate,
} from '../services/grouping.js';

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
  config: AppConfig
): void {
  const requireAuth = makeAuthGuard(config);

  app.get('/api/browse', { preHandler: requireAuth }, async (request) => {
    const token = request.session!.absToken;
    const [discoverRaw, absItems] = await Promise.all([
      spokarr.discover().catch(() => []),
      typeof abs.getLibraryItems === 'function'
        ? abs.getLibraryItems(token).catch(() => [])
        : Promise.resolve([]),
    ]);

    const absCandidates: AbsMatchCandidate[] = absItems.map((item) => ({
      id: item.id,
      title: item.media?.metadata?.title ?? '',
      authorName: item.media?.metadata?.authorName ?? '',
    }));

    const sections = discoverRaw
      .map((row) => ({
        id: row.id,
        title: row.title,
        items: groupCatalogBooks(row.items, absCandidates),
      }))
      .filter((row) => row.items.length > 0);

    const feed: BrowseFeed = {
      categories: BROWSE_CATEGORIES,
      sections,
    };
    return feed;
  });

  app.get<{ Params: { categoryId: string } }>(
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
      const [spokarrRaw, absSearchRaw, absLibraryRaw] = await Promise.all([
        spokarr.search(category.query, 50).catch(() => []),
        typeof abs.searchLibrary === 'function'
          ? abs.searchLibrary(token, category.query).catch(() => [])
          : Promise.resolve([]),
        typeof abs.getLibraryItems === 'function'
          ? abs.getLibraryItems(token).catch(() => [])
          : Promise.resolve([]),
      ]);

      const seenAbsIds = new Set<string>();
      const absCandidates: AbsMatchCandidate[] = [];
      for (const item of [...absSearchRaw, ...absLibraryRaw]) {
        if (seenAbsIds.has(item.id)) continue;
        seenAbsIds.add(item.id);
        absCandidates.push({
          id: item.id,
          title: item.media?.metadata?.title ?? '',
          authorName: item.media?.metadata?.authorName ?? '',
        });
      }

      const items = groupCatalogBooks(spokarrRaw, absCandidates);
      const response: BrowseCategoryResponse = {
        category,
        items,
      };
      return response;
    }
  );
}
