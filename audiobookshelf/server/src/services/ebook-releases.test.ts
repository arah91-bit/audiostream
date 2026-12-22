import { expect, it, vi } from 'vitest';
import type { CatalogBook, Edition } from '@audiostream/shared';
import * as files from './ebook-files.js';
import { ebookVolumes } from './ebook-volumes.js';
import { ebookMatch } from './ebook-releases.js';

const book = {
  title: 'House of Earth and Blood', subtitle: 'Crescent City, Book 1', authors: ['Sarah J. Maas'],
  series: [{ title: 'Crescent City', seq: '1' }, { title: 'Maasverse', seq: null }],
} as CatalogBook;
const edition = { language: null } as Edition;
const match = ebookMatch(book, edition);

it.each([
  'Sarah.J.Maas.-.[Crescent.City.01].-.House.of.Earth.and.Blood.(retail).(epub)',
  'Sarah J Maas - [Crescent City 01] - House of Earth and Blood (retail) (epub)',
  'House of Earth and Blood (Crescent City, #1) by Sarah J. Maas [ENG / EPUB MOBI]',
  'Maas, Sarah J. - House of Earth and Blood (Crescent City, Book 1) [epub]',
  'House of Earth and Blood by Sarah J. Maas [Crescent City Vol. I] [EPUB]',
])('recognizes a matching series number in %s', label => {
  expect(match.release(label)).toMatchObject({ format: 'epub', volumeMatch: true });
});

it('accepts the title and author without a series number and prefers EPUB', () => {
  expect(match.release('House of Earth and Blood by Sarah J. Maas [ENG / EPUB PDF]'))
    .toEqual({ format: 'epub', labeled: true });
});

it.each([
  'Sarah J Maas - [Crescent City 02] - House of Earth and Blood [EPUB]',
  'Sarah J Maas - [Crescent City 01] - House of Earth and Blood Vol 2 [EPUB]',
  'Sarah J Maas - [Crescent City 1-3] - House of Earth and Blood [EPUB]',
  'Sarah J Maas - Crescent City 1 - House of Earth and Blood [FRENCH / EPUB]',
  'Sarah J Maas - House of Earth and Blood [epub]-FRENCH',
  'Sarah J Maas - House of Earth and Blood.epub-FRENCH',
  'Sarah J Maas - House of Earth and Blood.epub-summary',
  'Sarah J Maas - House of Earth and Blood (summary) [EPUB]',
  'House of Earth and Blood [ENG / EPUB]',
  'Sarah J Maas - Crescent City Box Set [EPUB]',
  'Sarah J Maas - House of Earth and Blood (Crescent City 01) [MP3]',
])('rejects conflicting or uncertain label %s', label => {
  expect(match.release(label)).toBeUndefined();
});

it('distinguishes volume numbers, missing metadata, and ranges when only the series has a number', () => {
  const check = ebookVolumes({ ...book, subtitle: null });
  expect(check('Crescent City')).toBe('missing');
  expect(check('Volume 01')).toBe('match');
  expect(check('Book I')).toBe('match');
  expect(check('Vol. 1.5')).toBe('conflict');
  expect(check('Volume II')).toBe('conflict');
  expect(check('Book 1-3')).toBe('conflict');
  expect(check('Crescent City 1–2')).toBe('conflict');
  expect(check('Books 1 & 2')).toBe('conflict');
});

it('accepts the EPUB title with no volume suffix and validates the author and language', async () => {
  const file: files.EbookFile = {
    bytes: Buffer.alloc(0), format: 'epub', chapters: [], revision: 'test',
    publicationTitle: 'House of Earth and Blood (Crescent City)', creator: 'Sarah J. Maas', language: 'en',
  };
  const check = vi.spyOn(files, 'validateEbook').mockResolvedValue(file);
  try {
    const validate = () => match.validate(file.bytes, { format: 'epub', labeled: false });
    await expect(validate()).resolves.toBe(file);
    check.mockResolvedValueOnce({ ...file, language: undefined, creator: 'Maas, Sarah J.' });
    await expect(validate()).resolves.toMatchObject({ creator: 'Maas, Sarah J.' });
    for (const different of [
      { language: 'fr' }, { creator: 'Another Author' },
      { publicationTitle: 'House of Earth and Blood (Crescent City, Book 2)' },
      { publicationTitle: 'House of Sky and Breath (Crescent City)' },
    ]) {
      check.mockResolvedValueOnce({ ...file, ...different });
      await expect(validate()).rejects.toThrow('does not match');
    }
  } finally {
    check.mockRestore();
  }
});

