import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { CatalogBook } from '@audiostream/shared';
import { afterEach, expect, it } from 'vitest';
import { collectionBooks } from './ebook-collections.js';
import { ebookMatch } from './ebook-releases.js';
import { normalizeKey } from './grouping.js';

const book = {
  title: 'A Late Visit', authors: ['Jane Hill'], subtitle: 'Book 4.5',
  series: [{ title: 'The Night Watch', seq: '4.5' }], defaultEdition: { language: 'en' },
} as CatalogBook;

let directory: string;
afterEach(() => { if (directory) rmSync(directory, { recursive: true, force: true }); });

function metadata(...entries: [string, string][]) {
  directory = mkdtempSync(join(tmpdir(), 'ebook-collections-'));
  const path = join(directory, 'books.db');
  const db = new DatabaseSync(path);
  try {
    db.exec('CREATE TABLE books(title_key, title, author); CREATE INDEX by_title ON books(title_key)');
    const insert = db.prepare('INSERT INTO books VALUES(?,?,?)');
    for (const [title, author] of entries) insert.run(normalizeKey(title), title, author);
  } finally {
    db.close();
  }
  return path;
}

it('prioritizes an explicit story listing over a collection in the same series and caps distinct candidates', () => {
  const path = metadata(
    ['Moonlight: Stories from the Night Watch', 'Hill Jane'],
    ['Moonlight: Stories from the Night Watch', 'Jane Hill'],
    ['First Watch: A Night Watch Collection', 'Hill, Jane'],
    ['Midnight (Daybreak; A Late Visit; Horizons)', 'Jane Hill'],
  );
  const releases = [
    'Moonlight by Jane Hill [ENG / EPUB MOBI]', 'Moonlight - Jane Hill.epub',
    'Jane Hill - First Watch.epub', 'Midnight by Jane Hill [ENG / EPUB]',
  ];
  const candidates = collectionBooks(path, book, releases);
  expect(candidates.map(c => c.title)).toEqual(['Midnight', 'Moonlight']);
  for (const candidate of candidates) {
    const match = ebookMatch(candidate, book.defaultEdition);
    expect(releases.some(label => match.release(label)?.format === 'epub')).toBe(true);
  }
  expect(book.title).toBe('A Late Visit');
});

it('requires matching authors, whole titles and collection evidence from the local index', () => {
  const path = metadata(
    ['Midnight: The Night Watch', 'Jane Hill'],
    ['Moonlight: Stories from the Night Watch', 'Jane Hillman'],
    ['Sunrise: Stories from the Night Watchers', 'Jane Hill'],
    ['Nightfall (A Late Visitor; Dawn)', 'Jane Hill'],
    ['Shadows: A Night Watch Anthology', 'Jane Hill'],
    ['Noon: Night Watch Tales', 'Jane Hill'],
  );
  expect(collectionBooks(path, book, [
    'Midnight - Jane Hill.epub', 'Moonlight - Jane Hill.epub', 'Sunrise - Jane Hill.epub',
    'Nightfall - Jane Hill.epub', 'Shadow - Jane Hill.epub', 'Shadows - Hill.epub',
    'Noon by Jane Hill [FRENCH / EPUB]', 'Noon by Jane Hill [PDF]', 'Noon by Jane Hillman.epub',
  ])).toEqual([]);
});

it('declines to suggest a collection when optional metadata is missing', () => {
  const path = metadata();
  expect(collectionBooks(path + '.missing', book, ['Midnight - Jane Hill.epub'])).toEqual([]);
});
