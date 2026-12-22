import { expect, it } from 'vitest';
import type { CatalogBook } from '@audiostream/shared';
import { ebookFromManifest, normalizeEbookBook } from './ebook-query.js';

const make = (title: string, author: string, subtitle: string | null = null) =>
  ({ id: 'abs::1', title, authors: [author], subtitle, series: [] as CatalogBook['series'], inLibrary: true } as CatalogBook);

it('uses the explicit byline when the audio author is the reader, without mutating the original', () => {
  const original = make('Wintersmith by Terry Pratchett', 'Stephen Briggs');
  expect(normalizeEbookBook(original)).toMatchObject({ title: 'Wintersmith', authors: ['Terry Pratchett'], id: original.id });
  expect(original.authors).toEqual(['Stephen Briggs']);
  expect(original.title).toBe('Wintersmith by Terry Pratchett');
});

it.each([
  ['DW12 - WITCHES ABROAD by Terry Pratchett', 'WITCHES ABROAD', 'DW', '12'],
  ['The Dresden Files 09.4 - It’s My Birthday Too', 'It’s My Birthday Too', 'The Dresden Files', '9.4'],
  ['[Wheel of Time, Book 1] The Eye of the World', 'The Eye of the World', 'Wheel of Time', '1'],
  ['[HH 19] - Deliverance Lost', 'Deliverance Lost', 'HH', '19'],
  ['The Stormlight Archive 4: Rhythm of War (1 of 6)', 'Rhythm of War', 'The Stormlight Archive', '4'],
])('keeps series information when cleaning %s', (title, expected, series, seq) => {
  expect(normalizeEbookBook(make(title, 'Writer'))).toMatchObject({ title: expected, series: [{ title: series, seq }] });
});

it.each([
  ['Alicia Rades - Awakened [B001234567].m4b', 'Awakened'],
  ['02 - Post Captain', 'Post Captain'],
  ['The Shepherd’s Crown (Unabridged)', 'The Shepherd’s Crown'],
  ['A Game of Thrones (read by Roy Dotrice)', 'A Game of Thrones'],
  ['Alcatraz Versus The Shattered Lens [Dramatized Adaptation]', 'Alcatraz Versus The Shattered Lens'],
  ['We Are Legion (We Are Bob)', 'We Are Legion (We Are Bob)'],
  ['By Order of the President', 'By Order of the President'],
  ['Death by the Sea', 'Death by the Sea'],
  ['1984', '1984'],
  ['Foundation: The Psychohistorians', 'Foundation: The Psychohistorians'],
])('normalizes audio tags conservatively in %s', (raw, expected) => {
  expect(normalizeEbookBook(make(raw, 'Alicia Rades'))).toMatchObject({ title: expected, authors: ['Alicia Rades'] });
});

it('deduplicates a subtitle and moves an explicit series suffix to subtitle', () => {
  expect(normalizeEbookBook(make('Title: Long Subtitle (Unabridged)', 'Author', 'Long Subtitle')))
    .toMatchObject({ title: 'Title', subtitle: 'Long Subtitle' });
  expect(normalizeEbookBook(make('ReDawn: Skyward Flight, Book 2', 'Brandon Sanderson')))
    .toMatchObject({ title: 'ReDawn', subtitle: 'Skyward Flight, Book 2' });
});

it('removes a parenthesized sequence only when the series and sequence agree', () => {
  const book = make('HALO: (4) Ghosts of Onyx', 'Eric Nylund');
  expect(normalizeEbookBook(book).title).toBe(book.title);
  for (const [title, seq] of [['Halo', '5'], ['Other series', '4']]) {
    expect(normalizeEbookBook({ ...book, series: [{ title, seq }] }).title).toBe(book.title);
  }
  book.series = [{ title: 'Halo', seq: '4' }];
  expect(normalizeEbookBook(book)).toMatchObject({ title: 'Ghosts of Onyx', series: book.series });
});

it('prefers the named series over its filename abbreviation when sequence numbers agree', () => {
  const book = make('DW16 SOUL MUSIC by Terry Pratchett', 'Read by Nigel Planer');
  book.series = [{ title: 'Discworld', seq: '16' }];
  expect(normalizeEbookBook(book)).toMatchObject({ title: 'SOUL MUSIC', authors: ['Terry Pratchett'], series: book.series });
});

it('corrects a narrator-author reversal only with an exact author folder match', () => {
  const book = make('The Dresden Files 08.0 - Proven Guilty', 'James Marsters');
  book.defaultEdition = { narrators: ['Jim Butcher'] } as CatalogBook['defaultEdition'];
  book.series = [{ title: 'The Chronological Dresden Files', seq: null }];
  for (const path of ['/Jim Butcher /The Chronological Dresden Files/title', '/Jim Butcher/title/']) {
    const corrected = ebookFromManifest(book, path);
    expect(corrected.authors).toEqual(['Jim Butcher']);
    expect(normalizeEbookBook(corrected).title).toBe('Proven Guilty');
    expect(corrected.defaultEdition).toBe(book.defaultEdition);
    expect(corrected).not.toHaveProperty('path');
  }
  expect(book.authors).toEqual(['James Marsters']);
  for (const path of [undefined, '/Jim Butcher/Other/Series/title', '/Jim Butcher/James Marsters/title',
    '/Jim Butcher and Friends/title', '/Jim/title', '/Jim Butcher/Somebody Else/title']) {
    expect(ebookFromManifest(book, path).authors).toEqual(book.authors);
  }
  const coauthored = { ...book, authors: ['James Marsters', 'Another Writer'] };
  expect(ebookFromManifest(coauthored, '/Jim Butcher/title').authors).toEqual(coauthored.authors);
  book.defaultEdition.narrators.push('Another Narrator');
  expect(ebookFromManifest(book, '/Jim Butcher/title').authors).toEqual(book.authors);
  book.defaultEdition.narrators = ['Butcher'];
  expect(ebookFromManifest(book, '/Butcher/title').authors).toEqual(book.authors);
});

