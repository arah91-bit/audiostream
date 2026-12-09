import type { CatalogBook, Edition } from '@audiostream/shared';
import type { SpokarrBook } from '../clients/spokarr.js';

const DRAMATIZED_RE =
  /dramatiz(?:ed|ation)|\bgraphic\s*audio\b|[\(\[]GA[\)\]]/i;
const PART_RE = /\s*[\(\[]?\s*(?:part\s*)?(\d+)\s*of\s*(\d+)\s*[\)\]]?/i;
const FORMAT_RE =
  /\s*[\(\[]\s*(?:dramatiz\w*(?:\s+adaptation)?|GA|unabridged|abridged)\s*[\)\]]/gi;
const SERIES_COLON_RE = /:\s*[^:]+,\s*Book\s*\d+$/i;

export function stripReleaseNoise(text: string): string {
  if (!text) return '';
  let out = text.replace(FORMAT_RE, '');
  out = out.replace(PART_RE, '');
  out = out.replace(SERIES_COLON_RE, '');
  return out.replace(/^[\s\-:,;]+|[\s\-:,;]+$/g, '');
}

export function normalizeKey(text: string): string {
  return text
    .toLowerCase()
    .normalize('NFKD')
    .replace(/([a-z])[\u0300-\u036f]+/g, '$1')
    .replace(/[^\p{L}\p{N}\p{M}]+/gu, '')
    .normalize('NFC');
}

export function catalogBookId(title: string, primaryAuthor: string): string {
  return `${normalizeKey(primaryAuthor)}::${normalizeKey(title)}`;
}

export function editionId(asin?: string | null, libraryItemId?: string | null): string | undefined {
  const normalizedAsin = asin?.trim().toUpperCase();
  if (normalizedAsin) return `edition::asin::${normalizedAsin}`;
  if (libraryItemId) return `edition::abs::${libraryItemId}`;
}

export function withEditionIds(book: CatalogBook): CatalogBook {
  const addId = (edition: Edition): Edition => {
    if (!edition || edition.id) return edition;
    const asin = book.id.startsWith('abs::') ? null : edition.asins?.[0];
    const id = editionId(asin, edition.libraryItemId);
    return id ? { ...edition, id } : edition;
  };

  return {
    ...book,
    defaultEdition: addId(book.defaultEdition),
    editions: book.editions.map(addId),
  };
}

function legacyNormalizeKey(text: string): string {
  return text.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '');
}

export function upgradeCatalogBookId(book: CatalogBook): CatalogBook {
  const author = book.authors?.[0];
  if (typeof book.title !== 'string' || (author !== undefined && typeof author !== 'string')) {
    return book;
  }
  const legacyAuthor = legacyNormalizeKey(author ?? '');
  // The catalog stores the title after stripping release noise, unless stripping
  // left it empty. Keep IDs that originated elsewhere (e.g. abs:: and grab::).
  const title = book.id === `${legacyAuthor}::${legacyNormalizeKey(book.title)}`
    ? book.title
    : stripReleaseNoise(book.title);
  if (book.id !== `${legacyAuthor}::${legacyNormalizeKey(title)}`) return book;

  const id = catalogBookId(title, author ?? '');
  return id === book.id ? book : { ...book, id };
}

export function extractPartInfo(title: string): {
  partNumber: number;
  totalParts: number;
} | null {
  const m = title.match(PART_RE);
  if (!m) return null;
  const partNumber = Number(m[1]);
  const totalParts = Number(m[2]);
  if (!partNumber || !totalParts || partNumber > totalParts) return null;
  return { partNumber, totalParts };
}

function partMatchKey(groupKey: string, part: ReturnType<typeof extractPartInfo>): string {
  return part ? `${groupKey}::${part.partNumber}of${part.totalParts}` : groupKey;
}

export function isGraphicAudioBook(book: SpokarrBook): boolean {
  const haystack = [
    book.title,
    book.subtitle ?? '',
    book.publisher ?? '',
    ...(book.narrators ?? []),
  ].join(' ');
  return DRAMATIZED_RE.test(haystack);
}

export function isUsaBook(book: SpokarrBook): boolean {
  if (book.region) {
    return book.region.toLowerCase() === 'us';
  }
  // Spokarr queries audible.com (US) by default unless region is non-US.
  return true;
}

export function compareEditions(a: Edition, b: Edition): number {
  if (a.isGraphicAudio !== b.isGraphicAudio) {
    return a.isGraphicAudio ? -1 : 1;
  }
  if (a.isUnabridged !== b.isUnabridged) {
    return a.isUnabridged ? -1 : 1;
  }
  if (a.isUsaRegion !== b.isUsaRegion) {
    return a.isUsaRegion ? -1 : 1;
  }
  const dateA = a.releaseDate ?? '';
  const dateB = b.releaseDate ?? '';
  if (dateA !== dateB) {
    return dateB.localeCompare(dateA);
  }
  return 0;
}

export interface AbsMatchCandidate {
  id: string;
  title: string;
  authorName: string;
  asin?: string | null;
}

export function libraryMatch(absMatches: AbsMatchCandidate[]) {
  const absByKey = new Map<string, string>();
  const absByAsin = new Map<string, string>();
  for (const item of absMatches) {
    const part = extractPartInfo(item.title);
    const groupKey = catalogBookId(stripReleaseNoise(item.title), item.authorName);
    const key = partMatchKey(groupKey, part);
    if (!absByKey.has(key)) {
      absByKey.set(key, item.id);
    }
    const asin = item.asin?.trim().toUpperCase();
    if (asin && !absByAsin.has(asin)) {
      absByAsin.set(asin, item.id);
    }
  }

  return (asin: string, groupKey: string, part: ReturnType<typeof extractPartInfo>) =>
    absByAsin.get(asin.trim().toUpperCase()) ?? absByKey.get(partMatchKey(groupKey, part)) ?? null;
}

