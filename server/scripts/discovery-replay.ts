import { normalizeAbsMetadata, type AbsRawMetadata } from '../src/clients/abs.js';
import type { SpokarrClient } from '../src/clients/spokarr.js';
import { catalogBookId, groupCatalogBooks, normalizeKey, stripReleaseNoise } from '../src/services/grouping.js';
import { buildListeningProfile, relatedBookSections } from '../src/services/listening-profile.js';

export const week = 7 * 86_400_000;
export type Snapshot = { id: string; at: number; metadata: AbsRawMetadata };
export type Listen = Snapshot & { listener: string; start: number; seconds: number; duration: number };

function workKey(item: Snapshot) {
  const { title, authors } = normalizeAbsMetadata(item.metadata);
  return catalogBookId(stripReleaseNoise(title), authors[0] ?? '');
}

// A completed report earns active seconds only once within overlapping windows.
function credits(reports: Listen[]) {
  let previousEnd = -Infinity;
  return reports.slice().sort((a, b) => a.start - b.start || b.seconds - a.seconds).map(report => {
    const overlap = Math.max(0, Math.min(previousEnd, report.at) - report.start);
    const seconds = Math.max(0, Math.min(report.seconds, (report.at - report.start) / 1000) - overlap / 1000);
    previousEnd = Math.max(previousEnd, report.at);
    return { ...report, seconds };
  });
}

export async function replayWindow(history: Listen[], snapshots: Snapshot[], cutoff: number) {
  const prior = credits(history.filter(s => s.at <= cutoff));
  if (!prior.length) return;
  const seen = new Set(history.filter(s => s.start <= cutoff).map(workKey));
  const totals = new Map<string, number>();
  // Keep crossing reports for overlap accounting, but never credit them as new starts.
  const future = credits(history.filter(s => s.at > cutoff && s.at <= cutoff + week))
    .filter(s => s.start > cutoff && !seen.has(workKey(s)));
  for (const s of future) totals.set(workKey(s), (totals.get(workKey(s)) ?? 0) + s.seconds);
  const target = future.find(s => totals.get(workKey(s))! >= (s.duration > 0 ? Math.min(1200, s.duration / 4) : 1200));
  if (!target) return;

  const items = new Map<string, Snapshot>();
  for (const item of snapshots.filter(s => s.at <= cutoff).sort((a, b) => a.at - b.at)) items.set(item.id, item);
  const library = [...items.values()].map(item => ({ id: item.id, media: { metadata: { ...item.metadata, asin: item.metadata.asin || item.id } } }));
  const catalog = [...items.values()].map(item => {
    const meta = normalizeAbsMetadata(item.metadata);
    return { asin: meta.asin || item.id, title: meta.title, subtitle: meta.subtitle, language: item.metadata.language,
      authors: meta.authors, series: meta.series, genres: meta.genres };
  }).sort((a, b) => a.title.localeCompare(b.title) || a.asin.localeCompare(b.asin));
  const seconds = new Map<string, number>();
  for (const s of prior) seconds.set(s.id, (seconds.get(s.id) ?? 0) + s.seconds);
  const profile = buildListeningProfile(library, seconds, new Map());
  const search: SpokarrClient['search'] = async (query, limit, options) =>
    catalog.filter(book => (options?.genre ? book.genres : [...book.authors, ...book.series.map(s => s.title)])
      .some(value => normalizeKey(value) === normalizeKey(options?.genre ?? query))).slice(0, limit);
  const sections = await relatedBookSections(profile, library, { search } as SpokarrClient);
  const forYou = sections.flatMap(row => row.items.map(book => book.id));

  const seed = prior.reduce((last, s) => s.at > last.at ? s : last);
  const tokens = (title: string) => new Set(title.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []);
  const query = tokens(seed.metadata.title ?? '');
  const matches = catalog.map(book => ({ book, score: [...tokens(book.title)].filter(word => query.has(word)).length }))
    .filter(hit => hit.score > 0).sort((a, b) => b.score - a.score).slice(0, 20);
  const title = groupCatalogBooks(matches.map(hit => hit.book)).filter(book => !seen.has(book.id))
    .slice(0, 15).map(book => book.id);
  const key = workKey(target);
  return { target: key, title, forYou, available: [...items.values()].some(item => workKey(item) === key) };
}
