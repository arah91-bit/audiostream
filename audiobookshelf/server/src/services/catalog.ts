import {
  compareNatural,
  parseSeriesLabel,
  splitGenreSegments,
  type CatalogBook,
} from '@audiostream/shared';
import {
  normalizeAbsMetadata,
  type AbsClient,
  type AbsRawItem,
  type AbsUserProgress,
} from '../clients/abs.js';
import type { GroupingCorrectionStore } from '../db/grouping-correction-store.js';
import type { SpokarrBook } from '../clients/spokarr.js';
import {
  catalogBookId,
  editionId,
  extractPartInfo,
  groupCatalogBooks,
  normalizeKey,
  type AbsMatchCandidate,
} from './grouping.js';

import {
  discoveryDisplayTitle,
  discoveryPartitionKey,
  groupDiscoveryBooks,
  type DiscoveryCandidate,
} from './discovery-grouping.js';

export interface OptionalCatalog {
  readonly provider?: string;
  search(query: string): Promise<DiscoveryCandidate[]>;
}

/** Candidates here have already been filtered to the same ordered ASIN list. */
export function confirmedRecording(matches: DiscoveryCandidate[]): DiscoveryCandidate | null {
  if (matches.length <= 1) return matches[0] ?? null;
  const castKey = (candidate: DiscoveryCandidate) => JSON.stringify(
    [...new Set(candidate.book.defaultEdition.narrators.map(normalizeKey).filter(Boolean))].sort()
  );
  const cast = castKey(matches[0]);
  if (cast === '[]' || matches.some(candidate => castKey(candidate) !== cast)) return null;
  return matches[0];
}

export async function searchOptionalCatalogs(
  catalogs: readonly OptionalCatalog[],
  query: string,
  onError?: (err: unknown) => void,
): Promise<DiscoveryCandidate[]> {
  const results = await Promise.all(catalogs.map((catalog) => catalog.search(query).catch((err) => {
    onError?.(err);
    return [];
  })));
  return results.flat();
}

export async function searchDiscoveryLibrary(
  abs: Pick<AbsClient, 'searchLibrary' | 'getLibraryItems'>,
  token: string,
  query: string,
): Promise<AbsRawItem[]> {
  const items = await abs.searchLibrary(token, query, { include: 'series' }).catch((err) => ({ err }));
  const key = normalizeKey(query);
  const matchesTitle = ({ media }: AbsRawItem) => normalizeKey(
    [media?.metadata?.title, media?.metadata?.subtitle].filter(Boolean).join(' '),
  ).includes(key);
  if (!Array.isArray(items)) {
    if (!abs.getLibraryItems) throw items.err;
    if (!key) throw items.err;
    return (await abs.getLibraryItems(token, 500, undefined, true)).filter(matchesTitle);
  }
  // A series hit is complete even when the individual titles omit its name.
  const matched = items.some(item => matchesTitle(item) ||
    normalizeAbsMetadata(item.media?.metadata).series.some(s => normalizeKey(s.title) === key));
  // Audiobookshelf search can miss punctuation and subtitle variants.
  const fallback = key && !matched
    ? (await abs.getLibraryItems?.(token).catch(() => []) ?? []).filter(matchesTitle)
    : [];
  return dedupeAbsItems([...items, ...fallback]);
}

export function libraryDiscoveryCandidates(items: AbsRawItem[]): DiscoveryCandidate[] {
  return items.map((item) => ({
    book: buildUnmatchedAbsCatalogBook(item),
    language: item.media?.metadata?.language,
  }));
}