export function groupCatalogBooks(
  spokarrBooks: SpokarrBook[],
  absMatches: AbsMatchCandidate[] = []
): CatalogBook[] {
  const match = libraryMatch(absMatches);
  const bookGroups = new Map<string, SpokarrBook[]>();
  for (const b of spokarrBooks) {
    const baseTitle = stripReleaseNoise(b.title);
    const primaryAuthor = b.authors?.[0] ?? '';
    const key = catalogBookId(baseTitle, primaryAuthor);
    const list = bookGroups.get(key) ?? [];
    list.push(b);
    bookGroups.set(key, list);
  }

  const results: CatalogBook[] = [];

  for (const [groupKey, rawItems] of bookGroups.entries()) {
    // Sub-group multi-part GraphicAudio splits vs standalone editions
    const editionBuckets = new Map<string, SpokarrBook[]>();
    for (const item of rawItems) {
      const isGA = isGraphicAudioBook(item);
      const part = extractPartInfo(item.title);
      const bucketKey =
        isGA && part
          ? `ga-split::${part.totalParts}::${normalizeKey(item.publisher ?? 'ga')}::${item.region?.toLowerCase() ?? 'us'}`
          : `single::${item.asin}`;
      const bucket = editionBuckets.get(bucketKey) ?? [];
      bucket.push(item);
      editionBuckets.set(bucketKey, bucket);
    }

    const editions: Edition[] = [];
    for (const parts of editionBuckets.values()) {
      parts.sort((x, y) => {
        const px = extractPartInfo(x.title)?.partNumber ?? 1;
        const py = extractPartInfo(y.title)?.partNumber ?? 1;
        return px - py;
      });
      const first = parts[0];
      const isGraphicAudio = isGraphicAudioBook(first);
      const part = extractPartInfo(first.title);
      const isMultipart = isGraphicAudio && part !== null && part.totalParts > 1;
      if (isMultipart && part.partNumber !== 1) continue;

      const absIdFromSpokarr =
        first.status?.state === 'available' ? first.status.absId : null;
      // Multipart catalog status can refer to a separate import of just one part.
      const absId = isMultipart ? null :
        absIdFromSpokarr ??
        match(first.asin, groupKey, part);

      const orderedParts = isMultipart
        ? parts.filter((entry, index) =>
            index === 0 || extractPartInfo(entry.title)?.partNumber !== extractPartInfo(parts[index - 1].title)?.partNumber)
        : parts;

      const totalMinutes = orderedParts.reduce(
        (sum, p) => sum + (p.minutes ?? 0),
        0
      );

      editions.push({
        id: editionId(first.asin),
        asins: orderedParts.map((p) => p.asin),
        primaryAsin: first.asin,
        title: stripReleaseNoise(first.title) || first.title,
        narrators: first.narrators ?? [],
        isGraphicAudio,
        isUnabridged: first.abridged !== true,
        isUsaRegion: isUsaBook(first),
        releaseDate: first.release ?? null,
        bitrateKbps: first.bitrateKbps ?? null,
        audioFormat: first.audioFormat ?? null,
        ...(isMultipart ? { partNumbers: orderedParts.map((entry) => extractPartInfo(entry.title)!.partNumber) } : {}),
        minutes: totalMinutes > 0 ? totalMinutes : null,
        partCount: isMultipart ? part.totalParts : parts.length,
        coverUrl: first.cover ?? first.coverSmall ?? null,
        publisher: first.publisher?.trim() || null,
        libraryItemId: absId,
      });
    }

    if (editions.length === 0) continue;

    editions.sort((a, b) =>
      Number(a.asins.length < a.partCount) - Number(b.asins.length < b.partCount) || compareEditions(a, b));
    const defaultEdition = editions[0];
    const rep = rawItems[0];
    const matchedLibraryId =
      editions.find((e) => e.libraryItemId)?.libraryItemId ?? null;

    const genres = Array.from(
      new Set(
        rawItems
          .flatMap((r) => [...(r.categories ?? []), ...(r.genres ?? [])])
          .map((g) => g.trim())
          .filter(Boolean)
      )
    );

    const primaryRaw =
      rawItems.find((r) => r.asin === defaultEdition.primaryAsin) ?? rep;
    const ratingCandidate =
      [primaryRaw, ...rawItems].find(
        (r) => typeof r.rating === 'number' && Number.isFinite(r.rating)
      )?.rating ?? null;

    results.push({
      id: groupKey,
      title: stripReleaseNoise(rep.title) || rep.title,
      subtitle: rep.subtitle ?? null,
      authors: rep.authors ?? [],
      series: (rep.series ?? []).map((s) => ({
        title: s.title,
        seq: s.seq ?? null,
      })),
      summary: rep.summary ?? null,
      coverUrl: matchedLibraryId
        ? `/api/covers/${matchedLibraryId}`
        : defaultEdition.coverUrl,
      publisher: defaultEdition.publisher ?? (rep.publisher?.trim() || null),
      genres,
      rating: ratingCandidate,
      inLibrary: Boolean(matchedLibraryId),
      libraryItemId: matchedLibraryId,
      defaultEdition,
      editions,
    });
  }

  return results;
}
