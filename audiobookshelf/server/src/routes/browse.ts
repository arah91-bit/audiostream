import type { DatabaseSync } from 'node:sqlite';
import { BrowseFeedStore } from '../db/browse-feed-store.js';
import type { FastifyInstance } from 'fastify';
import {
  genreBrowseCategory,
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
  browseCatalogBooks,
  dedupeAbsItems,
  filterGenreCatalogInputs,
  mergeDiscoverySearch,
  retainedBookAvailability,
  toAbsMatchCandidates,
} from '../services/catalog.js';
import { correctShelfBooks } from '../services/discovery-grouping.js';
import { groupCatalogBooks, normalizeKey } from '../services/grouping.js';
import { buildListeningProfile, excludedFromBrowse, explainRetainedShelf, relatedBookSections } from '../services/listening-profile.js';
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

const genreAliases: Partial<Record<string, string[]>> = {
  'sci-fi': ['sci fi', 'scifi'],
  mystery: ['mystery', 'thriller'],
};

function genresForListener(profile: ReturnType<typeof buildListeningProfile>): BrowseCategory[] {
  const subjects = profile.interests.filter(interest => interest.kind === 'Subject');
  const preferred = new Set<BrowseCategory>();
  for (const { value } of subjects) {
    const subject = normalizeKey(value);
    for (const category of BROWSE_CATEGORIES) {
      const names = [category.query, category.label, ...(genreAliases[category.id] ?? [])];
      if (names.some(name => subject.includes(normalizeKey(name)))) preferred.add(category);
    }
  }
  return [...preferred, ...BROWSE_CATEGORIES.filter(category => !preferred.has(category))];
}