export function spokarrDiscoveryCandidates(items: SpokarrBook[]): DiscoveryCandidate[] {
  const batches = new Map<string, SpokarrBook[]>();
  for (const item of items) {
    const title = discoveryDisplayTitle(item.title, item.subtitle);
    const workKey = catalogBookId(title, item.authors?.[0] ?? '');
    const series = item.series?.map(({ title, seq }) => ({ title, seq: seq ?? null }));
    const partition = discoveryPartitionKey(item.title, item.subtitle, item.language, series);
    const key = `${workKey}::${partition}`;
    const batch = batches.get(key) ?? [];
    // A catalog status cannot establish access to an Audiobookshelf item.
    if (!batch.some(({ asin }) => asin.trim().toUpperCase() === item.asin.trim().toUpperCase())) {
      batch.push({ ...item, status: undefined });
    }
    batches.set(key, batch);
  }
  return [...batches.values()].flatMap((batch) => {
    const { title: sourceTitle, subtitle, language } = batch[0];
    return groupCatalogBooks(batch).map((book) => ({
      book: { ...book, title: discoveryDisplayTitle(sourceTitle, subtitle) },
      language,
      sourceTitle,
    }));
  });
}

export function mergeDiscoverySearch(
  absItems: AbsRawItem[],
  spokarrItems: SpokarrBook[],
  additional: DiscoveryCandidate[] = [],
  corrections?: GroupingCorrectionStore,
): CatalogBook[] {
  return groupDiscoveryBooks(discoverySearchCandidates(absItems, spokarrItems, additional), corrections)
    .map((book) => ({ ...book, progress: book.progress ?? null }));
}

export function browseCatalogBooks(library: AbsRawItem[], recordings: SpokarrBook[], corrections?: GroupingCorrectionStore) {
  const order = new Map(recordings.map((recording, index) => [recording.asin, index]));
  return groupDiscoveryBooks(discoverySearchCandidates(library, recordings, []), corrections, order);
}

export function discoverySearchCandidates(
  absItems: AbsRawItem[],
  spokarrItems: SpokarrBook[],
  additional: DiscoveryCandidate[],
): DiscoveryCandidate[] {
  return [
    ...libraryDiscoveryCandidates(absItems),
    ...spokarrDiscoveryCandidates(spokarrItems),
    ...additional,
  ];
}

export function dedupeAbsItems(items: AbsRawItem[]): AbsRawItem[] {
  const seen = new Set<string>();
  const out: AbsRawItem[] = [];
  for (const item of items) {
    if (!item || seen.has(item.id)) continue;
    seen.add(item.id);
    out.push(item);
  }
  return out;
}

export function toAbsMatchCandidates(items: AbsRawItem[]): AbsMatchCandidate[] {
  const seen = new Set<string>();
  const candidates: AbsMatchCandidate[] = [];
  for (const item of items) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    const norm = normalizeAbsMetadata(item.media?.metadata);
    candidates.push({
      id: item.id,
      title: item.media?.metadata?.title ?? '',
      asin: norm.asin,
      authorName: norm.authors[0] ?? (norm.authorName !== 'Unknown Author' ? norm.authorName : ''),
    });
  }
  return candidates;
}

/** Refresh Play targets on retained Browse picks outside the current catalog result window. */
export function retainedBookAvailability(candidates: AbsMatchCandidate[]) {
  const byAsin = new Map(candidates.filter(item => item.asin).map(item => [item.asin!.trim().toUpperCase(), item.id]));
  const ids = new Set(candidates.map(item => item.id));
  return (book: CatalogBook): CatalogBook => {
    const editions = (book.editions.length ? book.editions : [book.defaultEdition]).map(edition => {
      let libraryItemId = edition.libraryItemId;
      if (!libraryItemId || !ids.has(libraryItemId)) {
        libraryItemId = edition.partCount === 1 && edition.asins.length
          ? byAsin.get(edition.primaryAsin.trim().toUpperCase()) ?? null : null;
      }
      return { ...edition, libraryItemId };
    });
    const libraryItemId = editions.find(edition => edition.libraryItemId)?.libraryItemId ?? null;
    const defaultEdition = editions.find(edition => edition.id === book.defaultEdition.id) ?? editions[0];
    return {
      ...book, editions, defaultEdition, libraryItemId, inLibrary: Boolean(libraryItemId),
      coverUrl: libraryItemId ? '/api/covers/' + libraryItemId : defaultEdition.coverUrl,
    };
  };
}

