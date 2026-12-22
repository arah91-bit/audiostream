import { discoveryFor } from '../standalone/access.js';
import { Readable } from 'node:stream';
import type { FastifyInstance } from 'fastify';
import {
  parseCatalogSortOption,
  sortCatalogBooks,
  type GenreCatalogResponse,
  type NarratorCatalogResponse,
  type PublisherCatalogResponse,
  type SearchCatalogResponse,
} from '@audiostream/shared';
import type { AbsRawItem, ListenerLibrary } from '../clients/abs.js';
import type { SpokarrBook, SpokarrClient } from '../clients/spokarr.js';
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
import { buildHomeFeed } from '../services/home-feed.js';

export function registerLibraryRoutes(
  app: FastifyInstance,
  abs: ListenerLibrary,
  source: SpokarrClient,
  config: AppConfig,
  catalogConfigured: () => boolean = () => true,
): void {
  const requireAuth = makeAuthGuard(config);
  const librarySearch = new TtlCache<AbsRawItem[]>();
  const discoverySearch = new TtlCache<SpokarrBook[]>();

  app.get('/api/home', { preHandler: requireAuth }, async (request) => {
    const token = request.session!.absToken;
    return buildHomeFeed(abs, discoveryFor(request, source), token, config.mode === 'standalone');
  });

  app.get<{
    Querystring: { q?: string; offset?: string; limit?: string; sort?: string };
  }>(
    '/api/search',
    { preHandler: requireAuth },
    async (request, reply): Promise<SearchCatalogResponse> => {
      reply.header('Cache-Control', 'private, no-store');
      const q = (request.query?.q ?? '').trim();
      if (!q) return { items: [], total: 0, hasMore: false, nextOffset: 0 };

      const unavailable: NonNullable<SearchCatalogResponse['unavailable']> = [];
      const token = request.session!.absToken;
      const spokarr = discoveryFor(request, source);
      const pagination = parsePaginationParams(request.query);
      const sort = parseCatalogSortOption(request.query?.sort);
      const key = JSON.stringify([token, q]);
      // Never reuse unrestricted results after a policy change. Cache only
      // successful sources so a transient failure can recover on the next query.
      const load = <T>(name: 'library' | 'catalog', cache: TtlCache<T[]>, fetchItems: () => Promise<T[]>) =>
        (request.visibleItems ? fetchItems() : cache.getOrLoad(key, fetchItems)).catch(() => {
          unavailable.push(name);
          return [];
        });
      const [absRaw, spokarrRaw] = await Promise.all([
        load('library', librarySearch, () => abs.searchLibrary(token, q, { include: 'series' })),
        catalogConfigured() ? load('catalog', discoverySearch, () => spokarr.search(q, 50)) : [],
      ]);
      const allItems = mergeAndAnnotateCatalog(spokarrRaw, absRaw, new Map());
      const sortedItems = sortCatalogBooks(allItems, sort);
      const page = paginateItems(sortedItems, pagination);
      return unavailable.length ? { ...page, unavailable } : page;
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
      const spokarr = discoveryFor(request, source);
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
      const spokarr = discoveryFor(request, source);
      const [absRaw, spokarrRaw, progressMap] = await Promise.all([
        abs.searchLibrary(token, series, { include: 'series' }).catch(() => []),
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
      const spokarr = discoveryFor(request, source);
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
      const spokarr = discoveryFor(request, source);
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

      const catalogGenre = /^sci[ -]?fi$/i.test(genre) ? 'Science Fiction' : genre;
      const token = request.session!.absToken;
      const spokarr = discoveryFor(request, source);
      const [spokarrByGenre, absSearchRaw, absLibraryRaw, progressMap] =
        await Promise.all([
          spokarr.search('', 250, { genre: catalogGenre, timeoutMs: 60_000 }).catch(() => null),
          abs.searchLibrary(token, genre).catch(() => []),
          abs.getLibraryItems?.(token).catch(() => []) ?? Promise.resolve([]),
          abs.getMeProgress(token).catch(() => new Map()),
        ]);

      const absAll = dedupeAbsItems([...absSearchRaw, ...absLibraryRaw]);
      const absMatchedGenre = filterGenreCatalogInputs(genre, [], absAll).abs;

      let spokarrItems = spokarrByGenre ?? [];
      if (spokarrItems.length === 0 && config.mode !== 'standalone') {
        const fallbackRaw = await spokarr.search(catalogGenre, 100).catch(() => null);
        if (!fallbackRaw || (!spokarrByGenre && !fallbackRaw.length)) {
          return reply.code(503).send({ error: 'Genre catalog temporarily unavailable' });
        }
        const filteredFallback = filterGenreCatalogInputs(
          catalogGenre,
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
