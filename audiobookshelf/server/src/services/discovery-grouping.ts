import { createHash } from 'node:crypto';
import type { CatalogBook, Edition, GroupingBook, GroupingCorrection } from '@audiostream/shared';
import type { GroupingCorrectionStore, GroupingRules } from '../db/grouping-correction-store.js';
import {
  catalogBookId,
  compareEditions,
  normalizeKey,
  stripReleaseNoise,
} from './grouping.js';

/** Each adapter supplies a library copy or verified catalog editions. */
export interface DiscoveryCandidate {
  workAliases?: string[];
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
  const otherAuthor = workAuthor(b.book.authors[0]);
  if (!author || author === 'unknownauthor' || author !== otherAuthor) {
    const asins = new Set(editionsOf(a.book).flatMap(edition => edition.asins));
    if (!editionsOf(b.book).some(edition => edition.asins.some(asin => asins.has(asin)))) return false;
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

function identity(parts: string[]): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

function editionsOf({ editions, defaultEdition }: CatalogBook): Edition[] {
  return editions.length ? editions : [defaultEdition];
}

function recordingKeys(edition: Edition): string[] {
  if (edition.libraryItemId) return [identity(['audiobookshelf', edition.libraryItemId])];
  if (edition.id?.startsWith('edition::abs::')) return [identity(['audiobookshelf', edition.id.slice('edition::abs::'.length)])];
  if (edition.sources?.length) {
    return edition.sources.map(({ provider, recordingId }) => identity([provider, recordingId]));
  }
  return [...new Set(edition.asins.map((asin) => identity(['spokarr', asin.trim().toUpperCase()])))];
}

function correctionBetween(
  left: string[], right: string[], rules: GroupingRules,
): GroupingCorrection['operation'] | undefined {
  let operation: GroupingCorrection['operation'] | undefined;
  for (const a of left) {
    for (const b of right) {
      const rule = a < b ? rules.get(a)?.get(b) : rules.get(b)?.get(a);
      if (rule === 'separate') return rule;
      if (rule) operation = rule;
    }
  }
  return operation;
}

function affectedKeys(rules: GroupingRules): Set<string> {
  return new Set([...rules.keys(), ...[...rules.values()].flatMap((pairs) => [...pairs.keys()])]);
}

function collectWorks(candidates: DiscoveryCandidate[], readRules?: GroupingCorrectionStore['read'], catalogOrder?: Map<string, number>) {
  const keys = new Map<DiscoveryCandidate, string[]>();
  for (const candidate of candidates) {
    keys.set(candidate, editionsOf(candidate.book).flatMap(recordingKeys));
  }
  const rules = readRules?.(new Set([...keys.values()].flat())) ?? new Map();
  const affected = affectedKeys(rules);

  // Split preassembled works at Edition boundaries only where a correction
  // applies. The parts of each individual recording always stay together.
  const recordings = candidates.flatMap((candidate) => {
    if (!keys.get(candidate)!.some((key) => affected.has(key))) return [candidate];
    return editionsOf(candidate.book).map((edition) => {
      const recording = {
        ...candidate,
        book: {
          ...candidate.book,
          editions: [edition],
          defaultEdition: edition,
          inLibrary: Boolean(edition.libraryItemId),
          libraryItemId: edition.libraryItemId,
        },
      };
      keys.set(recording, recordingKeys(edition));
      return recording;
    });
  });

  const correction = (a: DiscoveryCandidate, b: DiscoveryCandidate) =>
    correctionBetween(keys.get(a)!, keys.get(b)!, rules);
  // Anchor works to authorized LibraryItems before optional provider editions arrive.
  const ordered = [...recordings].sort((a, b) => Number(b.book.inLibrary) - Number(a.book.inLibrary));
  const explicitGroups = new Set<DiscoveryCandidate[]>();
  const correctedGroups = new Set<DiscoveryCandidate[]>();
  for (const candidate of ordered) {
    if (!keys.get(candidate)!.some(key => affected.has(key))) {
      explicitGroups.add([candidate]);
      continue;
    }
    const matches = [...correctedGroups].filter((group) =>
      group.some((other) => correction(other, candidate) === 'combine') &&
      group.every((other) => correction(other, candidate) !== 'separate'));
    const first = matches[0];
    if (!first) {
      const group = [candidate];
      explicitGroups.add(group);
      correctedGroups.add(group);
      continue;
    }
    first.push(candidate);
    for (const group of matches.slice(1)) {
      if (first.every((a) => group.every((b) => correction(a, b) !== 'separate'))) {
        first.push(...group);
        explicitGroups.delete(group);
        correctedGroups.delete(group);
      }
    }
  }

  const groups: DiscoveryCandidate[][] = [];
  const groupsByTitle = new Map<string, DiscoveryCandidate[][]>();
  for (const component of explicitGroups) {
    // Matching requires every pair to agree, including the two first members.
    // Index each spelling sameWork can compare, then check the full group.
    const { full, base, subtitle } = workTitle(component[0].book);
    const titles = new Set([full, base, base + subtitle]);
    const possible = new Set([...titles].flatMap(title => groupsByTitle.get(title) ?? []));
    const matches = [...possible].filter(group => group.every(a => component.every(b =>
      correction(a, b) !== 'separate' && sameWork(a, b))));
    if (matches.length === 1) {
      matches[0].push(...component);
    } else {
      groups.push(component);
      for (const title of titles) {
        const bucket = groupsByTitle.get(title) ?? [];
        bucket.push(component);
        groupsByTitle.set(title, bucket);
      }
    }
  }

  // Browse keeps provider ordering independent of which recordings the listener owns.
  if (catalogOrder) {
    const order = new Map(groups.map(group => [group, Math.min(...group.filter(candidate => candidate.sourceTitle)
      .flatMap(({ book }) => editionsOf(book).flatMap(edition => edition.asins.map(asin => catalogOrder.get(asin) ?? Infinity))))]));
    groups.sort((a, b) => order.get(a)! - order.get(b)!);
  }
  const usedIds = new Set<string>();
  return groups.map((group) => {
    const book = mergeWork(group);
    const memberKeys = [...new Set(group.flatMap((candidate) => keys.get(candidate)!))].sort();
    // Corrected cards get their own keys so an existing Saved entry cannot
    // be replaced by the newly selected default Edition.
    const representative = (catalogOrder && group.find(candidate => candidate.sourceTitle)?.book) || book;
    let id = memberKeys.some((key) => affected.has(key))
      ? `corrected::${identity(memberKeys)}`
      : representative.id;
    if (usedIds.has(id)) {
      const edition = representative.defaultEdition;
      const baseId = `${id}::${edition.id ?? edition.libraryItemId ?? edition.primaryAsin}`;
      id = baseId;
      for (let suffix = 2; usedIds.has(id); suffix += 1) id = `${baseId}::${suffix}`;
    }
    usedIds.add(id);
    return { book: { ...book, id }, group };
  });
}

export function groupDiscoveryBooks(
  candidates: DiscoveryCandidate[], store?: GroupingCorrectionStore, catalogOrder?: Map<string, number>,
): CatalogBook[] {
  return collectWorks(candidates, store?.read.bind(store), catalogOrder).map(({ book }) => book);
}

/** Apply only explicit corrections whose recording identities occur in the same shelf. */
export function correctShelfBooks(items: CatalogBook[], store?: GroupingCorrectionStore): CatalogBook[] {
  if (!store || !items.length) return items;
  const keys = items.map((book) => editionsOf(book).flatMap(recordingKeys));
  const rules = store.read(new Set(keys.flat()));
  if (!rules.size) return items;
  const affected = affectedKeys(rules);
  const candidateIndex = new Map<string, number>();
  const candidates = items.flatMap((book, index) => {
    if (!keys[index].some((key) => affected.has(key))) return [];
    candidateIndex.set(book.id, index);
    return [{ book }];
  });
  const corrected = new Map<number, CatalogBook[]>();
  for (const { book, group } of collectWorks(candidates, () => rules)) {
    const index = Math.min(...group.map(({ book }) => candidateIndex.get(book.id)!));
    const books = corrected.get(index) ?? [];
    books.push(book);
    corrected.set(index, books);
  }
  return items.flatMap((book, index) => candidateIndex.has(book.id) ? corrected.get(index) ?? [] : [book]);
}

export function discoveryGroupingPreview(
  candidates: DiscoveryCandidate[], store: GroupingCorrectionStore,
): GroupingBook[] {
  return collectWorks(candidates, store.read.bind(store)).map(({ book, group }) => {
    const { id, title, subtitle, authors } = book;
    const recordings = group.flatMap(({ book: source }) => editionsOf(source).map((edition) => ({
      keys: recordingKeys(edition), edition,
    }))).filter(({ keys }) => keys.length > 0);
    const seen = new Set<string>();
    return {
      id, title, subtitle, authors,
      recordings: recordings.filter(({ keys }) => {
        const key = keys[0];
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      }),
    };
  }).filter(({ recordings }) => recordings.length > 0);
}
