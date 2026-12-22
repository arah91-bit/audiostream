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
  const book = recording('Edith Wharton: Stories', 'Edith Wharton');
  const path = '/Edith Wharton/Edith Wharton Stories';
  const trackPaths = ['The Wharton Gothics Stories of the Unnatural and the Supernatural.m4b'];
  const manifest = { path, trackPaths };
  expect(speechEbookQuery(book, manifest, '')?.book).toMatchObject({
    title: 'The Wharton Gothics', subtitle: 'Stories of the Unnatural and the Supernatural', authors: ['Edith Wharton'],
  });
  expect(speechEbookQuery(book, { ...manifest, trackPaths: ['Random novel.m4b'] }, '')).toBeUndefined();
  expect(speechEbookQuery(book, { ...manifest, path: '/Other Author/Edith Wharton Stories' }, '')).toBeUndefined();
  expect(speechEbookQuery(book, { ...manifest, trackPaths: [...trackPaths, 'Another title.m4b'] }, '')).toBeUndefined();
  expect(book.title).toBe('Edith Wharton: Stories');
});

it('uses a more specific single-file title only if corroborated and suitable for a speech check', () => {
  const book = recording('The Art of Living', 'Thich Nhat Hanh');
  const path = '/Thich Nhat Hanh/The Art of Living';
  const track = 'The Art of Mindful Living - How to Bring Love, Compassion, and Inner Peace into Your Daily Life [B079TLVRLZ].m4b';
  const query = speechEbookQuery(book, { path, trackPaths: [track] }, '');
  expect(query?.book.title).toBe('The Art of Mindful Living');
  expect(query?.book.subtitle).toBe('How to Bring Love, Compassion, and Inner Peace into Your Daily Life');
  for (const file of ['The Great Outdoors - Another Title [B079TLVRLZ].m4b', 'The Art of Living - Track 01.mp3',
    'The Art of Living Book 2 - Another Title [B079TLVRLZ].m4b']) {
    expect(speechEbookQuery(book, { path, trackPaths: [file] }, '')).toBeUndefined();
  }
  expect(speechEbookQuery(book, { path, trackPaths: [track], trackTitle: 'A different book' }, '')).toBeUndefined();
});

it('recognizes a single story recorded under its collection name without discarding its author or rewriting the book', () => {
  const book = recording('The Dresden Files 12.5 - Side Jobs', 'James Marsters', ['Jim Butcher']);
  book.series = [{ title: 'Stories from the Dresden Files', seq: null }];
  const path = '/Jim Butcher /The Chronological Dresden Files/The Dresden Files 12.1 - Aftermath';
  const trackPaths = ['11 - 00 - Aftermath - Intro.mp3', '11 - 01 - Aftermath.mp3', '12 - Outro.mp3'];
  const result = speechEbookQuery(book, { path, trackPaths }, '');
  expect(result).toMatchObject({ book: { title: 'Side Jobs', authors: ['Jim Butcher'] }, storyTitle: 'Aftermath' });
  expect(book.authors).toEqual(['James Marsters']);
  expect(speechEbookQuery(book, { path, trackPaths: ['Intro.mp3', 'Outro.mp3'] }, '')).toBeUndefined();
  expect(speechEbookQuery(book, { path, trackPaths: [...trackPaths, '12 - Another Story.mp3'] }, '')).toBeUndefined();
});

it('uses a degree-free author alias for proof only and keeps the other credited writer', () => {
  const book = recording('The Seven Principles for Making Marriage Work: A Practical Guide', 'John M. Gottman PhD');
  book.authors.push('Nan Silver');
  const authors = ['John Gottman', 'John M. Gottman', 'Nan Silver'];
  expect(speechEbookQuery(book, undefined, '')?.book.authors).toEqual(authors);
  expect(speechEbookQuery({ ...book, authors: [book.authors.join(', ')] }, undefined, '')?.book.authors).toEqual(authors);
  expect(book.authors[0]).toBe('John M. Gottman PhD');
  expect(speechEbookQuery(recording('Title', 'John M. Gottman'), undefined, '')).toBeUndefined();
});

it('uses the subtitle of a numbered recording only when the series, track and folder agree', () => {
  const book = recording('The Tao of Seneca', 'Seneca presented by Tim Ferriss Audio');
  const subtitle = 'Practical Letters from a Stoic Master';
  book.series = [{ title: book.title + ' ' + subtitle, seq: '3' }];
  const path = '/Series/Vol 3 - 2016 - The Tao of Seneca {John A. Robinson}';
  const trackTitle = book.title + ': ' + subtitle + ', Volume 3 (Unabridged)';
  const query = speechEbookQuery(book, { path, trackTitle }, '')?.book;
  expect(query).toMatchObject({ title: subtitle, authors: ['Seneca'], subtitle: 'Volume 3' });
  expect(ebookVolumes(query!)('Practical Letters from a Stoic Master, Volume 2')).toBe('conflict');
  expect(speechEbookQuery(book, { path, trackTitle: trackTitle.replace('3', '2') }, '')).toBeUndefined();
  expect(speechEbookQuery(book, { path: path.replace('3', '4'), trackTitle }, '')).toBeUndefined();
  expect(speechEbookQuery(book, { path, trackTitle: trackTitle.replace('Stoic', 'Other') }, '')).toBeUndefined();
});

it('matches a clean author from multiple independent, unambiguous local file records only', () => {
  const folder = mkdtempSync(join(tmpdir(), 'ebook-author-'));
  const path = join(folder, 'index.db');
  const db = new DatabaseSync(path);
  const book = recording('A Thousand Sons unabridged audio book', 'Martin Ellis');
  book.series = [{ title: 'Horus Heresy', seq: '12' }];
  const title = 'A Thousand Sons';
  try {
    db.exec('CREATE TABLE books(title_key,title,author,language,md5); CREATE INDEX by_title ON books(title_key)');
    const add = (author: string, n: number, language = 'english') => db.prepare('INSERT INTO books VALUES(?,?,?,?,?)')
      .run(normalizeKey(title), title, author, language, String(n).padStart(32, '0'));
    add('McNeill Graham', 1);
    add('McNeill Graham', 1);
    expect(speechEbookQuery(book, undefined, path)).toBeUndefined();
    add('Graham McNeill [McNeill, Graham]', 2);
    add('Graham  Mcneill [Mcneill f.c]', 3);
    add('Another Person', 4, 'french');
    expect(speechEbookQuery(book, undefined, path)?.book).toMatchObject({ title, authors: ['Graham McNeill'] });
    expect(speechEbookQuery(book, { path: '/Martin Ellis/Horus Heresy/12 - A Thousand Sons' }, path)).toBeUndefined();
    expect(speechEbookQuery({ ...book, series: [{ title: 'An anthology', seq: null }] }, undefined, path)).toBeUndefined();
    expect(speechEbookQuery({ ...book, authors: ['Graham McNeill'] }, undefined, path)).toBeUndefined();
    const short = recording('Another Work', 'Martin Ellis', ['Reader']);
    short.series = book.series;
    short.defaultEdition.minutes = 35;
    expect(speechEbookQuery(short, { path: '/1956 - A Thousand Sons {Reader}' }, path)).toBeUndefined();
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