it.each([['1', 'Consider Phlebas', '[7]'], ['7', 'Look to Windward', '']])(
  'recovers a folder title only with a matching series and sequence %s', (seq, title, tag) => {
    const book = make('Culture Book ' + seq, 'Iain M. Banks');
    const folder = '/Vol ' + seq + ' - 1987 - ' + title + tag + ' {Peter Kenny}';
    expect(ebookFromManifest(book, folder)).toEqual(book);
    book.series = [{ title: 'Culture', seq }];
    expect(ebookFromManifest(book, folder)).toEqual({ ...book, title });
    expect(ebookFromManifest(book, folder.replace('Vol ' + seq, 'Vol 5'))).toEqual(book);
    expect(ebookFromManifest(book, '/invalid')).toEqual(book);
    book.series[0].seq = '4';
    expect(ebookFromManifest(book, folder)).toEqual(book);
  });

it.each(['Envoy', 'Retribution'])('takes %s from a subtitle when title is only the known series', title => {
  const book = make('HALO', 'Author', title + ' (Unabridged)');
  expect(ebookFromManifest(book)).toEqual(book);
  book.series = [{ title: 'Halo', seq: '21' }];
  expect(ebookFromManifest(book)).toEqual({ ...book, title, subtitle: null });
  expect(normalizeEbookBook(book)).toEqual({ ...book, title, subtitle: null });
  expect(book.title).toBe('HALO');
});

it('handles a shared series suffix with a confirmed reader credit', () => {
  const book = make('The Dresden Files 11.9 - Bigfoot on Campus (Davis)', 'Jonathan Davis');
  book.defaultEdition = { narrators: ['Jim Butcher'] } as CatalogBook['defaultEdition'];
  book.series = [{ title: 'Stories from the Dresden Files', seq: null }];
  expect(normalizeEbookBook(ebookFromManifest(book, '/Jim Butcher/The Chronological Dresden Files/title')))
    .toMatchObject({authors:['Jim Butcher'],title:'Bigfoot on Campus'});
  expect(ebookFromManifest(book, '/Jim Butcher/Other/title')).toEqual(book);
});

it('separates explicit contributor roles without splitting inverted authors', () => {
  expect(normalizeEbookBook(make('Stories','Holly Black, Rovina Cai - illustrator')).authors).toEqual(['Holly Black']);
  expect(normalizeEbookBook(make('Stories','Black, Holly')).authors).toEqual(['Black, Holly']);
  expect(normalizeEbookBook(make('Stories','Seneca presented by Tim Ferriss Audio')).authors).toEqual(['Seneca']);
});
it('handles a known series followed by a decimal sequence without punctuation', () => {
  const book=make('The Expanse 0.2 The Churn','James S.A. Corey');
  expect(normalizeEbookBook(book).title).toEqual(book.title);
  book.series=[{title:'The Expanse',seq:'7'}];
  expect(normalizeEbookBook(book).title).toEqual('The Churn');
});

it('uses a story folder only for corroborated short recordings', () => {
  const book=make('A Science Fiction Podcast','Writer');
  book.defaultEdition = {minutes:29,narrators:[]} as unknown as CatalogBook['defaultEdition'];
  const path='/Writer/1959 - A Short Story (Reader)';
  expect(ebookFromManifest(book,path).title).toEqual(book.title);
  expect(ebookFromManifest(book,path,path+' 96k.mp3').title).toEqual('A Short Story');
  book.defaultEdition.minutes=900;
  expect(ebookFromManifest(book,path,path+' 96k.mp3').title).toEqual(book.title);
});

it('uses a dated work folder and file only when both agree with the numbered series directory', () => {
  const book = make('A Series Book 2', 'Ann Author');
  book.series = [{ title: 'A Series', seq: null }];
  const folder = '/Ann Author/A Series/Another Volume - 2010';
  expect(ebookFromManifest(book, folder, 'Another Volume.mp3').title).toBe('Another Volume');
  expect(ebookFromManifest(book, folder, 'Other.mp3').title).toBe(book.title);
  expect(ebookFromManifest(book, folder.replace('A Series', 'Other'), 'Another Volume.mp3').title).toBe(book.title);
  book.series[0].seq = '4';
  expect(ebookFromManifest(book, folder, 'Another Volume.mp3').title).toBe(book.title);
});

it('requires corroborating track titles before replacing a duplicated author field', () => {
  const book = make('Frederick Douglass', 'Frederick Douglass');
  const first = 'My Bondage and My Freedom-Part01.mp3';
  const last = 'My Bondage and My Freedom-Part11.mp3';
  expect(ebookFromManifest(book, '/Books', first, last).title).toBe('My Bondage and My Freedom');
  for (const other of [undefined, first, 'Other-Part11.mp3']) {
    expect(ebookFromManifest(book, '/Books', first, other).title).toBe(book.title);
  }
  expect(ebookFromManifest({ ...book, title: 'Some Work' }, '/Books', first, last).title).toBe('Some Work');
});

it('drops a trailing tracker tag only with independent evidence of the work', () => {
  const book = make('The Pillars of the Earth MAM', 'Ken Follett');
  expect(ebookFromManifest(book, '/Books', 'The Pillars of the Earth (Unabridged), Part 1.m4b').title)
    .toEqual('The Pillars of the Earth');
  expect(ebookFromManifest(book, '/Books', 'Other (Unabridged), Part 1.m4b').title).toBe(book.title);
});
