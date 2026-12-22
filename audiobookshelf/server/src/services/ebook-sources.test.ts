import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { PDFDocument } from 'pdf-lib';
import { afterEach, expect, it, vi } from 'vitest';
import type { CatalogBook, Edition } from '@audiostream/shared';
import { searchEbookCatalog } from './ebook-sources.js';

const book = {
  title: 'House of Earth and Blood', subtitle: 'Crescent City, Book 1',
  series: [{ title: 'Crescent City', seq: '1' }], authors: ['Sarah J. Maas'],
} as CatalogBook;
const edition = { language: null } as Edition;
const catalog = { name: 'Test', searchUrl: 'https://catalog.test/search?q={query}' };
afterEach(() => vi.unstubAllGlobals());

function entry(id: string, lang = 'en', subtitle = '', format = 'pdf') {
  const mime = format === 'pdf' ? 'application/pdf' : 'application/epub+zip';
  return `<entry><id>${id}</id><title>House of Earth and Blood</title>
    <author><name>Maas, Sarah J.</name></author><language>${lang}</language><subtitle>${subtitle}</subtitle>
    <link type="${mime}" rel="http://opds-spec.org/acquisition" href="/${id}"/></entry>`;
}

async function serve(...entries: string[]) {
  const pdf = await PDFDocument.create();
  pdf.addPage();
  const file = await pdf.save();
  const requests: string[] = [];
  vi.stubGlobal('fetch', async (url: URL) => {
    if (url.pathname === '/search') return new Response('<feed>' + entries.join('') + '</feed>');
    requests.push(url.pathname);
    return new Response(new Uint8Array(file));
  });
  return requests;
}

it.each([
  ['missing language on audiobook', edition, entry('file')],
  ['missing volume on ebook', { language: 'English' }, entry('file')],
  ['missing language on both', edition, entry('file', '')],
  ['equivalent editions', { language: 'en' }, entry('file', 'eng', 'Book 1') + entry('next', 'English', 'Book 1')],
] as const)('automatically accepts %s', async (_, selected, entries) => {
  const requests = await serve(entries);
  const result = await searchEbookCatalog(catalog, book, selected as Edition);
  expect(result.file?.format).toBe('pdf');
  expect(requests).toEqual(['/file']);
});

it('prefers a confirmed series number, skips conflicting entries, and retries after an invalid EPUB', async () => {
  const requests = await serve(entry('unlabeled', ''), entry('wrong-language', 'fr', 'Book 1', 'epub'),
    entry('wrong-volume', 'eng', 'Crescent City #2', 'epub'), entry('missing-volume', 'en'),
    entry('expected', 'en-US', 'Volume I'), entry('broken', 'english', '', 'epub'), entry('broken', 'english', '', 'epub'));
  expect((await searchEbookCatalog(catalog, book, edition)).file?.format).toBe('pdf');
  expect(requests).toEqual(['/broken', '/expected']);
});

it('does not default an explicit foreign language to English', async () => {
  const requests = await serve(entry('english'), entry('missing', ''), entry('correct', 'fra'));
  expect((await searchEbookCatalog(catalog, book, { language: 'fr-CA' } as Edition)).file?.format).toBe('pdf');
  expect(requests).toEqual(['/correct']);
});

it('rejects explicit conflicts before attempting any download', async () => {
  const requests = await serve(entry('wrong', 'eng', 'Volume 2'), entry('translation', 'es'));
  expect(await searchEbookCatalog(catalog, book, edition)).toEqual({});
  expect(requests).toEqual([]);
});

it('ranks the local English volume 1 EPUB first and never repeats a denied member request', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ebook-review-'));
  const path = join(dir, 'books.db');
  const db = new DatabaseSync(path);
  try {
    db.exec('CREATE TABLE books(title_key, title, author, language, volume, edition, format, md5)');
    const insert = db.prepare("INSERT INTO books VALUES('houseofearthandblood',?,?,?,?,'',?,?)");
    for (const [id, lang, volume, format] of [
      ['a','english','2','epub'], ['b','english','','epub'], ['c','english','','pdf'],
      ['d','other','1','epub'], ['e','english','1','epub'], ['f','english','1','pdf'],
    ]) insert.run(book.title, book.authors[0], lang, volume, format, id.repeat(32));
    const attempts: string[] = [];
    vi.stubGlobal('fetch', async (url: URL) => {
      attempts.push(url.searchParams.get('md5')!);
      return Response.json({ error: 'Not a member' }, { status: 403 });
    });
    const local = { ...catalog, searchType: 'local' as const, indexPath: path,
      anna: { baseUrl: 'https://catalog.test', secretKey: 'test' } };
    await expect(searchEbookCatalog(local, book, edition)).rejects.toThrow();
    expect(attempts).toEqual(['e'.repeat(32)]);
  } finally {
    db.close();
    rmSync(dir, { recursive: true });
  }
});
