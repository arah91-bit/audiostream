import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { CatalogBook } from '@audiostream/shared';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { normalizeKey } from './grouping.js';
import { partBook, type AudioPart } from './ebook-parts.js';
import { referenceVolume } from './ebook-reference.js';

const book = { title: 'Pocket Field Introductions', authors: ['Ada Welden'], subtitle: null,
  series: [], defaultEdition: { title: 'Pocket Field Introductions', language: 'en' } } as unknown as CatalogBook;
const weaving: AudioPart = { title: 'Weaving', number: 2, start: 1000, end: 8200 };
const qualified = 'Weaving: A Pocket Field Introduction';
let directory: string;
let path: string;
let db: DatabaseSync;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'reference-volumes-'));
  path = join(directory, 'index.db');
  db = new DatabaseSync(path);
  db.exec('CREATE TABLE books(title_key, title, author, language, volume); CREATE INDEX by_title ON books(title_key)');
});

afterEach(() => {
  db.close();
  rmSync(directory, { recursive: true });
});

function add(title: string, author: string, language = 'english', volume = '') {
  db.prepare('INSERT INTO books VALUES(?,?,?,?,?)').run(normalizeKey(title), title, author, language, volume);
}

it('derives a qualified series volume without using the first recording’s author', () => {
  add('Weaving', 'Ada Welden');
  add('Weaving: Pocket Field Introduction', 'Edwin Morlen');
  add('Weaving. A pocket field introduction', 'Morlen, Edwin', 'english', '2');
  add(qualified, 'Edwin Morlen [Morlen, Edwin]');
  const volume = referenceVolume(book, weaving, path);
  expect(volume).toMatchObject({
    title: qualified, authors: ['Edwin Morlen'], series: [{ title: book.title, seq: '2' }],
    defaultEdition: { title: qualified, minutes: 120 },
  });
  expect(book.authors).toEqual(['Ada Welden']);
  expect(weaving.title).toBe('Weaving');
});

it('skips generic topics, conflicting language or volume, and unavailable metadata', () => {
  add('Weaving', 'A Writer');
  add('Weaving: A Pocket Field Introduction Companion', 'A Writer');
  add(qualified, 'A Writer', 'de');
  add(qualified, 'A Writer', 'en', '11');
  add(qualified, 'Unknown');
  expect(referenceVolume(book, weaving, path)).toBeUndefined();
  expect(referenceVolume(book, weaving)).toBeUndefined();
  expect(referenceVolume(book, weaving, join(directory, 'missing.db'))).toBeUndefined();
  db.exec('DROP TABLE books');
  expect(referenceVolume(book, weaving, path)).toBeUndefined();
});

it('requires the track artist to resolve competing writers for one title', () => {
  const part = { ...weaving, title: 'Beekeeping', number: 29 };
  add('Beekeeping: A Pocket Field Introduction', 'Lett, Arthur');
  add('Beekeeping: A Pocket Field Introduction', 'Bryn Lett');
  expect(referenceVolume(book, part, path)).toBeUndefined();
  expect(referenceVolume(book, { ...part, artist: 'Bryn Lett' }, path)?.authors).toEqual(['Bryn Lett']);
  expect(referenceVolume(book, { ...part, artist: 'Another Author' }, path)).toBeUndefined();
});

it('accepts corroborated initials, coauthors, and conjunctions in subject titles', () => {
  const title = 'Coastal and Inland Navigation: A Pocket Field Introduction';
  add(title, 'Wale, Bram;Deller, Ana');
  const part = { ...weaving, title: 'Coastal & Inland Navigation', artist: 'Ana Deller & Bram Wale' };
  expect(referenceVolume(book, part, path)).toMatchObject({ title, authors: ['Ana Deller', 'Bram Wale'] });
  add('Orcharding: A Pocket Field Introduction', 'Galen Hale [Hale, Galen]');
  const orcharding = { ...weaving, title: 'Orcharding', artist: 'Galen M. Hale' };
  expect(referenceVolume(book, orcharding, path)?.authors[0]).toBe('Galen Hale');
});

it('allows one omitted interior letter only with an exact artist and one qualified title', () => {
  const part = { ...weaving, title: 'Estuary Cartograhy', artist: 'Nina Cadell' };
  const title = 'Estuary Cartography: A Pocket Field Introduction';
  add(title, 'Nina Cadell');
  expect(referenceVolume(book, part, path)?.title).toBe(title);
  expect(referenceVolume(book, { ...part, artist: undefined }, path)).toBeUndefined();
  expect(referenceVolume(book, { ...part, artist: 'Nina A. Cadell' }, path)).toBeUndefined();
  add('Estuary Cartographies: A Pocket Field Introduction', 'Nina Cadell');
  expect(referenceVolume(book, part, path)?.title).toBe(title);
  add('Estuary CartograhyX: A Pocket Field Introduction', 'Nina Cadell');
  expect(referenceVolume(book, part, path)?.title).toBe(title);
  add('Estuary Cartograhhy: A Pocket Field Introduction', 'Nina Cadell');
  expect(referenceVolume(book, part, path)).toBeUndefined();
});

it('keeps ordinary books and collections on their existing part lookup', () => {
  add(qualified, 'Other Author');
  for (const title of ['Collected Stories', 'The Complete Novels', 'The Classics', 'Books 1-3', 'The Weaving Collection']) {
    const ordinary = { ...book, title };
    expect(referenceVolume(ordinary, weaving, path)).toEqual(partBook(ordinary, weaving));
  }
});
