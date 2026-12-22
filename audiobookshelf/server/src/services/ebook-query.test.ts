import { expect, it } from 'vitest';
import type { CatalogBook } from '@audiostream/shared';
import { ebookFromManifest, normalizeEbookBook } from './ebook-query.js';

const make = (title: string, author: string, subtitle: string | null = null) =>
  ({ id: 'abs::1', title, authors: [author], subtitle, series: [] as CatalogBook['series'], inLibrary: true } as CatalogBook);

it('uses the explicit byline when the audio author is the reader, without mutating the original', () => {
  const original = make('Frostweaver by Landon Bellwick', 'Edwin Fay');
  expect(normalizeEbookBook(original)).toMatchObject({ title: 'Frostweaver', authors: ['Landon Bellwick'], id: original.id });
  expect(original.authors).toEqual(['Edwin Fay']);
  expect(original.title).toBe('Frostweaver by Landon Bellwick');
});

it.each([
  ['BR12 - MAGES AT SEA by Landon Bellwick', 'MAGES AT SEA', 'BR', '12'],
  ['The Lantern Records 09.4 - It’s My Compass Now', 'It’s My Compass Now', 'The Lantern Records', '9.4'],
  ['[Wind and Salt, Book 1] The Bell of the Isles', 'The Bell of the Isles', 'Wind and Salt', '1'],
  ['[RC 19] - The Red Orchard', 'The Red Orchard', 'RC', '19'],
  ['The Tideglass Archive 4: Hour of Frost (1 of 6)', 'Hour of Frost', 'The Tideglass Archive', '4'],
])('keeps series information when cleaning %s', (title, expected, series, seq) => {
  expect(normalizeEbookBook(make(title, 'Writer'))).toMatchObject({ title: expected, series: [{ title: series, seq }] });
});

it.each([
  ['Vera Dellmark - Windbound [B001234567].m4b', 'Windbound'],
  ['02 - Signal Keeper', 'Signal Keeper'],
  ['The Boatman’s Bell (Unabridged)', 'The Boatman’s Bell'],
  ['A Ring of Embers (read by Gil Drew)', 'A Ring of Embers'],
  ['Orwin Versus The Broken Clock [Dramatized Adaptation]', 'Orwin Versus The Broken Clock'],
  ['We Are Starlight (We Are Lost)', 'We Are Starlight (We Are Lost)'],
  ['By Order of the Cartographer', 'By Order of the Cartographer'],
  ['Footsteps by the Lake', 'Footsteps by the Lake'],
  ['2147', '2147'],
  ['Harbor: The Lamplighters', 'Harbor: The Lamplighters'],
])('normalizes audio tags conservatively in %s', (raw, expected) => {
  expect(normalizeEbookBook(make(raw, 'Vera Dellmark'))).toMatchObject({ title: expected, authors: ['Vera Dellmark'] });
});

it('deduplicates a subtitle and moves an explicit series suffix to subtitle', () => {
  expect(normalizeEbookBook(make('Title: Long Subtitle (Unabridged)', 'Author', 'Long Subtitle')))
    .toMatchObject({ title: 'Title', subtitle: 'Long Subtitle' });
  expect(normalizeEbookBook(make('StarWake: Southern Passage, Book 2', 'Jasper Thorne')))
    .toMatchObject({ title: 'StarWake', subtitle: 'Southern Passage, Book 2' });
});

it('removes a parenthesized sequence only when the series and sequence agree', () => {
  const book = make('LUMA: (4) Shadows of Ash', 'Floyd Selkin');
  expect(normalizeEbookBook(book).title).toBe(book.title);
  for (const [title, seq] of [['Luma', '5'], ['Other series', '4']]) {
    expect(normalizeEbookBook({ ...book, series: [{ title, seq }] }).title).toBe(book.title);
  }
  book.series = [{ title: 'Luma', seq: '4' }];
  expect(normalizeEbookBook(book)).toMatchObject({ title: 'Shadows of Ash', series: book.series });
});

it('prefers the named series over its filename abbreviation when sequence numbers agree', () => {
  const book = make('BR16 BELL TOWERS by Landon Bellwick', 'Read by Nate Farlow');
  book.series = [{ title: 'Brassreach', seq: '16' }];
  expect(normalizeEbookBook(book)).toMatchObject({ title: 'BELL TOWERS', authors: ['Landon Bellwick'], series: book.series });
});

