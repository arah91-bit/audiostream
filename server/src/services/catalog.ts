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
import type { SpokarrBook, SpokarrClient } from '../clients/spokarr.js';
import {
  groupCatalogBooks,
  normalizeKey,
  type AbsMatchCandidate,
} from './grouping.js';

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
      authorName: norm.authors[0] ?? (norm.authorName !== 'Unknown Author' ? norm.authorName : ''),
    });
  }
  return candidates;
}

export function buildUnmatchedAbsCatalogBook(item: AbsRawItem): CatalogBook {
  const norm = normalizeAbsMetadata(item.media?.metadata);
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
    inLibrary: true,
    libraryItemId: item.id,
    defaultEdition: {
      asins: norm.asin ? [norm.asin] : [],
      primaryAsin: norm.asin ?? item.id,
      title: norm.title,
      narrators: norm.narrators,
      isGraphicAudio: /graphic\s*audio|dramatiz/i.test(
        `${norm.title} ${norm.narratorName ?? ''}`
      ),
      isUnabridged: true,
      isUsaRegion: true,
      releaseDate: norm.releaseDate,
      minutes,
      partCount: 1,
      coverUrl: `/api/covers/${item.id}`,
      publisher: norm.publisher,
      libraryItemId: item.id,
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
    catalog.map((c) => c.libraryItemId).filter(Boolean)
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


export async function loadSeriesCatalog(
  abs: AbsClient,
  spokarr: SpokarrClient,
  token: string,
  series: string,
  progressMap: Promise<Map<string, AbsUserProgress>> = Promise.resolve(new Map())
): Promise<CatalogBook[]> {
  const [absRaw, spokarrRaw, progress] = await Promise.all([
    abs.searchLibrary(token, series).catch(() => []),
    spokarr.search(series, 100).catch(() => []),
    progressMap,
  ]);
  const filtered = filterSeriesCatalogInputs(series, spokarrRaw, absRaw);
  return sortSeriesCatalogBooks(
    mergeAndAnnotateCatalog(filtered.spokarr, filtered.abs, progress),
    series
  );
}
