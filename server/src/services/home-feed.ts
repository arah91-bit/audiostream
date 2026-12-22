import {
  parseSeriesLabel,
  type CatalogBook,
  type HomeFeed,
  type HomeRow,
  type LibraryItem,
} from '@audiostream/shared';
import type { ListenerLibrary, AbsUserProgress } from '../clients/abs.js';
import type { Discovery } from '../standalone/access.js';
import { mergeAndAnnotateCatalog, toAbsMatchCandidates } from './catalog.js';
import {
  groupCatalogBooks,
  normalizeKey,
  type AbsMatchCandidate,
} from './grouping.js';

function slugify(value: string): string {
  return normalizeKey(value).replace(/\s+/g, '-').slice(0, 48) || 'row';
}

function toAbsCandidates(items: LibraryItem[]): AbsMatchCandidate[] {
  return items.map((item) => ({
    id: item.id,
    title: item.title,
    asin: item.asin,
    authorName: item.authorName,
  }));
}

function parseSeq(book: CatalogBook, normalizedSeries: string): number {
  const match = book.series.find((s) => normalizeKey(s.title) === normalizedSeries);
  if (!match?.seq) return Infinity;
  const parsed = Number.parseFloat(match.seq);
  return Number.isFinite(parsed) ? parsed : Infinity;
}

function primarySeries(item: LibraryItem) {
  return parseSeriesLabel(item.seriesName?.split(',')[0] ?? '');
}

async function gatherHistorySeeds(
  abs: ListenerLibrary,
  token: string,
  continueListening: LibraryItem[],
  progress: Map<string, AbsUserProgress>
): Promise<LibraryItem[]> {
  const seenIds = new Set(continueListening.map((item) => item.id));
  const seeds = [...continueListening];

  const recentIds = [...progress.values()]
    .filter((p) => !seenIds.has(p.libraryItemId) && (p.currentTime > 0 || p.isFinished))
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

  return seeds.sort(
    (a, b) => (progress.get(b.id)?.lastUpdate ?? b.progress?.lastUpdate ?? 0)
      - (progress.get(a.id)?.lastUpdate ?? a.progress?.lastUpdate ?? 0)
  );
}

interface RecommendationSpec {
  id: string;
  title: string;
  query: string;
  excludeTitleKey: string;
  excludeLibraryId: string;
  seriesFilter?: string;
  afterSequence?: number;
  genre?: string;
}

function buildRecommendationSpecs(seeds: LibraryItem[]): RecommendationSpec[] {
  const specs: RecommendationSpec[] = [];
  const usedIds = new Set<string>();

  const firstSeriesSeed = seeds.find((item) => primarySeries(item).title);
  if (firstSeriesSeed) {
    const series = primarySeries(firstSeriesSeed);
    const seriesTitle = series.title;
    const sequence = Number.parseFloat(series.seq ?? '');
    const id = `rec-series-${slugify(seriesTitle)}`;
    usedIds.add(id);
    specs.push({
      id,
      title: `Next in ${seriesTitle}`,
      query: seriesTitle,
      excludeTitleKey: normalizeKey(firstSeriesSeed.title),
      excludeLibraryId: firstSeriesSeed.id,
      seriesFilter: seriesTitle,
      afterSequence: Number.isFinite(sequence) ? sequence : undefined,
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
    const genre = topSeed.genres?.find((value) => value.trim())?.trim();
    const id = `rec-similar-${slugify(topSeed.title)}`;
    if (!usedIds.has(id)) {
      usedIds.add(id);
      specs.push({
        id,
        title: `Because you listened to ${topSeed.title}`,
        query: topSeed.title,
        genre,
        excludeTitleKey: normalizeKey(topSeed.title),
        excludeLibraryId: topSeed.id,
      });
    }
  }

  return specs;
}

async function resolveRecommendationRow(
  spec: RecommendationSpec,
  abs: ListenerLibrary,
  spokarr: Discovery,
  token: string,
  baseAbsCandidates: AbsMatchCandidate[],
  progress: Map<string, AbsUserProgress>,
  local: boolean
): Promise<HomeRow | null> {
  const catalogSearch = async () => {
    if (spec.genre) {
      const genreResults = await spokarr.search('', 20, { genre: spec.genre }).catch(() => []);
      if (genreResults.length > 0) return genreResults;
    }
    return spokarr.search(spec.query, 20).catch(() => []);
  };
  const [spokarrRaw, absRaw] = await Promise.all([
    catalogSearch(),
    abs.searchLibrary(token, spec.genre ?? spec.query).catch(() => []),
  ]);

  const absCandidates: AbsMatchCandidate[] = [
    ...baseAbsCandidates,
    ...toAbsMatchCandidates(absRaw),
  ];

  const candidates = local ? mergeAndAnnotateCatalog(spokarrRaw,absRaw,progress)
    : groupCatalogBooks(spokarrRaw, absCandidates);
  let items = candidates.filter(
    (book) =>
      normalizeKey(book.title) !== spec.excludeTitleKey &&
      book.libraryItemId !== spec.excludeLibraryId &&
      !(book.libraryItemId && progress.get(book.libraryItemId)?.isFinished)
  );

  if (spec.seriesFilter) {
    const seriesTitle = spec.seriesFilter;
    const seriesKey = normalizeKey(seriesTitle);
    const afterSequence = spec.afterSequence;
    items = items
      .filter((book) => {
        if (!book.series.some((series) => normalizeKey(series.title) === seriesKey)) return false;
        if (afterSequence === undefined) return true;
        const sequence = parseSeq(book, seriesKey);
        return Number.isFinite(sequence) && sequence > afterSequence;
      })
      .sort((a, b) => parseSeq(a, seriesKey) - parseSeq(b, seriesKey));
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
  abs: ListenerLibrary,
  spokarr: Discovery,
  token: string,
  local = false
): Promise<HomeFeed> {
  const [shelves, discoverRaw, progress] = await Promise.all([
    abs.getHomeShelves(token),
    spokarr.discover().catch(() => []),
    abs.getMeProgress(token).catch(() => new Map<string, AbsUserProgress>()),
  ]);

  const historySeeds = await gatherHistorySeeds(
    abs,
    token,
    shelves.continueListening,
    progress
  );
  const baseAbsCandidates = toAbsCandidates(historySeeds);

  const specs = buildRecommendationSpecs(historySeeds);
  const resolvedRows = await Promise.all(
    specs.map((spec) =>
      resolveRecommendationRow(spec, abs, spokarr, token, baseAbsCandidates, progress, local)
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

  if (local) {
    const all = await abs.getLibraryItems(token,24);
    const books = mergeAndAnnotateCatalog([], [...all].reverse(), progress);
    if (books.length) discoverRows.unshift({ id: 'library', title: 'Your library', items: books.slice(0, 24) });
  }

  return {
    continueListening: shelves.continueListening,
    recommendationRows,
    discoverRows,
  };
}