it('corrects a narrator-author reversal only with an exact author folder match', () => {
  const book = make('The Lantern Records 08.0 - Silent Signal', 'Andre Voss');
  book.defaultEdition = { narrators: ['Eli Danner'] } as CatalogBook['defaultEdition'];
  book.series = [{ title: 'The Chronological Lantern Records', seq: null }];
  for (const path of ['/Eli Danner /The Chronological Lantern Records/title', '/Eli Danner/title/']) {
    const corrected = ebookFromManifest(book, path);
    expect(corrected.authors).toEqual(['Eli Danner']);
    expect(normalizeEbookBook(corrected).title).toBe('Silent Signal');
    expect(corrected.defaultEdition).toBe(book.defaultEdition);
    expect(corrected).not.toHaveProperty('path');
  }
  expect(book.authors).toEqual(['Andre Voss']);
  for (const path of [undefined, '/Eli Danner/Other/Series/title', '/Eli Danner/Andre Voss/title',
    '/Eli Danner and Friends/title', '/Eli/title', '/Eli Danner/Somebody Else/title']) {
    expect(ebookFromManifest(book, path).authors).toEqual(book.authors);
  }
  const coauthored = { ...book, authors: ['Andre Voss', 'Another Writer'] };
  expect(ebookFromManifest(coauthored, '/Eli Danner/title').authors).toEqual(coauthored.authors);
  book.defaultEdition.narrators.push('Another Narrator');
  expect(ebookFromManifest(book, '/Eli Danner/title').authors).toEqual(book.authors);
  book.defaultEdition.narrators = ['Danner'];
  expect(ebookFromManifest(book, '/Danner/title').authors).toEqual(book.authors);
});

it.each([['1', 'Seeking Canopus', '[7]'], ['7', 'Follow the Comet', '']])(
  'recovers a folder title only with a matching series and sequence %s', (seq, title, tag) => {
    const book = make('Skymark Book ' + seq, 'Ezra J. Venn');
    const folder = '/Vol ' + seq + ' - 1993 - ' + title + tag + ' {Lars Merrit}';
    expect(ebookFromManifest(book, folder)).toEqual(book);
    book.series = [{ title: 'Skymark', seq }];
    expect(ebookFromManifest(book, folder)).toEqual({ ...book, title });
    expect(ebookFromManifest(book, folder.replace('Vol ' + seq, 'Vol 5'))).toEqual(book);
    expect(ebookFromManifest(book, '/invalid')).toEqual(book);
    book.series[0].seq = '4';
    expect(ebookFromManifest(book, folder)).toEqual(book);
  });

it.each(['Gatekeeper', 'Moonfall'])('takes %s from a subtitle when title is only the known series', title => {
  const book = make('LUMA', 'Author', title + ' (Unabridged)');
  expect(ebookFromManifest(book)).toEqual(book);
  book.series = [{ title: 'Luma', seq: '21' }];
  expect(ebookFromManifest(book)).toEqual({ ...book, title, subtitle: null });
  expect(normalizeEbookBook(book)).toEqual({ ...book, title, subtitle: null });
  expect(book.title).toBe('LUMA');
});

it('handles a shared series suffix with a confirmed reader credit', () => {
  const book = make('The Lantern Records 11.9 - Griffins at Dawn (Kedrow)', 'Lucian Kedrow');
  book.defaultEdition = { narrators: ['Eli Danner'] } as CatalogBook['defaultEdition'];
  book.series = [{ title: 'Stories from the Lantern Records', seq: null }];
  expect(normalizeEbookBook(ebookFromManifest(book, '/Eli Danner/The Chronological Lantern Records/title')))
    .toMatchObject({authors:['Eli Danner'],title:'Griffins at Dawn'});
  expect(ebookFromManifest(book, '/Eli Danner/Other/title')).toEqual(book);
});

it('separates explicit contributor roles without splitting inverted authors', () => {
  expect(normalizeEbookBook(make('Stories','Mara Kendel, Ayra Sel - illustrator')).authors).toEqual(['Mara Kendel']);
  expect(normalizeEbookBook(make('Stories','Kendel, Mara')).authors).toEqual(['Kendel, Mara']);
  expect(normalizeEbookBook(make('Stories','Talrin presented by Beacon Cape Audio')).authors).toEqual(['Talrin']);
});
it('handles a known series followed by a decimal sequence without punctuation', () => {
  const book=make('The Archipelago 0.2 The Eddy','Jasper D.N. Kells');
  expect(normalizeEbookBook(book).title).toEqual(book.title);
  book.series=[{title:'The Archipelago',seq:'7'}];
  expect(normalizeEbookBook(book).title).toEqual('The Eddy');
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
  const book = make('Perry Moorland', 'Perry Moorland');
  const first = 'My Journal and My Compass-Part01.mp3';
  const last = 'My Journal and My Compass-Part11.mp3';
  expect(ebookFromManifest(book, '/Books', first, last).title).toBe('My Journal and My Compass');
  for (const other of [undefined, first, 'Other-Part11.mp3']) {
    expect(ebookFromManifest(book, '/Books', first, other).title).toBe(book.title);
  }
  expect(ebookFromManifest({ ...book, title: 'Some Work' }, '/Books', first, last).title).toBe('Some Work');
});

it('drops a trailing tracker tag only with independent evidence of the work', () => {
  const book = make('The Arches of the Vale MAM', 'Ronan Vire');
  expect(ebookFromManifest(book, '/Books', 'The Arches of the Vale (Unabridged), Part 1.m4b').title)
    .toEqual('The Arches of the Vale');
  expect(ebookFromManifest(book, '/Books', 'Other (Unabridged), Part 1.m4b').title).toBe(book.title);
});
