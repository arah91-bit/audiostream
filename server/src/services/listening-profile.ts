import type { BrowseSection } from '@audiostream/shared';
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
  return { works: [...works.values()], excludedIds, totalSeconds };
}

export async function relatedBookSections(profile: ReturnType<typeof buildListeningProfile>,
  library: AbsRawItem[], catalog: SpokarrClient, corrections?: GroupingCorrectionStore): Promise<BrowseSection[]> {
  const seed = profile.works.filter(work => work.seconds >= 1200)
    .sort((a, b) => b.seconds - a.seconds || a.id.localeCompare(b.id))[0];
  if (!seed) return [];
  const relationships = [
    ...seed.series.map(series => ({ kind: 'Series', value: series.title })),
    ...seed.authors.map(value => ({ kind: 'Author', value })),
    ...seed.genres.map(value => ({ kind: 'Subject', value })),
  ].slice(0, 12);
  const results = await Promise.all(relationships.map(({ kind, value }) => kind === 'Subject'
    ? catalog.search('', 60, { genre: value }) : catalog.search(value, 60)));
  const recordings = new Map(results.flat().map(recording => [recording.asin, recording]));
  const books = correctShelfBooks(groupCatalogBooks([...recordings.values()], toAbsMatchCandidates(library)), corrections);
  const seen = new Set(profile.excludedIds);
  const sections: BrowseSection[] = [];
  for (const { kind, value } of relationships) {
    const items = books.filter(book => {
      if (seen.has(book.id) || (book.libraryItemId && seen.has(`abs::${book.libraryItemId}`))) return false;
      const values = kind === 'Series' ? book.series.map(series => series.title)
        : kind === 'Author' ? book.authors : book.genres ?? [];
      return values.some(candidate => normalizeKey(candidate) === normalizeKey(value));
    });
    if (!items.length) continue;
    items.forEach(book => seen.add(book.id));
    sections.push({ kind: 'personalized', id: `related-${seed.id}-${kind}-${normalizeKey(value)}`,
      title: `Because you listened to ${seed.title} · ${kind}: ${value}`, items });
  }
  return sections;
}
