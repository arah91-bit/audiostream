import { isWorkRecording, type Edition, type QualityProfile } from '@audiostream/shared';
import type { DiscoveryCandidate } from './discovery-grouping.js';
import { normalizeKey } from './grouping.js';
import { narrationLanguage } from './narration-language.js';
import { compareQuality, missingEditionPart } from './quality-ranking.js';

export async function languageAlternatives(original: DiscoveryCandidate, profile: QualityProfile,
  search: (title: string) => Promise<DiscoveryCandidate[]>, alreadyReady: (edition: Edition) => boolean,
  translatedTitle?: (title: string, authors: string[]) => Promise<string | null>) {
  const { book } = original;
  const authorKey = (names: string[]) => names.map(normalizeKey).sort().join('|');
  if (!book.authors.length) return [];
  const title = normalizeKey(book.title);
  const first = await search(book.title);
  // A translated edition can credit a translator alongside the original author.
  // Only adopt the parent work's author list when its catalog links this exact title.
  const originalAuthors = book.authors.map(normalizeKey);
  const anchors = first.filter(row => row.workAliases?.some(alias => normalizeKey(alias) === title) &&
    normalizeKey(row.book.authors[0] ?? '') === originalAuthors[0] &&
    row.book.authors.every(author => originalAuthors.includes(normalizeKey(author))));
  const anchor = anchors[0];
  const linked = anchor && anchors.every(row => row.book.title === anchor.book.title &&
    authorKey(row.book.authors) === authorKey(anchor.book.authors)) ? anchor.book : undefined;
  const titles = new Set([title, ...(linked ? [normalizeKey(linked.title)] : [])]);
  const candidates = linked && normalizeKey(linked.title) !== title ? first.concat(await search(linked.title)) : first;
  const originalWork = book.defaultEdition.sources?.find(isWorkRecording);
  const eligible = (rows: DiscoveryCandidate[]) => rows.filter(row => {
    const authors = authorKey(row.book.authors);
    if (authors !== authorKey(book.authors) && (!linked || authors !== authorKey(linked.authors))) return false;
    if (!titles.has(normalizeKey(row.book.title))) return false;
    const work = row.book.defaultEdition.sources?.find(isWorkRecording);
    if (work && originalWork && work.provider === originalWork.provider && work.workId !== originalWork.workId) return false;
    return !row.book.series.some(series => book.series.some(prior => normalizeKey(prior.title) === normalizeKey(series.title) &&
      prior.seq != null && series.seq != null && String(prior.seq) !== String(series.seq)));
  }).flatMap(row => row.book.editions.flatMap(edition => {
    const language = edition.language || row.language;
    if (!language || missingEditionPart(edition) || !narrationLanguage(profile, edition.title, language).eligible ||
        (!edition.asins.length && !edition.sources?.some(source => isWorkRecording(source) || source.provider === 'librivox'))) return [];
    return [{ ...row, language, book: { ...row.book, defaultEdition: { ...edition, language } } }];
  })).sort((a, b) => {
    const rank = (row: DiscoveryCandidate) => narrationLanguage(profile, row.book.defaultEdition.title, row.language).rank;
    return rank(a) - rank(b) || (profile.preferInstantPlayback ? Number(alreadyReady(b.book.defaultEdition)) - Number(alreadyReady(a.book.defaultEdition)) : 0) ||
      Number(!!b.book.defaultEdition.minutes) - Number(!!a.book.defaultEdition.minutes) ||
      compareQuality(a.book.defaultEdition, b.book.defaultEdition, profile);
  });
  const matches = eligible(candidates);
  if (matches.length || linked || !translatedTitle) return matches;
  const alias = await translatedTitle(book.title, book.authors).catch(() => null);
  if (!alias) return [];
  titles.add(normalizeKey(alias));
  return eligible(await search(alias));
}
