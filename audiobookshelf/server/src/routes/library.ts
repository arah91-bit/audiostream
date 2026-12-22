import type { DatabaseSync } from 'node:sqlite';
import { groupDiscoveryBooks } from '../services/discovery-grouping.js';
import { normalizeKey } from '../services/grouping.js';
import { audibleAuthorBooks, audibleSeriesBooks } from '../clients/audible-series.js';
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
import type { AbsClient, AbsRawItem } from '../clients/abs.js';
import type { GoogleBooksClient } from '../clients/google-books.js';
import type { SpokarrBook, SpokarrClient } from '../clients/spokarr.js';
import type { GroupingCorrectionStore } from '../db/grouping-correction-store.js';
import type { AppConfig } from '../config.js';
import { SavedStore } from '../db/saved-store.js';
import { makeAuthGuard } from '../lib/auth-guard.js';
import {
  paginateItems,
  parsePaginationParams,
  TtlCache,
} from '../lib/pagination.js';
import {
  dedupeAbsItems,
  filterAuthorCatalogInputs,
  filterSeriesCatalogInputs,
  filterGenreCatalogInputs,
  filterNarratorCatalogInputs,
  filterPublisherCatalogInputs,
  mergeAndAnnotateCatalog,
  mergeDiscoverySearch,
  searchDiscoveryLibrary,
  searchOptionalCatalogs,
  type OptionalCatalog,
  sortSeriesCatalogBooks,
} from '../services/catalog.js';
import type { QualityProfile } from '@audiostream/shared';
import { rankBookEditions } from '../services/quality-ranking.js';
import { buildHomeFeed, upcomingSeriesBooks } from '../services/home-feed.js';

