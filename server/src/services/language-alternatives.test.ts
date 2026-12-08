import { expect, it } from 'vitest';
import { spokarrDiscoveryCandidates } from './catalog.js';
import { languageAlternatives } from './language-alternatives.js';
import type { DiscoveryCandidate } from './discovery-grouping.js';

it('requires a verified translation link, same author and reported allowed language', async () => {
  const row = (title: string, language: string, authors = ['Author']) => spokarrDiscoveryCandidates([{
    title, language, authors, asin: 'B012345678', narrators: ['Reader'], minutes: 80,
  }])[0];
  const requested = row('Translated title', 'pt', ['Author','Translator']);
  const actual = row('Original title', 'en');
  const hits: DiscoveryCandidate[] = [actual, row('Original title', 'pt'), row('Original title', 'en', ['Other']),
    row('Original title companion', 'en')];
  const search = async () => hits;
  const candidates = () => languageAlternatives(requested, { id: 'en', name: 'English', rules: [],
    preferInstantPlayback: true, languageRanks: { en: 1 } }, search, () => false);
  expect(await candidates()).toEqual([]);
  actual.workAliases = ['Translated title'];
  const matches = await candidates();
  expect(matches.length).toBeGreaterThan(0);
  expect(matches.every(hit => hit.book.title === 'Original title' && hit.language === 'en' && hit.book.authors[0] === 'Author')).toBe(true);
});

it('prefers an allowed edition with a verifiable runtime at the same language rank', async () => {
  const make = (asin: string, language: string, minutes?: number) => spokarrDiscoveryCandidates([{
    title: 'A work', authors: ['Writer'], narrators: ['Reader'], asin, language, minutes,
  }])[0];
  const requested = make('B000000001', 'fr', 101);
  const hits = [make('B000000002', 'en'), make('B000000003', 'en', 100)];
  const alternatives = await languageAlternatives(requested, { id: 'en', name: 'English', rules: [],
    preferInstantPlayback: true, languageRanks: { en: 1 } }, async () => hits, () => false);
  expect(alternatives[0].book.defaultEdition.asins).toEqual(['B000000003']);
});
