import type { BrowseSection, CatalogBook } from '@audiostream/shared';
import { normalizeAbsMetadata, type AbsRawItem, type AbsUserProgress } from '../clients/abs.js';
import type { SpokarrClient } from '../clients/spokarr.js';
import type { GroupingCorrectionStore } from '../db/grouping-correction-store.js';
import { toAbsMatchCandidates } from './catalog.js';
import { correctShelfBooks } from './discovery-grouping.js';
import { catalogBookId, groupCatalogBooks, normalizeKey, stripReleaseNoise } from './grouping.js';

type Work = ReturnType<typeof normalizeAbsMetadata> & { id: string; seconds: number };

export function buildListeningProfile(items: AbsRawItem[], secondsByItem: Map<string, number>,
  progress: Map<string, AbsUserProgress>) {
  const works = new Map<string, Work>();
  const excludedIds = new Set<string>();
  let totalSeconds = 0;
  for (const item of items) {
    const meta = normalizeAbsMetadata(item.media?.metadata);
    const id = catalogBookId(stripReleaseNoise(meta.title), meta.authors[0] ?? '');
    const seconds = secondsByItem.get(item.id) ?? 0;
    const checkpoint = progress.get(item.id);
    if (seconds || checkpoint?.isFinished || checkpoint?.currentTime || checkpoint?.progress) {
      excludedIds.add(id);
      excludedIds.add(`abs::${item.id}`);
    }
    if (!seconds) continue;
    totalSeconds += seconds;
    const existing = works.get(id);
    if (existing) existing.seconds += seconds;
    else works.set(id, { ...meta, id, seconds });
  }
  return { interests: listeningInterests([...works.values()]), excludedIds, totalSeconds };
}

type Interest = {
  kind: 'Series' | 'Author' | 'Subject';
  value: string;
  seed: Work;
  works: number;
  seconds: number;
};

function listeningInterests(works: Work[]): Interest[] {
  const interests = new Map<string, Interest>();
  for (const work of works) {
    if (work.seconds < 1200) continue;
    const counted = new Set<string>();
    const record = (kind: Interest['kind'], value: string) => {
      const normalized = normalizeKey(value);
      const key = kind + ':' + normalized;
      if (!normalized || counted.has(key)) return;
      counted.add(key);
      const interest = interests.get(key) ?? { kind, value, seed: work, works: 0, seconds: 0 };
      interest.works++;
      interest.seconds += Math.min(work.seconds, 3600);
      interests.set(key, interest);
    };
    work.series.forEach(series => record('Series', series.title));
    work.authors.forEach(author => record('Author', author));
    work.genres.forEach(genre => record('Subject', genre));
  }
  return [...interests.values()].sort((a, b) => b.works - a.works || b.seconds - a.seconds).slice(0, 12);
}

function matchesInterest(book: CatalogBook, { kind, value }: Interest) {
  const values = kind === 'Series' ? book.series.map(series => series.title)
    : kind === 'Author' ? book.authors : book.genres ?? [];
  return values.some(candidate => normalizeKey(candidate) === normalizeKey(value));
}

function interestShelf({ kind, value, seed, works }: Interest): BrowseSection {
  return {
    kind: 'personalized', id: `related-${kind}-${normalizeKey(value)}`,
    title: works > 1 ? `${kind}: ${value} · Based on ${works} books you listened to`
      : `Because you listened to ${seed.title} · ${kind}: ${value}`, items: [],
  };
}

export function explainRetainedShelf(row: BrowseSection, interests: Interest[]): BrowseSection {
  if (row.kind !== 'personalized') return row;
  const interest = interests.find(value => interestShelf(value).id === row.id);
  if (interest && row.items.every(book => matchesInterest(book, interest))) {
    return { ...interestShelf(interest), items: row.items };
  }
  return { ...row, kind: 'discovery', id: 'previous-' + row.id, title: 'Earlier discoveries' };
}

export async function relatedBookSections(profile: ReturnType<typeof buildListeningProfile>,
  library: AbsRawItem[], catalog: SpokarrClient, corrections?: GroupingCorrectionStore, limit = 60): Promise<BrowseSection[]> {
  const { interests } = profile;
  if (!interests.length) return [];
  const results = await Promise.all(interests.map(({ kind, value }) => kind === 'Subject'
    ? catalog.search('', limit, { genre: value }) : catalog.search(value, limit)));
  const recordings = new Map(results.flat().map(recording => [recording.asin, recording]));
  const books = correctShelfBooks(groupCatalogBooks([...recordings.values()], toAbsMatchCandidates(library)), corrections)
    .filter(book => !profile.excludedIds.has(book.id) &&
      !(book.libraryItemId && profile.excludedIds.has(`abs::${book.libraryItemId}`)));
  const shelves = interests.map(interest => ({
    section: interestShelf(interest),
    candidates: books.filter(book => matchesInterest(book, interest)).values(),
  }));
  // Take one unseen work per interest per pass so large shelves leave room for other interests.
  const seen = new Set<string>();
  let added = true;
  while (added && seen.size < limit) {
    added = false;
    for (const { section, candidates } of shelves) {
      for (const book of candidates) {
        if (seen.has(book.id)) continue;
        seen.add(book.id);
        section.items.push(book);
        added = true;
        break;
      }
      if (seen.size === limit) break;
    }
  }
  return shelves.map(shelf => shelf.section).filter(section => section.items.length);
}