it('recognizes language aliases without mistaking names for language tags', () => {
  const author = ebookMatch({ ...book, title: 'The Da Vinci Code', authors: ['Dan Brown'] }, edition);
  expect(author.release('Dan Brown - The Da Vinci Code.epub')).toEqual({ format: 'epub', labeled: false });
  const title = ebookMatch({ ...book, title: 'The English Patient', authors: ['Michael Ondaatje'] }, edition);
  expect(title.release('The English Patient by Michael Ondaatje.epub')).toEqual({ format: 'epub', labeled: false });
  const label = 'Sarah J Maas - House of Earth and Blood';
  expect(match.release(label + ' [en-US PDF]')).toEqual({ format: 'pdf', labeled: true });
  expect(match.release(label + ' [fr EPUB]')).toBeUndefined();
  expect(match.release(label + ' [PDF]')).toEqual({ format: 'pdf', labeled: false });
  const spanish = ebookMatch(book, { ...edition, language: 'Spanish' });
  expect(spanish.release(label + ' [SPA PDF]')).toEqual({ format: 'pdf', labeled: true });
  expect(spanish.release(label + ' [EN EPUB]')).toBeUndefined();
  expect(spanish.release(label + ' [PDF]')).toBeUndefined();
});

it('requires the requested title and author even for a candidate needing speech verification', () => {
  const probe = ebookMatch({ ...book, series: [], subtitle: null }, edition);
  expect(probe.release('Sarah J Maas - [Crescent City 01] - House of Earth and Blood.epub')).toBeUndefined();
  expect(probe.forSpeechCheck('Sarah J Maas - [Crescent City 01] - House of Earth and Blood.epub')).toMatchObject({format:'epub'});
  for (const bad of ['House of Earth and Blood.epub', 'Sarah Maas - House of Earth and Blood.epub',
    'Sarah J Maas - House of Earth and Blooded.epub', 'Sarah J Maas - House of Earth and Blood summary.epub',
    'Sarah J Maas - House of Earth and Blood [FRENCH/epub]', 'Sarah J Maas - House of Earth and Blood Vol 2.epub']) {
    expect(probe.forSpeechCheck(bad)).toBeUndefined();
  }
  expect(match.forSpeechCheck('Sarah J Maas - [Crescent City 02] - House of Earth and Blood.epub')).toBeUndefined();
});

it('does not mistake a numbered sequel for the unnumbered original', () => {
  const original = ebookMatch({ ...book,title:'The Primal Hunter',subtitle:null,series:[],authors:['Zogarth'] },edition);
  expect(original.release('The Primal Hunter by Zogarth [ENG / EPUB] [VIP]')).toMatchObject({format:'epub'});
  for (const label of ['The Primal Hunter 4 by Zogarth [ENG / EPUB] [VIP]', 'Zogarth.-.The.Primal.Hunter.17.epub']) {
    expect(original.release(label)).toBeUndefined();
    expect(original.forSpeechCheck(label)).toBeUndefined();
  }
});

it('does not treat the author alone as evidence for a title starting with their name', () => {
  const check=ebookMatch({...book,title:'Edith Wharton: Stories',authors:['Edith Wharton'],series:[]},edition);
  expect(check.forSpeechCheck('The Edith Wharton Collection by Edith Wharton [EPUB]')).toBeUndefined();
});
it('understands versus and vs. in a matching title', () => {
  const check=ebookMatch({...book,title:'Alcatraz Versus the Shattered Lens',authors:['Brandon Sanderson']},edition);
  expect(check.release('Alcatraz vs. the Shattered Lens by Brandon Sanderson [EPUB]')).toMatchObject({format:'epub'});
});

it.each([
  ['Foundation & Empire', 'Foundation and Empire'],
  ['Foundation and Empire', 'Foundation & Empire'],
  ['Foundation & Empire: A Novel', 'Foundation and Empire'],
])('permits spoken conjunctions only with speech verification for %s', (title, label) => {
  const target = ebookMatch({ ...book, title, subtitle: null, series: [], authors: ['Isaac Asimov'] }, edition);
  const listing = label + ' by Isaac Asimov [ENG / EPUB]';
  expect(target.release(listing)).toBeUndefined();
  expect(target.forSpeechCheck(listing)).toMatchObject({ format: 'epub' });
  expect(target.forSpeechCheck(label + ' by Another Author [ENG / EPUB]')).toBeUndefined();
  expect(target.forSpeechCheck(label + ' by Isaac Asimov [FRENCH / EPUB]')).toBeUndefined();
  expect(target.forSpeechCheck(label + ' Book 2 by Isaac Asimov [EPUB]')).toBeUndefined();
});

it('does not accept any release by the writer when only the author is known', () => {
  const authorOnly = ebookMatch({ ...book, title: 'Jane Doe', authors: ['Jane Doe'] }, edition);
  expect(authorOnly.forSpeechCheck('An unrelated title by Jane Doe [EPUB]')).toBeUndefined();
});
