import { parseSeriesLabel, type CatalogBook } from '@audiostream/shared';
import type { AbsRawItem, AbsUserProgress } from '../clients/abs.js';
import type { SpokarrBook } from '../clients/spokarr.js';
import {
  groupCatalogBooks,
  normalizeKey,
  type AbsMatchCandidate,
} from './grouping.js';

export function toAbsMatchCandidates(items: AbsRawItem[]): AbsMatchCandidate[] {
  const seen = new Set<string>();
  const candidates: AbsMatchCandidate[] = [];
  for (const item of items) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    candidates.push({
      id: item.id,
      title: item.media?.metadata?.title ?? '',
      authorName: item.media?.metadata?.authorName ?? '',
    });
  }
  return candidates;
}

export function buildUnmatchedAbsCatalogBook(item: AbsRawItem): CatalogBook {
  const meta = item.media?.metadata ?? {};
  const title = meta.title ?? 'Untitled';
  const author = meta.authorName ?? 'Unknown Author';
  const minutes = item.media?.duration
    ? Math.round(item.media.duration / 60)
    : null;
  const parsedSeries = meta.seriesName
    ? [parseSeriesLabel(meta.seriesName)]
    : [];

  return {
    id: `abs::${item.id}`,
    title,
    subtitle: meta.subtitle ?? null,
    authors: [author],
    series: parsedSeries,
    summary: null,
    coverUrl: `/api/covers/${item.id}`,
    inLibrary: true,
    libraryItemId: item.id,
    defaultEdition: {
      asins: meta.asin ? [meta.asin] : [],
      primaryAsin: meta.asin ?? item.id,
      title,
      narrators: meta.narratorName ? [meta.narratorName] : [],
      isGraphicAudio: /graphic\s*audio|dramatiz/i.test(
        `${title} ${meta.narratorName ?? ''}`
      ),
      isUnabridged: true,
      isUsaRegion: true,
      releaseDate: null,
      minutes,
      partCount: 1,
      coverUrl: `/api/covers/${item.id}`,
      libraryItemId: item.id,
    },
    editions: [],
  };
}

export function mergeAndAnnotateCatalog(
  spokarrRaw: SpokarrBook[],
  absRaw: AbsRawItem[],
  progressMap: Map<string, AbsUserProgress>
): CatalogBook[] {
  const absCandidates = toAbsMatchCandidates(absRaw);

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

export function filterAuthorCatalogInputs(
  authorName: string,
  spokarrRaw: SpokarrBook[],
  absRaw: AbsRawItem[]
): { spokarr: SpokarrBook[]; abs: AbsRawItem[] } {
  const targetKey = normalizeKey(authorName);
  const spokarr = spokarrRaw.filter((b) =>
    (b.authors ?? []).some((a) => normalizeKey(a) === targetKey)
  );
  const abs = absRaw.filter((item) => {
    const rawAuthor = item.media?.metadata?.authorName ?? '';
    return rawAuthor
      .split(',')
      .some((a) => normalizeKey(a) === targetKey);
  });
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
  const abs = absRaw.filter((item) => {
    const rawSeries = item.media?.metadata?.seriesName ?? '';
    if (!rawSeries) return false;
    return rawSeries
      .split(',')
      .some((entry) => normalizeKey(parseSeriesLabel(entry).title) === targetKey);
  });
  return { spokarr, abs };
}

function getSeriesSequence(book: CatalogBook, targetSeriesKey: string): number {
  const match =
    book.series.find((s) => normalizeKey(s.title) === targetSeriesKey) ??
    book.series[0];
  const rawSeq = match?.seq?.trim();
  if (!rawSeq) return Number.POSITIVE_INFINITY;
  const numMatch = rawSeq.match(/\d+(?:\.\d+)?/);
  if (!numMatch) return Number.POSITIVE_INFINITY;
  const parsed = Number.parseFloat(numMatch[0]);
  return Number.isFinite(parsed) ? parsed : Number.POSITIVE_INFINITY;
}

export function sortSeriesCatalogBooks(
  books: CatalogBook[],
  seriesTitle: string
): CatalogBook[] {
  const targetKey = normalizeKey(seriesTitle);
  return [...books].sort((a, b) => {
    const seqA = getSeriesSequence(a, targetKey);
    const seqB = getSeriesSequence(b, targetKey);
    if (seqA !== seqB) return seqA - seqB;
    return a.title.localeCompare(b.title);
  });
}