export function buildUnmatchedAbsCatalogBook(item: AbsRawItem): CatalogBook {
  const norm = normalizeAbsMetadata(item.media?.metadata);
  const isGraphicAudio = /graphic\s*audio|dramatiz/i.test(
    `${norm.title} ${norm.narratorName ?? ''} ${norm.publisher ?? ''}`,
  );
  const part = isGraphicAudio ? extractPartInfo(norm.title) : null;
  const libraryItemId = part && part.totalParts > 1 ? null : item.id;
  const minutes = item.media?.duration
    ? Math.round(item.media.duration / 60)
    : null;

  return {
    id: `abs::${item.id}`,
    title: norm.title,
    subtitle: norm.subtitle,
    authors: norm.authors.length > 0 ? norm.authors : ['Unknown Author'],
    series: norm.series,
    summary: null,
    coverUrl: `/api/covers/${item.id}`,
    publisher: norm.publisher,
    genres: norm.genres,
    rating: null,
    inLibrary: Boolean(libraryItemId),
    libraryItemId,
    defaultEdition: {
      id: editionId(null, item.id),
      asins: norm.asin ? [norm.asin] : [],
      primaryAsin: norm.asin ?? item.id,
      title: norm.title,
      narrators: norm.narrators,
      isGraphicAudio,
      isUnabridged: true,
      isUsaRegion: true,
      releaseDate: norm.releaseDate,
      minutes,
      partCount: part?.totalParts ?? 1,
      ...(part ? { partNumbers: [part.partNumber] } : {}),
      coverUrl: `/api/covers/${item.id}`,
      publisher: norm.publisher,
      libraryItemId,
    },
    editions: [],
  };
}

export function mergeAndAnnotateCatalog(
  spokarrRaw: SpokarrBook[],
  absRaw: AbsRawItem[],
  progressMap: Map<string, AbsUserProgress>,
  extraAbsMatchItems: AbsRawItem[] = []
): CatalogBook[] {
  const absCandidates = toAbsMatchCandidates([
    ...absRaw,
    ...extraAbsMatchItems,
  ]);

  const catalog = groupCatalogBooks(spokarrRaw, absCandidates);
  const matchedIds = new Set(
    catalog.flatMap((book) => book.editions.map((edition) => edition.libraryItemId))
  );

  for (const item of absRaw) {
    if (matchedIds.has(item.id)) continue;
    catalog.unshift(buildUnmatchedAbsCatalogBook(item));
  }

  return catalog.map((book) => {
    const prog = book.libraryItemId
      ? progressMap.get(book.libraryItemId) ?? null
      : null;
    return {
      ...book,
      progress: prog
        ? {
            currentTime: prog.currentTime,
            duration: prog.duration,
            progress: prog.progress,
            isFinished: prog.isFinished,
            lastUpdate: prog.lastUpdate,
          }
        : null,
    };
  });
}

function matchesEntityToken(rawValue: string, targetKey: string): boolean {
  if (!targetKey) return false;
  if (normalizeKey(rawValue) === targetKey) return true;
  return rawValue
    .split(/[,;/]+/)
    .some((part) => normalizeKey(part) === targetKey);
}

export function filterAuthorCatalogInputs(
  authorName: string,
  spokarrRaw: SpokarrBook[],
  absRaw: AbsRawItem[]
): { spokarr: SpokarrBook[]; abs: AbsRawItem[] } {
  const targetKey = normalizeKey(authorName);
  const spokarr = spokarrRaw.filter((b) =>
    (b.authors ?? []).some((a) => matchesEntityToken(a, targetKey))
  );
  const abs = absRaw.filter((item) =>
    normalizeAbsMetadata(item.media?.metadata).authors.some((a) =>
      matchesEntityToken(a, targetKey)
    )
  );
  return { spokarr, abs };
}

export function filterSeriesCatalogInputs(
  seriesTitle: string,
  spokarrRaw: SpokarrBook[],
  absRaw: AbsRawItem[]
): { spokarr: SpokarrBook[]; abs: AbsRawItem[] } {
  const targetKey = normalizeKey(seriesTitle);
  const spokarr = spokarrRaw.filter((b) =>
    (b.series ?? []).some((s) => normalizeKey(s.title) === targetKey)
  );
  const abs = absRaw.filter((item) =>
    normalizeAbsMetadata(item.media?.metadata).series.some(
      (s) => normalizeKey(s.title) === targetKey
    )
  );
  return { spokarr, abs };
}

