import { Readable } from 'node:stream';
import type { FastifyInstance } from 'fastify';
import {
  parseCatalogSortOption,
  sortCatalogBooks,
  type CatalogBook,
  type GenreCatalogResponse,
  type NarratorCatalogResponse,
  type PublisherCatalogResponse,
  type SearchCatalogResponse,
} from '@audiostream/shared';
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
  dedupeAbsItems,
  filterAuthorCatalogInputs,
  filterGenreCatalogInputs,
  filterNarratorCatalogInputs,
  filterPublisherCatalogInputs,
  filterSeriesCatalogInputs,
  mergeAndAnnotateCatalog,
  sortSeriesCatalogBooks,
} from '../services/catalog.js';
import { normalizeKey } from '../services/grouping.js';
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

  app.get<{
    Querystring: { q?: string; offset?: string; limit?: string; sort?: string };
  }>(
    '/api/search',
    { preHandler: requireAuth },
    async (request): Promise<SearchCatalogResponse> => {
      const q = (request.query?.q ?? '').trim();
      if (!q) return { items: [], total: 0, hasMore: false, nextOffset: 0 };

      const token = request.session!.absToken;
      const pagination = parsePaginationParams(request.query);
      const sort = parseCatalogSortOption(request.query?.sort);
      const allItems = await searchCache.getOrLoad(`${token}:${q}`, async () => {
        const t0 = Date.now();
        let absErr: string | null = null;
        let spokarrErr: string | null = null;
        const [absSearch, spokarrRaw] = await Promise.all([
          abs.searchLibrary(token, q).catch((err) => {
            absErr = err instanceof Error ? err.message : String(err);
            return [];
          }),
          spokarr.search(q, 50).catch((err) => {
            spokarrErr = err instanceof Error ? err.message : String(err);
            return [];
          }),
        ]);

        const titleKey = normalizeKey(q);
        const getTitleKey = (item: (typeof absSearch)[number]) =>
          normalizeKey(
            [item.media?.metadata?.title, item.media?.metadata?.subtitle].filter(Boolean).join(' ')
          );
        const matchesTitle = (item: (typeof absSearch)[number]) =>
          getTitleKey(item).includes(titleKey);
        // Audiobookshelf search can miss punctuation and subtitle variants.
        // Use only the selected library and the same listener token for fallback.
        const absLibraryMatches = titleKey && !absSearch.some(matchesTitle)
          ? (await abs.getLibraryItems?.(token).catch(() => []) ?? []).filter(matchesTitle)
          : [];
        const absRaw = dedupeAbsItems([...absSearch, ...absLibraryMatches]);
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

      const sortedItems = sortCatalogBooks(allItems, sort);
      return paginateItems(sortedItems, pagination);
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

  app.get<{ Params: { name: string } }>(
    '/api/narrators/:name',
    { preHandler: requireAuth },
    async (request, reply) => {
      const narrator = request.params.name.trim();
      if (!narrator) {
        return reply.code(400).send({ error: 'Narrator name is required' });
      }

      const token = request.session!.absToken;
      const [absSearchRaw, absLibraryRaw, spokarrRaw, progressMap] =
        await Promise.all([
          abs.searchLibrary(token, narrator).catch(() => []),
          abs.getLibraryItems?.(token).catch(() => []) ?? Promise.resolve([]),
          spokarr.search(narrator, 100).catch(() => []),
          abs.getMeProgress(token).catch(() => new Map()),
        ]);

      const absAll = dedupeAbsItems([...absSearchRaw, ...absLibraryRaw]);
      const filtered = filterNarratorCatalogInputs(narrator, spokarrRaw, absAll);
      const items = mergeAndAnnotateCatalog(
        filtered.spokarr,
        filtered.abs,
        progressMap,
        absAll
      );
      const response: NarratorCatalogResponse = { narrator, items };
      return response;
    }
  );

  app.get<{ Params: { name: string } }>(
    '/api/publishers/:name',
    { preHandler: requireAuth },
    async (request, reply) => {
      const publisher = request.params.name.trim();
      if (!publisher) {
        return reply.code(400).send({ error: 'Publisher name is required' });
      }

      const token = request.session!.absToken;
      const [absSearchRaw, absLibraryRaw, spokarrRaw, progressMap] =
        await Promise.all([
          abs.searchLibrary(token, publisher).catch(() => []),
          abs.getLibraryItems?.(token).catch(() => []) ?? Promise.resolve([]),
          spokarr.search(publisher, 100).catch(() => []),
          abs.getMeProgress(token).catch(() => new Map()),
        ]);

      const absAll = dedupeAbsItems([...absSearchRaw, ...absLibraryRaw]);
      const filtered = filterPublisherCatalogInputs(
        publisher,
        spokarrRaw,
        absAll
      );
      const items = mergeAndAnnotateCatalog(
        filtered.spokarr,
        filtered.abs,
        progressMap,
        absAll
      );
      const response: PublisherCatalogResponse = { publisher, items };
      return response;
    }
  );

  app.get<{ Params: { name: string } }>(
    '/api/genres/:name',
    { preHandler: requireAuth },
    async (request, reply) => {
      const genre = request.params.name.trim();
      if (!genre) {
        return reply.code(400).send({ error: 'Genre name is required' });
      }

      const token = request.session!.absToken;
      const [spokarrByGenre, absSearchRaw, absLibraryRaw, progressMap] =
        await Promise.all([
          spokarr.search('', 250, { genre }).catch(() => []),
          abs.searchLibrary(token, genre).catch(() => []),
          abs.getLibraryItems?.(token).catch(() => []) ?? Promise.resolve([]),
          abs.getMeProgress(token).catch(() => new Map()),
        ]);

      const absAll = dedupeAbsItems([...absSearchRaw, ...absLibraryRaw]);
      const absMatchedGenre = filterGenreCatalogInputs(genre, [], absAll).abs;

      let spokarrItems = spokarrByGenre;
      if (spokarrItems.length === 0) {
        const fallbackRaw = await spokarr.search(genre, 100).catch(() => []);
        const filteredFallback = filterGenreCatalogInputs(
          genre,
          fallbackRaw,
          []
        ).spokarr;
        const anyHasGenreMeta = fallbackRaw.some(
          (b) => (b.genres?.length ?? 0) > 0 || (b.categories?.length ?? 0) > 0
        );
        spokarrItems = anyHasGenreMeta ? filteredFallback : fallbackRaw;
      }

      const items = mergeAndAnnotateCatalog(
        spokarrItems,
        absMatchedGenre,
        progressMap,
        absAll
      );
      const response: GenreCatalogResponse = { genre, items };
      return response;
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
      reply.header('Cache-Control', 'private, no-store');
      return reply.send(Readable.fromWeb(res.body as never));
    }
  );
}
