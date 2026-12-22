import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, it } from 'vitest';
import type { CatalogBook } from '@audiostream/shared';
import { normalizeKey } from './grouping.js';
import { isAudioAdaptation, speechEbookQuery } from './ebook-query.js';
import { ebookVolumes } from './ebook-volumes.js';

function recording(title: string, author: string, narrators: string[] = []): CatalogBook {
  return { title, authors: [author], subtitle: null, series: [], defaultEdition: { title, narrators } } as unknown as CatalogBook;
}

it('recovers the title of a named collection filed under its author, only with a matching track', () => {
  const book = recording('Mira Halewick: Stories', 'Mira Halewick');
  const path = '/Mira Halewick/Mira Halewick Stories';
  const trackPaths = ['The Halewick Mysteries Stories of Fog and Forgotten Doors.m4b'];
  const manifest = { path, trackPaths };
  expect(speechEbookQuery(book, manifest, '')?.book).toMatchObject({
    title: 'The Halewick Mysteries', subtitle: 'Stories of Fog and Forgotten Doors', authors: ['Mira Halewick'],
  });
  expect(speechEbookQuery(book, { ...manifest, trackPaths: ['Random novel.m4b'] }, '')).toBeUndefined();
  expect(speechEbookQuery(book, { ...manifest, path: '/Other Author/Mira Halewick Stories' }, '')).toBeUndefined();
  expect(speechEbookQuery(book, { ...manifest, trackPaths: [...trackPaths, 'Another title.m4b'] }, '')).toBeUndefined();
  expect(book.title).toBe('Mira Halewick: Stories');
});

it('uses a more specific single-file title only if corroborated and suitable for a speech check', () => {
  const book = recording('The Craft of Sailing', 'Lina Mae Lark');
  const path = '/Lina Mae Lark/The Craft of Sailing';
  const track = 'The Craft of Coastal Sailing - How to Read Winds, Currents, and Tides in Shallow Waters [B0TEST0001].m4b';
  const query = speechEbookQuery(book, { path, trackPaths: [track] }, '');
  expect(query?.book.title).toBe('The Craft of Coastal Sailing');
  expect(query?.book.subtitle).toBe('How to Read Winds, Currents, and Tides in Shallow Waters');
  for (const file of ['The Amber Highlands - Another Title [B0TEST0001].m4b', 'The Craft of Sailing - Track 01.mp3',
    'The Craft of Sailing Book 2 - Another Title [B0TEST0001].m4b']) {
    expect(speechEbookQuery(book, { path, trackPaths: [file] }, '')).toBeUndefined();
  }
  expect(speechEbookQuery(book, { path, trackPaths: [track], trackTitle: 'A different book' }, '')).toBeUndefined();
});

it('recognizes a single story recorded under its collection name without discarding its author or rewriting the book', () => {
  const book = recording('The Lantern Records 14.5 - Hidden Errands', 'Andre Voss', ['Eli Danner']);
  book.series = [{ title: 'Stories from the Lantern Records', seq: null }];
  const path = '/Eli Danner /The Chronological Lantern Records/The Lantern Records 14.1 - Nightfall';
  const trackPaths = ['11 - 00 - Nightfall - Intro.mp3', '11 - 01 - Nightfall.mp3', '12 - Outro.mp3'];
  const result = speechEbookQuery(book, { path, trackPaths }, '');
  expect(result).toMatchObject({ book: { title: 'Hidden Errands', authors: ['Eli Danner'] }, storyTitle: 'Nightfall' });
  expect(book.authors).toEqual(['Andre Voss']);
  expect(speechEbookQuery(book, { path, trackPaths: ['Intro.mp3', 'Outro.mp3'] }, '')).toBeUndefined();
  expect(speechEbookQuery(book, { path, trackPaths: [...trackPaths, '12 - Another Story.mp3'] }, '')).toBeUndefined();
});

it('uses a degree-free author alias for proof only and keeps the other credited writer', () => {
  const book = recording('The Six Rules of Urban Gardening: A Practical Guide', 'Mira L. Torran PhD');
  book.authors.push('Nika Pryor');
  const authors = ['Mira Torran', 'Mira L. Torran', 'Nika Pryor'];
  expect(speechEbookQuery(book, undefined, '')?.book.authors).toEqual(authors);
  expect(speechEbookQuery({ ...book, authors: [book.authors.join(', ')] }, undefined, '')?.book.authors).toEqual(authors);
  expect(book.authors[0]).toBe('Mira L. Torran PhD');
  expect(speechEbookQuery(recording('Title', 'Mira L. Torran'), undefined, '')).toBeUndefined();
});