export function filterNarratorCatalogInputs(
  narratorName: string,
  spokarrRaw: SpokarrBook[],
  absRaw: AbsRawItem[]
): { spokarr: SpokarrBook[]; abs: AbsRawItem[] } {
  const targetKey = normalizeKey(narratorName);
  const spokarr = spokarrRaw.filter((b) =>
    (b.narrators ?? []).some((n) => matchesEntityToken(n, targetKey))
  );
  const abs = absRaw.filter((item) =>
    normalizeAbsMetadata(item.media?.metadata).narrators.some((n) =>
      matchesEntityToken(n, targetKey)
    )
  );
  return { spokarr, abs };
}

export function filterPublisherCatalogInputs(
  publisherName: string,
  spokarrRaw: SpokarrBook[],
  absRaw: AbsRawItem[]
): { spokarr: SpokarrBook[]; abs: AbsRawItem[] } {
  const targetKey = normalizeKey(publisherName);
  const spokarr = spokarrRaw.filter(
    (b) => normalizeKey(b.publisher ?? '') === targetKey
  );
  const abs = absRaw.filter(
    (item) =>
      normalizeKey(normalizeAbsMetadata(item.media?.metadata).publisher ?? '') ===
      targetKey
  );
  return { spokarr, abs };
}

function genreLabelsMatch(labels: string[], targetKey: string): boolean {
  if (!targetKey) return false;
  return labels.some((raw) => {
    if (normalizeKey(raw) === targetKey) return true;
    return splitGenreSegments(raw).some((seg) => normalizeKey(seg) === targetKey);
  });
}

export function filterGenreCatalogInputs(
  genreName: string,
  spokarrRaw: SpokarrBook[],
  absRaw: AbsRawItem[]
): { spokarr: SpokarrBook[]; abs: AbsRawItem[] } {
  const targetKey = normalizeKey(genreName);
  const spokarr = spokarrRaw.filter((b) =>
    genreLabelsMatch([...(b.categories ?? []), ...(b.genres ?? [])], targetKey)
  );
  const abs = absRaw.filter((item) =>
    genreLabelsMatch(normalizeAbsMetadata(item.media?.metadata).genres, targetKey)
  );
  return { spokarr, abs };
}

function getSeriesSeqEntry(
  book: CatalogBook,
  targetSeriesKey: string
): { numeric: number; raw: string } {
  const match =
    book.series.find((s) => normalizeKey(s.title) === targetSeriesKey) ??
    book.series[0];
  const rawSeq = match?.seq?.trim() ?? '';
  if (!rawSeq) return { numeric: Number.POSITIVE_INFINITY, raw: '' };
  const numMatch = rawSeq.match(/\d+(?:\.\d+)?/);
  if (!numMatch) return { numeric: Number.POSITIVE_INFINITY, raw: rawSeq };
  const parsed = Number.parseFloat(numMatch[0]);
  return {
    numeric: Number.isFinite(parsed) ? parsed : Number.POSITIVE_INFINITY,
    raw: rawSeq,
  };
}

export function sortSeriesCatalogBooks(
  books: CatalogBook[],
  seriesTitle: string
): CatalogBook[] {
  const targetKey = normalizeKey(seriesTitle);
  return [...books].sort((a, b) => {
    const seqA = getSeriesSeqEntry(a, targetKey);
    const seqB = getSeriesSeqEntry(b, targetKey);
    if (seqA.numeric !== seqB.numeric) return seqA.numeric - seqB.numeric;
    if (seqA.raw !== seqB.raw) {
      if (!seqA.raw) return 1;
      if (!seqB.raw) return -1;
      const seqCmp = compareNatural(seqA.raw, seqB.raw);
      if (seqCmp !== 0) return seqCmp;
    }
    return compareNatural(a.title, b.title);
  });
}
