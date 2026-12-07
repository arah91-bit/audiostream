import type { CatalogBook, Edition } from '@audiostream/shared';
import {
  catalogBookId,
  compareEditions,
  normalizeKey,
  stripReleaseNoise,
} from './grouping.js';

/** Each adapter supplies a library copy or verified catalog editions. */
export interface DiscoveryCandidate {
  book: CatalogBook;
  language?: string | null;
  /** Original source title when the adapter has removed release labels. */
  sourceTitle?: string;
}

const languageNames = new Intl.DisplayNames(['en'], { type: 'language', fallback: 'none' });
const collectionPattern =
  /\b(?:vol(?:ume)?s?\.?|books?)\s*(\d+(?:\s*(?:[-–&]|to|and|of)\s*\d+)?|[ivxlcdm]+)\b|\b(omnibus|box(?:ed)? set|anthology|collection)\b/gi;

function workLanguage(language?: string | null): string {
  const value = language?.trim().toLowerCase() ?? '';
  const tag = value.match(/^[a-z]{2,3}(?:[-_][a-z0-9]{2,8})*$/)?.[0];
  const code = tag?.split(/[-_]/)[0];
  return normalizeKey((code && languageNames.of(code)) || value);
}

function workScope(title: string, subtitle?: string | null): string {
  const scope = [...`${title} ${subtitle ?? ''}`.matchAll(collectionPattern)].map(
    ([label, sequence, collection]) => {
      if (collection) return normalizeKey(collection);
      const kind = /^book/i.test(label) ? 'book' : 'volume';
      const number = sequence.replace(/\s*(?:[-–&]|to|and|of)\s*/giu, ' to ');
      return `${kind}${normalizeKey(number)}`;
    }
  );
  return [...new Set(scope)].sort().join('::');
}

// Keep editions that differ on explicit work metadata apart before the
// existing Spokarr adapter assembles multipart recordings.
export function discoveryPartitionKey(
  title: string,
  subtitle?: string | null,
  language?: string | null,
  series: CatalogBook['series'] = []
): string {
  const sequences = series
    .filter(({ seq }) => seq)
    .map(({ title: name, seq }) => `${normalizeKey(name)}:${seq}`)
    .sort();
  return JSON.stringify([workLanguage(language), workScope(title, subtitle), sequences]);
}

function workAuthor(author?: string): string {
  const inverted = author?.match(/^([^,]+),\s*([^,]+)$/);
  return normalizeKey(inverted ? `${inverted[2]} ${inverted[1]}` : author ?? '');
}

export function discoveryDisplayTitle(title: string, subtitle?: string | null): string {
  const cleaned = stripReleaseNoise(title) || title;
  return workScope(cleaned, subtitle) === workScope(title, subtitle) ? cleaned : title;
}

function workTitle(book: CatalogBook) {
  const title = discoveryDisplayTitle(book.title, book.subtitle);
  const [base, ...suffix] = title.split(/:|\s+[-–—]\s+/);
  return {
    full: normalizeKey(title),
    base: normalizeKey(base),
    subtitle: normalizeKey(suffix.join(':') || book.subtitle || ''),
  };
}

function sameWork(a: DiscoveryCandidate, b: DiscoveryCandidate): boolean {
  const author = workAuthor(a.book.authors[0]);
  if (!author || author === 'unknownauthor' || author !== workAuthor(b.book.authors[0])) {
    return false;
  }

  const languageA = workLanguage(a.language);
  const languageB = workLanguage(b.language);
  if (languageA && languageB && languageA !== languageB) return false;
  if (workScope(a.sourceTitle ?? a.book.title, a.book.subtitle) !==
      workScope(b.sourceTitle ?? b.book.title, b.book.subtitle)) return false;

  const conflictingSeries = a.book.series.some((left) =>
    left.seq && b.book.series.some((right) =>
      right.seq && normalizeKey(left.title) === normalizeKey(right.title) && left.seq !== right.seq));
  if (conflictingSeries) return false;

  const titleA = workTitle(a.book);
  const titleB = workTitle(b.book);
  if (titleA.subtitle && titleB.subtitle && titleA.subtitle !== titleB.subtitle) return false;
  // A labeled stage adaptation is a separate work even if the novel has no subtitle.
  const isPlay = (title: ReturnType<typeof workTitle>) => /^(?:a|the)?play$/.test(title.subtitle);
  if (isPlay(titleA) !== isPlay(titleB)) return false;
  return Boolean(titleA.full && (
    titleA.full === titleB.full ||
    titleA.base === titleB.base ||
    titleA.full === titleB.base + titleB.subtitle ||
    titleB.full === titleA.base + titleA.subtitle
  ));
}

