import { Readable } from 'node:stream';
import type { FastifyInstance } from 'fastify';
import type { CatalogBook, SearchCatalogResponse } from '@audiostream/shared';
import type { AbsClient } from '../clients/abs.js';
import type { SpokarrClient } from '../clients/spokarr.js';
import type { AppConfig } from '../config.js';
import { makeAuthGuard } from '../lib/auth-guard.js';
import {
  paginateItems,
  parsePaginationParams,
  TtlCache,
} from '../lib/pagination.js';
import {
  filterAuthorCatalogInputs,
  filterSeriesCatalogInputs,
  mergeAndAnnotateCatalog,
  sortSeriesCatalogBooks,
} from '../services/catalog.js';
import { buildHomeFeed } from '../services/home-feed.js';

export function registerLibraryRoutes(
  app: FastifyInstance,
  abs: AbsClient,
  spokarr: SpokarrClient,
  config: AppConfig
): void {
  const requireAuth = makeAuthGuard(config);
  const searchCache = new TtlCache<CatalogBook[]>();

  app.get('/api/home', { preHandler: requireAuth }, async (request) => {
    const token = request.session!.absToken;
    return buildHomeFeed(abs, spokarr, token);
  });

  app.post('/api/debug/telemetry', async (request) => {
    request.log.info({ tag: '[DEBUG-search-client]', body: request.body }, '[DEBUG-search-client]');
    return { ok: true };
  });

  app.get<{ Querystring: { q?: string; offset?: string; limit?: string } }>(
    '/api/search',
    { preHandler: requireAuth },
    async (request): Promise<SearchCatalogResponse> => {
      const q = (request.query?.q ?? '').trim();
      if (!q) return { items: [], total: 0, hasMore: false, nextOffset: 0 };

      const token = request.session!.absToken;
      const pagination = parsePaginationParams(request.query);
      const allItems = await searchCache.getOrLoad(`${token}:${q}`, async () => {
        const t0 = Date.now();
        let absErr: string | null = null;
        let spokarrErr: string | null = null;
        const [absRaw, spokarrRaw] = await Promise.all([
          abs.searchLibrary(token, q).catch((err) => {
            absErr = err instanceof Error ? err.message : String(err);
            return [];
          }),
          spokarr.search(q, 50).catch((err) => {
            spokarrErr = err instanceof Error ? err.message : String(err);
            return [];
          }),
        ]);

        const items = mergeAndAnnotateCatalog(spokarrRaw, absRaw, new Map());
        request.log.info(
          {
            tag: '[DEBUG-search]',
            q,
            absCount: absRaw.length,
            absErr,
            spokarrCount: spokarrRaw.length,
            spokarrErr,
            mergedCount: items.length,
            ms: Date.now() - t0,
          },
          '[DEBUG-search] /api/search'
        );
        return items;
      });

      return paginateItems(allItems, pagination);
    }
  );

  app.get<{ Params: { name: string } }>(
    '/api/authors/:name',
    { preHandler: requireAuth },
    async (request, reply) => {
      const author = request.params.name.trim();
      if (!author) {
        return reply.code(400).send({ error: 'Author name is required' });
      }

      const token = request.session!.absToken;
      const [absRaw, spokarrRaw, progressMap] = await Promise.all([
        abs.searchLibrary(token, author).catch(() => []),
        spokarr.search(author, 100).catch(() => []),
        abs.getMeProgress(token).catch(() => new Map()),
      ]);

      const filtered = filterAuthorCatalogInputs(author, spokarrRaw, absRaw);
      const items = mergeAndAnnotateCatalog(
        filtered.spokarr,
        filtered.abs,
        progressMap
      );
      return { author, items };
    }
  );

  app.get<{ Params: { title: string } }>(
    '/api/series/:title',
    { preHandler: requireAuth },
    async (request, reply) => {
      const series = request.params.title.trim();
      if (!series) {
        return reply.code(400).send({ error: 'Series title is required' });
      }

      const token = request.session!.absToken;
      const [absRaw, spokarrRaw, progressMap] = await Promise.all([
        abs.searchLibrary(token, series).catch(() => []),
        spokarr.search(series, 100).catch(() => []),
        abs.getMeProgress(token).catch(() => new Map()),
      ]);

      const filtered = filterSeriesCatalogInputs(series, spokarrRaw, absRaw);
      const merged = mergeAndAnnotateCatalog(
        filtered.spokarr,
        filtered.abs,
        progressMap
      );
      const items = sortSeriesCatalogBooks(merged, series);
      return { series, items };
    }
  );

  app.get<{ Params: { itemId: string } }>(
    '/api/items/:itemId',
    { preHandler: requireAuth },
    async (request, reply) => {
      const item = await abs.getItem(
        request.session!.absToken,
        request.params.itemId
      );
      if (!item) return reply.code(404).send({ error: 'Item not found' });
      return { item };
    }
  );

  app.get<{ Params: { itemId: string } }>(
    '/api/covers/:itemId',
    { preHandler: requireAuth },
    async (request, reply) => {
      const res = await abs.fetchCover(
        request.session!.absToken,
        request.params.itemId
      );
      if (!res.ok || !res.body) {
        return reply.code(404).send();
      }
      const contentType = res.headers.get('content-type') ?? 'image/jpeg';
      reply.header('Content-Type', contentType);
      reply.header('Cache-Control', 'private, max-age=86400');
      return reply.send(Readable.fromWeb(res.body as never));
    }
  );
}