export function registerBrowseRoutes(
  app: FastifyInstance,
  abs: AbsClient,
  spokarr: SpokarrClient,
  config: AppConfig,
  db: DatabaseSync,
  activeQualityProfile?: () => QualityProfile,
  groupingCorrections?: GroupingCorrectionStore,
  selectedLibrary = () => config.absLibraryId,
): void {
  const requireAuth = makeAuthGuard(config);
  const rank = (items: CatalogBook[]) => {
    const profile = activeQualityProfile?.();
    return profile ? items.map((book) => rankBookEditions(book, profile)) : items;
  };
  const feeds = new BrowseFeedStore(db);
  // An outage can make an owned recording look unowned. Serve partial
  // results for this request, but recheck ownership on the next one.
  const categoryCache = new TtlCache<{ items: CatalogBook[]; complete: boolean }>(
    result => result.complete ? 60_000 : 0
  );

  app.get('/api/browse', { preHandler: requireAuth }, async (request) => {
    const token = request.session!.absToken;
    const listener = JSON.stringify([config.absSessionServer?.() ?? config.absUrl, selectedLibrary(), request.session!.user.id]);
    const previous = feeds.get(listener);
    let complete = true;
    function fallback<T>(value: T) {
      return () => { complete = false; return value; };
    }
    const [absItems, seconds, progress] = await Promise.all([
      abs.getLibraryItems(token, 500, undefined, true).catch(fallback([])),
      Promise.resolve().then(() => abs.getListeningSeconds(token)).catch(fallback(new Map())),
      Promise.resolve().then(() => abs.getMeProgress(token, true)).catch(fallback(new Map())),
    ]);

    const evidenceAvailable = complete;
    const profile = buildListeningProfile(absItems, seconds, progress, groupingCorrections);
    const discoverRaw = profile.interests.length ? [] : await spokarr.discover().catch(fallback([]));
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
    const books = recordings.size ? rank(browseCatalogBooks(absItems, [...recordings.values()], groupingCorrections)) : [];
    const rows = discoverRaw.map(({ id, title }) => ({
      id, title, kind: 'discovery' as const, items: [] as CatalogBook[],
    }));
    for (const book of books) {
      const index = Math.min(...[book.defaultEdition, ...book.editions].flatMap(edition =>
        edition.asins.map(asin => firstShelf.get(asin) ?? Infinity)));
      if (Number.isFinite(index)) rows[index].items.push(book);
    }
    const sections = rows.filter(row => row.items.length > 0);

    if (!profile.interests.length && !sections.length && absItems.length) {
      const items = rank(mergeDiscoverySearch(absItems.slice(0, 24), [], [], groupingCorrections));
      if (items.length) sections.push({ kind: 'discovery', id: 'library', title: 'Your library', items });
    }

    const related = await relatedBookSections(profile, absItems, spokarr, groupingCorrections, previous?.sections.length ? 72 : 60).catch(fallback([]));
    const seen = new Set<string>();
    const isExcluded = (book: CatalogBook) => excludedFromBrowse(book, profile.excludedIds);
    const selected = (profile.interests.length ? related : sections).map(section => {
      const items = section.items.filter(book => {
        if (seen.has(book.id) || isExcluded(book)) return false;
        seen.add(book.id);
        return true;
      });
      return { ...section, items: rank(items) };
    });
    let remaining = previous?.sections.length ? 72 : 60;
    const feed: BrowseFeed = {
      categories: genresForListener(profile),
      sections: selected.flatMap(section => {
        const items = section.items.slice(0, remaining);
        remaining -= items.length;
        return items.length ? [{ ...section, items }] : [];
      }),
    };
    if (!complete) {
      const latest = feeds.get(listener);
      if (!evidenceAvailable || latest?.revision !== previous?.revision) {
        feed.sections = latest?.sections ?? feed.sections;
        return feed;
      }
    }
    if (previous) {
      const current = new Map(feed.sections.flatMap(row => row.items.map(book => [book.id, book] as const)));
      const currentByCopy = new Map<string, CatalogBook>();
      const copyIds = (book: CatalogBook) => [book, book.defaultEdition, ...book.editions]
        .flatMap(copy => copy.libraryItemId ? [copy.libraryItemId] : []);
      for (const book of current.values()) {
        for (const copy of copyIds(book)) currentByCopy.set(copy, book);
      }
      const retained = new Set<string>();
      const refreshAvailability = retainedBookAvailability(absCandidates);
      previous.sections = previous.sections.map(row => {
        const items = rank(row.items.flatMap(old => {
          let book = current.get(old.id);
          if (!book) {
            const refreshed = refreshAvailability(old);
            const matches = new Set(copyIds(refreshed).map(id => currentByCopy.get(id)).filter(match => match !== undefined));
            book = matches.size === 1 ? [...matches][0] : refreshed;
          }
          if (retained.has(book.id)) return [];
          retained.add(book.id);
          return [book];
        }));
        for (const book of items) {
          if ((row.id === 'library' || book.id.startsWith('abs::')) && !book.inLibrary) profile.excludedIds.add(book.id);
        }
        return explainRetainedShelf({ ...row, items }, profile.interests);
      });
    }
    if (!complete) {
      if (previous?.sections.length) {
        feed.sections = previous.sections.map(row => ({
          ...row, items: row.items.filter(book => !isExcluded(book)),
        })).filter(row => row.items.length);
      }
      return feed;
    }
    feed.sections = feeds.update(listener, previous, profile.totalSeconds, feed.sections, isExcluded);
    return feed;
  });

  app.get<{
    Params: { categoryId: string };
    Querystring: { offset?: string; limit?: string; sort?: string };
  }>(
    '/api/browse/categories/:categoryId',
    { preHandler: requireAuth },
    async (request, reply) => {
      const { categoryId } = request.params;
      const genre = categoryId.startsWith('genre:') ? categoryId.slice(6).trim() : '';
      const category = genre
        ? genreBrowseCategory(genre)
        : BROWSE_CATEGORIES.find((c) => c.id === categoryId);
      if (!category) {
        return reply.code(404).send({ error: 'Category not found' });
      }

      const token = request.session!.absToken;
      const pagination = parsePaginationParams(request.query);
      const sort = parseCatalogSortOption(request.query?.sort);
      const { items: allItems } = await categoryCache.getOrLoad(
        JSON.stringify([config.absSessionServer?.() ?? config.absUrl, selectedLibrary(), token, category.id]),
        async () => {
          let complete = true;
          const missing = (): never[] => {
            complete = false;
            return [];
          };
          const [spokarrRaw, absSearchRaw, absLibraryRaw] = await Promise.all([
            spokarr
              .search('', 250, { genre: category.query, continueGenre: true })
              .catch(missing),
            abs.searchLibrary(token, category.query).catch(missing),
            abs.getLibraryItems(token).catch(missing),
          ]);

          const absItems = dedupeAbsItems([...absSearchRaw, ...absLibraryRaw]);
          if (!spokarrRaw.length) {
            const byGenre = [category.query, category.label].flatMap((genre) =>
              filterGenreCatalogInputs(genre, [], absItems).abs
            );
            return { items: mergeDiscoverySearch(dedupeAbsItems(byGenre), []), complete };
          }

          const absCandidates = toAbsMatchCandidates(absItems);

          return { items: groupCatalogBooks(spokarrRaw, absCandidates), complete };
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