function sameRecording(a: Edition, b: Edition): boolean {
  if (a.narrators.length && b.narrators.length) {
    const names = (edition: Edition) => [...new Set(edition.narrators.map(workAuthor))].sort().join(':');
    if (names(a) !== names(b)) return false;
  }
  if (a.id && a.id === b.id) return true;
  if (a.sources?.some((source) => b.sources?.some((other) =>
    source.provider === other.provider && source.recordingId !== other.recordingId))) return false;
  return a.asins.length > 0 && a.asins.length === b.asins.length &&
    a.asins.every((asin, index) =>
      asin.trim().toUpperCase() === b.asins[index].trim().toUpperCase());
}

function mergeWork(group: DiscoveryCandidate[]): CatalogBook {
  const books = group.map(({ book }) => book);
  if (books.length === 1) return books[0];

  const editions: Edition[] = [];
  for (const book of books) {
    for (const edition of book.editions.length ? book.editions : [book.defaultEdition]) {
      // Preserve each authorized library copy even when two copies share an ASIN.
      const index = edition.libraryItemId ? -1 : editions.findIndex((other) => sameRecording(edition, other));
      if (index === -1) {
        editions.push(edition);
      } else if (edition.sources?.length) {
        const existing = editions[index];
        const sources = [...(existing.sources ?? [])];
        for (const source of edition.sources) {
          if (!sources.some((other) => other.provider === source.provider &&
              other.recordingId === source.recordingId)) sources.push(source);
        }
        editions[index] = { ...existing, sources };
      }
    }
  }
  editions.sort((a, b) =>
    Number(Boolean(b.libraryItemId)) - Number(Boolean(a.libraryItemId)) ||
    compareEditions(a, b));
  const defaultEdition = editions[0];
  const owned = books.filter((book) => book.inLibrary);
  const representative = owned.find((book) => book.libraryItemId === defaultEdition.libraryItemId) ?? books[0];
  const title = discoveryDisplayTitle(representative.title, representative.subtitle);
  return {
    ...representative,
    id: owned.length > 1
      ? catalogBookId(title, representative.authors[0] ?? '')
      : representative.id,
    title,
    summary: representative.summary ?? books.find((book) => book.summary)?.summary ?? null,
    series: representative.series.length
      ? representative.series
      : books.find((book) => book.series.length)?.series ?? [],
    publisher: representative.publisher ?? books.find((book) => book.publisher)?.publisher ?? null,
    genres: [...new Set(books.flatMap((book) => book.genres ?? []))],
    rating: representative.rating ?? books.find((book) => book.rating != null)?.rating ?? null,
    defaultEdition,
    editions,
  };
}

export function groupDiscoveryBooks(candidates: DiscoveryCandidate[]): CatalogBook[] {
  const groups: DiscoveryCandidate[][] = [];
  // Anchor works to authorized LibraryItems before optional provider editions arrive.
  const ordered = [...candidates].sort((a, b) => Number(b.book.inLibrary) - Number(a.book.inLibrary));
  for (const candidate of ordered) {
    const matches = groups.filter((group) => group.every((other) => sameWork(other, candidate)));
    if (matches.length === 1) matches[0].push(candidate);
    else groups.push([candidate]);
  }

  const usedIds = new Set<string>();
  return groups.map((group) => {
    const book = mergeWork(group);
    if (!usedIds.has(book.id)) {
      usedIds.add(book.id);
      return book;
    }
    const edition = book.defaultEdition;
    const baseId = `${book.id}::${edition.id ?? edition.libraryItemId ?? edition.primaryAsin}`;
    let id = baseId;
    for (let suffix = 2; usedIds.has(id); suffix += 1) {
      id = `${baseId}::${suffix}`;
    }
    usedIds.add(id);
    return { ...book, id };
  });
}