it('uses the subtitle of a numbered recording only when the series, track and folder agree', () => {
  const book = recording('The Atlas of Talrin', 'Talrin presented by Beacon Cape Audio');
  const subtitle = 'Travel Notes from a Hidden Valley';
  book.series = [{ title: book.title + ' ' + subtitle, seq: '3' }];
  const path = '/Series/Vol 3 - 2020 - The Atlas of Talrin {Nolan D. Bright}';
  const trackTitle = book.title + ': ' + subtitle + ', Volume 3 (Unabridged)';
  const query = speechEbookQuery(book, { path, trackTitle }, '')?.book;
  expect(query).toMatchObject({ title: subtitle, authors: ['Talrin'], subtitle: 'Volume 3' });
  expect(ebookVolumes(query!)('Travel Notes from a Hidden Valley, Volume 2')).toBe('conflict');
  expect(speechEbookQuery(book, { path, trackTitle: trackTitle.replace('3', '2') }, '')).toBeUndefined();
  expect(speechEbookQuery(book, { path: path.replace('3', '4'), trackTitle }, '')).toBeUndefined();
  expect(speechEbookQuery(book, { path, trackTitle: trackTitle.replace('Hidden', 'Other') }, '')).toBeUndefined();
});

it('matches a clean author from multiple independent, unambiguous local file records only', () => {
  const folder = mkdtempSync(join(tmpdir(), 'ebook-author-'));
  const path = join(folder, 'index.db');
  const db = new DatabaseSync(path);
  const book = recording('A Thousand Lanterns unabridged audio book', 'Darcy Welden');
  book.series = [{ title: 'Lantern Coast', seq: '12' }];
  const title = 'A Thousand Lanterns';
  try {
    db.exec('CREATE TABLE books(title_key,title,author,language,md5); CREATE INDEX by_title ON books(title_key)');
    const add = (author: string, n: number, language = 'english') => db.prepare('INSERT INTO books VALUES(?,?,?,?,?)')
      .run(normalizeKey(title), title, author, language, String(n).padStart(32, '0'));
    add('McVale Rowan', 1);
    add('McVale Rowan', 1);
    expect(speechEbookQuery(book, undefined, path)).toBeUndefined();
    add('Rowan McVale [McVale, Rowan]', 2);
    add('Rowan  Mcvale [Mcvale f.c]', 3);
    add('Another Person', 4, 'french');
    expect(speechEbookQuery(book, undefined, path)?.book).toMatchObject({ title, authors: ['Rowan McVale'] });
    expect(speechEbookQuery(book, { path: '/Darcy Welden/Lantern Coast/12 - A Thousand Lanterns' }, path)).toBeUndefined();
    expect(speechEbookQuery({ ...book, series: [{ title: 'An anthology', seq: null }] }, undefined, path)).toBeUndefined();
    expect(speechEbookQuery({ ...book, authors: ['Rowan McVale'] }, undefined, path)).toBeUndefined();
    const short = recording('Another Work', 'Darcy Welden', ['Reader']);
    short.series = book.series;
    short.defaultEdition.minutes = 35;
    expect(speechEbookQuery(short, { path: '/1951 - A Thousand Lanterns {Reader}' }, path)).toBeUndefined();
    add('Another Person', 5);
    expect(speechEbookQuery(book, undefined, path)).toBeUndefined();
    expect(speechEbookQuery(book, undefined, join(folder, 'missing.db'))).toBeUndefined();
  } finally { db.close(); rmSync(folder, { recursive: true }); }
});

it('recognizes radio and ensemble editions with explicit evidence and avoids ordinary narrations', () => {
  const book = recording('A Story', 'An Author', ['Two Readers', 'Someone Else']);
  expect(isAudioAdaptation(book)).toBe(false);
  expect(isAudioAdaptation(book, { publisher: 'BBC Digital Audio' })).toBe(false);
  expect(isAudioAdaptation(book, { publisher: 'BBC Digital Audio', trackPaths: ['Episode 01.mp3'],
    session: { chapters: [{ title: 'Episode 1' }] } })).toBe(false);
  expect(isAudioAdaptation({ ...book, title: 'A Story: The Complete BBC collection' })).toBe(true);
  expect(isAudioAdaptation(book, { session: { chapters: [{ title: 'Episode 1' }, { title: 'Episode 2' }] }, publisher: 'BBC Digital Audio' })).toBe(true);
  expect(isAudioAdaptation(book, { path: '/Title/Full Cast Edition' })).toBe(true);
  expect(isAudioAdaptation(book, { trackPaths: ['Radio Drama - Disc 1.mp3'] })).toBe(true);
});
