import {
  compareNatural,
  parseSeriesLabel,
  type CatalogBook,
  type HomeFeed,
  type HomeRow,
  type LibraryItem,
} from '@audiostream/shared';
import type { AbsClient } from '../clients/abs.js';
import type { SpokarrClient } from '../clients/spokarr.js';
import { toAbsMatchCandidates } from './catalog.js';
import {
  groupCatalogBooks,
  normalizeKey,
  type AbsMatchCandidate,
} from './grouping.js';

function cleanSeriesTitle(seriesName: string): string {
  return parseSeriesLabel(seriesName).title;
}

function slugify(value: string): string {
  return normalizeKey(value).replace(/\s+/g, '-').slice(0, 48) || 'row';
}

function toAbsCandidates(items: LibraryItem[]): AbsMatchCandidate[] {
  return items.map((item) => ({
    id: item.id,
    title: item.title,
    authorName: item.authorName,
  }));
}

function parseSeq(book: CatalogBook, seriesTitle: string): number {
  const target = normalizeKey(seriesTitle);
  const match = book.series.find((s) => normalizeKey(s.title) === target);
  if (!match?.seq) return Number.MAX_SAFE_INTEGER;
  const parsed = Number.parseFloat(match.seq);
  return Number.isFinite(parsed) ? parsed : Number.MAX_SAFE_INTEGER;
}

async function gatherHistorySeeds(
  abs: AbsClient,
  token: string,
  continueListening: LibraryItem[]
): Promise<LibraryItem[]> {
  const seenIds = new Set(continueListening.map((item) => item.id));
  const seeds = [...continueListening];

  const progressMap = await abs.getMeProgress(token).catch(() => new Map());
  const recentIds = [...progressMap.values()]
    .filter((p) => !seenIds.has(p.libraryItemId))
    .sort((a, b) => b.lastUpdate - a.lastUpdate)
    .slice(0, 3)
    .map((p) => p.libraryItemId);

  if (recentIds.length > 0) {
    const extraItems = await Promise.all(
      recentIds.map((id) => abs.getItem(token, id).catch(() => null))
    );
    for (const item of extraItems) {
      if (item && !seenIds.has(item.id)) {
        seenIds.add(item.id);
        seeds.push(item);
      }
    }
  }

  return seeds;
}

interface RecommendationSpec {
  id: string;
  title: string;
  query: string;
  excludeTitleKey: string;
  excludeLibraryId: string;
  seriesFilter?: string;
}

function buildRecommendationSpecs(seeds: LibraryItem[]): RecommendationSpec[] {
  const specs: RecommendationSpec[] = [];
  const usedIds = new Set<string>();

  const firstSeriesSeed = seeds.find(
    (s) => s.seriesName && cleanSeriesTitle(s.seriesName).length > 0
  );
  if (firstSeriesSeed?.seriesName) {
    const seriesTitle = cleanSeriesTitle(firstSeriesSeed.seriesName);
    const id = `rec-series-${slugify(seriesTitle)}`;
    usedIds.add(id);
    specs.push({
      id,
      title: `Next in ${seriesTitle}`,
      query: seriesTitle,
      excludeTitleKey: normalizeKey(firstSeriesSeed.title),
      excludeLibraryId: firstSeriesSeed.id,
      seriesFilter: seriesTitle,
    });
  }

  const firstAuthorSeed = seeds.find(
    (s) => s.authorName && normalizeKey(s.authorName) !== 'unknown author'
  );
  if (firstAuthorSeed) {
    const id = `rec-author-${slugify(firstAuthorSeed.authorName)}`;
    if (!usedIds.has(id)) {
      usedIds.add(id);
      specs.push({
        id,
        title: `More by ${firstAuthorSeed.authorName}`,
        query: firstAuthorSeed.authorName,
        excludeTitleKey: normalizeKey(firstAuthorSeed.title),
        excludeLibraryId: firstAuthorSeed.id,
      });
    }
  }

  const topSeed = seeds[0];
  if (topSeed?.title) {
    const id = `rec-similar-${slugify(topSeed.title)}`;
    if (!usedIds.has(id)) {
      usedIds.add(id);
      specs.push({
        id,
        title: `Because you listened to ${topSeed.title}`,
        query: topSeed.title,
        excludeTitleKey: normalizeKey(topSeed.title),
        excludeLibraryId: topSeed.id,
      });
    }
  }

  return specs;
}

async function resolveRecommendationRow(
  spec: RecommendationSpec,
  abs: AbsClient,
  spokarr: SpokarrClient,
  token: string,
  baseAbsCandidates: AbsMatchCandidate[]
): Promise<HomeRow | null> {
  const [spokarrRaw, absRaw] = await Promise.all([
    spokarr.search(spec.query, 20).catch(() => []),
    abs.searchLibrary(token, spec.query).catch(() => []),
  ]);

  const absCandidates: AbsMatchCandidate[] = [
    ...baseAbsCandidates,
    ...toAbsMatchCandidates(absRaw),
  ];

  let items = groupCatalogBooks(spokarrRaw, absCandidates).filter(
    (book) =>
      normalizeKey(book.title) !== spec.excludeTitleKey &&
      book.libraryItemId !== spec.excludeLibraryId
  );

  if (spec.seriesFilter) {
    const seriesTitle = spec.seriesFilter;
    items = [...items].sort((a, b) => {
      const diff = parseSeq(a, seriesTitle) - parseSeq(b, seriesTitle);
      return diff !== 0 ? diff : compareNatural(a.title, b.title);
    });
  }

  const sliced = items.slice(0, 15);
  if (sliced.length === 0) return null;

  return {
    id: spec.id,
    title: spec.title,
    items: sliced,
  };
}

/**
 * Assembles the personalized HomeFeed combining ABS Continue Listening,
 * history-driven recommendation rows, and curated Spokarr discover rows.
 */
export async function buildHomeFeed(
  abs: AbsClient,
  spokarr: SpokarrClient,
  token: string
): Promise<HomeFeed> {
  const [shelves, discoverRaw] = await Promise.all([
    abs.getHomeShelves(token),
    spokarr.discover().catch(() => []),
  ]);

  const historySeeds = await gatherHistorySeeds(
    abs,
    token,
    shelves.continueListening
  );
  const baseAbsCandidates = toAbsCandidates([...historySeeds, ...shelves.recentlyAdded]);

  const specs = buildRecommendationSpecs(historySeeds);
  const resolvedRows = await Promise.all(
    specs.map((spec) =>
      resolveRecommendationRow(spec, abs, spokarr, token, baseAbsCandidates)
    )
  );
  const recommendationRows = resolvedRows.filter(
    (row): row is HomeRow => row !== null
  );

  const discoverRows: HomeRow[] = discoverRaw.slice(0, 5).map((row) => ({
    id: row.id,
    title: row.title,
    items: groupCatalogBooks(row.items, baseAbsCandidates).slice(0, 15),
  }));

  return {
    continueListening: shelves.continueListening,
    recommendationRows,
    discoverRows,
  };
}