export function registerLibraryRoutes(
  app: FastifyInstance,
  abs: AbsClient,
  spokarr: SpokarrClient,
  config: AppConfig,
  db: DatabaseSync,
  optionalCatalogs: readonly OptionalCatalog[] = [],
  activeQualityProfile?: () => QualityProfile,
  googleBooks?: GoogleBooksClient,
  groupingCorrections?: GroupingCorrectionStore,
  seriesSources: () => string = () => 'all',
  catalogConfigured: () => boolean = () => true,
) {
  const requireAuth = makeAuthGuard(config);
  const rank = (items: CatalogBook[]) => {
    const profile = activeQualityProfile?.();
    return profile ? items.map((book) => rankBookEditions(book, profile)) : items;
  };
  const spokarrSearchCache = new TtlCache<SpokarrBook[]>();
  const authorCache = new TtlCache<SpokarrBook[]>(300000);
  const seriesCache = new TtlCache<SpokarrBook[]>(300000);
  const librarySearchCache = new TtlCache<AbsRawItem[]>();

  app.get('/api/home', { preHandler: requireAuth }, async (request, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    return buildHomeFeed(abs, request.session!, db);
  });

  // Optional discovery must not hold up Resume or the listener's history.
  app.get('/api/home/upcoming', { preHandler: requireAuth }, async (request, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    if (!catalogConfigured()) return { items: [] };
    const { absToken, user } = request.session!;
    return { items: await upcomingSeriesBooks(abs, spokarr, absToken, new SavedStore(db).list(user.id)) };
  });

  app.get<{
    Querystring: { q?: string; offset?: string; limit?: string; sort?: string; scope?: string };
  }>(
    '/api/search',
    { preHandler: requireAuth },
    async (request, reply): Promise<SearchCatalogResponse> => {
      reply.header('Cache-Control', 'no-store');
      const q = (request.query?.q ?? '').trim();
      if (!q) return { items: [], total: 0, hasMore: false, nextOffset: 0 };

      const unavailable: NonNullable<SearchCatalogResponse['unavailable']> = [];
      const token = request.session!.absToken;
      const pagination = parsePaginationParams(request.query);
      const sort = parseCatalogSortOption(request.query?.sort);
      const cacheKey = JSON.stringify([token, q]);
      const loadLibrary = () => librarySearchCache.getOrLoad(cacheKey,
        () => searchDiscoveryLibrary(abs, token, q)).catch(() => {
          unavailable.push('library');
          request.log.warn('Audiobookshelf search failed');
          return [];
        });

      const libraryOnly = request.query.scope === 'library';
      const [absRaw, spokarrRaw, additional] = await Promise.all([
        loadLibrary(),
        libraryOnly || !catalogConfigured() ? [] : spokarrSearchCache.getOrLoad(cacheKey, () => spokarr.search(q, 50)).catch(() => {
          unavailable.push('catalog');
          request.log.warn('Spokarr search failed');
          return [];
        }),
        libraryOnly ? [] : searchOptionalCatalogs(optionalCatalogs, q, () => {
          if (!unavailable.includes('additional')) unavailable.push('additional');
          request.log.warn('Optional catalog search failed');
        }),
      ]);
      const allItems = mergeDiscoverySearch(absRaw, spokarrRaw, additional, groupingCorrections);

      const sortedItems = sortCatalogBooks(rank(allItems), sort);
      const page: SearchCatalogResponse = paginateItems(sortedItems, pagination);
      if (unavailable.length) page.unavailable = unavailable;
      if (!googleBooks || libraryOnly || !page.items.length) return page;

      const knownIsbns = new Map<string, string>();
      for (const item of absRaw) {
        const value = item.media?.metadata?.isbn;
        const isbn = typeof value === 'string' ? value.replace(/[-\s]/g, '').toUpperCase() : '';
        if (/^(?:\d{9}[0-9X]|\d{13})$/.test(isbn)) knownIsbns.set(item.id, isbn);
      }
      const metadata = await googleBooks.metadataFor(page.items, knownIsbns);
      return metadata ? { ...page, googleBooks: metadata } : page;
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
      const [absRaw, spokarrRaw, publicBooks, additional, progressMap] = await Promise.all([
        abs.searchLibrary(token, author, { include: 'author' }).catch(() => null),
        spokarr.search(author, 100).catch(() => null),
        authorCache.getOrLoad(author, () => audibleAuthorBooks(author)).catch(() => null),
        searchOptionalCatalogs(optionalCatalogs, author),
        abs.getMeProgress(token).catch(() => new Map()),
      ]);
      const filtered = filterAuthorCatalogInputs(author, [...(publicBooks ?? []), ...(spokarrRaw ?? [])], absRaw ?? []);
      filtered.spokarr = [...new Map(filtered.spokarr.map(book => [book.asin, book])).values()];
      const base = mergeAndAnnotateCatalog(filtered.spokarr, filtered.abs, progressMap);
      const extras = additional.filter(({book}) => book.authors.some(a => normalizeKey(a) === normalizeKey(author)));
      const items = extras.length ? groupDiscoveryBooks([...base.map(book => ({book})), ...extras], groupingCorrections) : base;
      if (!items.length && publicBooks === null && spokarrRaw === null) {
        return reply.code(503).send({error:'Author catalog temporarily unavailable'});
      }
      return { author, items: rank(items) };
    }
  );

  // Keep the server-side selection for a series download identical to its browse page.
  async function loadSeries(token: string, series: string, acquiring = false) {
    const selection = new Set((seriesSources() || 'all').split(','));
    const enabled = (provider: string) => selection.has('all') || selection.has(provider);
    const providers = optionalCatalogs.filter(catalog => enabled(catalog.provider ?? ''));
    const [absRaw, remote, catalog, progressMap, ...additional] = await Promise.all([
      (acquiring || enabled('audiobookshelf')) ? abs.searchLibrary(token, series, { include: 'series' }).catch(() => null) : null,
      enabled('spokarr') ? spokarr.search(series, 100).catch(() => null) : null,
      enabled('audible') ? seriesCache.getOrLoad(series, () => audibleSeriesBooks(series)).catch(() => null) : null,
      enabled('audiobookshelf') ? abs.getMeProgress(token).catch(() => new Map()) : new Map(),
      ...providers.map(provider => provider.search(series).catch(() => null)),
    ] as const);
    const editions = new Map((remote ?? []).map(book => [book.asin, book]));
    for (const book of catalog ?? []) {
      const existing = editions.get(book.asin);
      editions.set(book.asin, existing ? { ...existing, series: book.series } : book);
    }
    const filtered = filterSeriesCatalogInputs(series, [...editions.values()], absRaw ?? []);
    if ((acquiring && absRaw === null) || [absRaw, remote, catalog, ...additional].every(source => source === null)) return null;
    const base = mergeAndAnnotateCatalog(filtered.spokarr, filtered.abs, progressMap);
    const key = normalizeKey(series);
    const extras = additional.flatMap(result => result ?? []).map(candidate => {
      if (candidate.book.series.length) return candidate;
      // Some recording catalogs only supply the series and volume in the title.
      const match = candidate.book.title.match(/^(.+?)[\s,:-]+(?:book\s+|volume\s+|vol\.\s*|#)?(\d+(?:\.\d+)?)(?:\s*[:–-].*)?$/i);
      if (!match || normalizeKey(match[1]) !== key) return candidate;
      return { ...candidate, book: { ...candidate.book, series: [{title: series, seq: match[2]}] } };
    });
    const belongs = (book: CatalogBook) => book.series.some(s => normalizeKey(s.title) === key);
    const members = [...base, ...extras.map(candidate => candidate.book).filter(belongs)];
    const memberAsins = new Set(members.flatMap(book => book.editions.flatMap(edition => edition.asins)));
    const relevant = extras.filter(({book}) => belongs(book) ||
      book.editions.some(edition => edition.asins.some(asin => memberAsins.has(asin))));
    const titles = new Map<string, string>();
    const candidates = [...base.map(book => ({book})), ...relevant].map(candidate => {
      const book = candidate.book;
      const position = book.series.find(s => normalizeKey(s.title) === key)?.seq;
      if (!position || !book.authors.length) return candidate;
      const baseTitle = book.title.split(/:|\s+[-–—]\s+/)[0].replace(/^the\s+/i, '');
      const identity = JSON.stringify([book.authors.map(normalizeKey), position, normalizeKey(baseTitle)]);
      const canonical = titles.get(identity);
      if (!canonical) titles.set(identity, book.title);
      // Ignore an optional leading article on the same author's numbered work.
      // Keep distinct subtitles and the original recording titles.
      if (!canonical || /^the\s/i.test(canonical) === /^the\s/i.test(book.title)) return candidate;
      const title = /^the\s/i.test(canonical) ? 'The ' + book.title : book.title.replace(/^the\s+/i, '');
      return { ...candidate, book: { ...book, title } };
    });
    const merged = groupDiscoveryBooks(candidates, groupingCorrections).filter(belongs);
    return sortSeriesCatalogBooks(rank(merged), series);
  }

  app.get<{ Params: { title: string } }>(
    '/api/series/:title',
    { preHandler: requireAuth },
    async (request, reply) => {
      const series = request.params.title.trim();
      if (!series) {
        return reply.code(400).send({ error: 'Series title is required' });
      }

      const token = request.session!.absToken;
      const items = await loadSeries(token, series);
      if (!items) return reply.code(503).send({ error: 'Series catalog temporarily unavailable' });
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
      const response: NarratorCatalogResponse = { narrator, items: rank(items) };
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
      const response: PublisherCatalogResponse = { publisher, items: rank(items) };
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
          spokarr.search('', 250, { genre, continueGenre: true }).catch(() => []),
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
      const response: GenreCatalogResponse = { genre, items: rank(items) };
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
  return loadSeries;
}
