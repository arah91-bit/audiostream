import { openDatabase } from '../db/sqlite.js';
import { DatabaseSync } from 'node:sqlite';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { memberDelivery } from '../services/anna-delivery.js';
import { createHash } from 'node:crypto';
import { PDFDocument } from 'pdf-lib';
import { afterEach, expect, it, vi } from 'vitest';
import type { CatalogBook, Edition } from '@audiostream/shared';
import { buildApp } from '../app.js';
import { AbsClient } from '../clients/abs.js';
import { SpokarrClient } from '../clients/spokarr.js';
import type { AppConfig } from '../config.js';
import { SESSION_COOKIE_NAME, sealSession } from '../lib/cookie.js';
import { ebookCatalogsFromEnvironment, searchEbookCatalog } from '../services/ebook-sources.js';

const config: AppConfig = {
  port: 0, nodeEnv: 'test', absUrl: 'http://abs.test', absLibraryId: 'lib',
  spokarrUrl: 'http://spokarr.test', spokarrAdminUser: '', spokarrAdminPass: '',
  sessionSecret: 'test-secret-0123456789abcdef0123456789abcdef', pushbulletApiKey: '', dbPath: ':memory:',
};
const edition: Edition = {
  asins: ['B09CFYHSBQ'], primaryAsin: 'B09CFYHSBQ', title: 'A Test Book',
  narrators: [], isGraphicAudio: false, isUnabridged: true, isUsaRegion: true,
  releaseDate: null, minutes: null, partCount: 1, coverUrl: null, libraryItemId: null,
  language: 'English',
};
const book: CatalogBook = {
  id: `writer::${'α'.repeat(70)}`, title: edition.title, subtitle: null, authors: ['A. Writer'],
  series: [], summary: null, coverUrl: null, inLibrary: false, libraryItemId: null,
  defaultEdition: edition, editions: [edition],
};

function headers(id = 'reader', type = 'user') {
  const token = sealSession({
    absToken: id, user: { id, username: id, type },
  }, config.sessionSecret);
  return { cookie: `${SESSION_COOKIE_NAME}=${token}` };
}

function feed(language: string, extra = '') {
  return `<feed xmlns:dcterms="http://purl.org/dc/terms/">
    <entry><id>edition-1</id><title>A Test Book</title><author><name>Writer, A.</name></author>
      <dcterms:language>${language}</dcterms:language>
      <link rel="http://opds-spec.org/acquisition" href="/book.pdf" type="application/pdf"/>
    </entry>${extra}
  </feed>`;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const { resolveHost, download } = vi.hoisted(() => ({ resolveHost: vi.fn(), download: vi.fn() }));
vi.mock('node:dns/promises', async (original) => ({ ...await original<typeof import('node:dns/promises')>(), lookup: resolveHost }));
vi.mock('node:https', async (original) => ({ ...await original<typeof import('node:https')>(), get: download }));

async function setupRecovery() {
  const abs = new AbsClient(config.absUrl, config.absLibraryId);
  vi.spyOn(abs, 'findItemByAsinOrTitle').mockResolvedValue(null);
  vi.spyOn(abs, 'sessionIsAdmin').mockResolvedValue(true);
  resolveHost.mockReset().mockResolvedValue({ address: '8.8.8.8' });
  download.mockReset();
  const app = await buildApp({ config, abs, spokarr: new SpokarrClient('', '', ''), ebookCatalogs: [] });
  const url = '/api/owner/ebooks';
  const owner = headers('owner', 'admin');
  const list = async () => (await app.inject({ url, headers: owner })).json().items;
  const start = (user: string) => app.inject({
    method: 'POST', url: '/api/ebooks', headers: headers(user), payload: { book, asin: edition.primaryAsin },
  });
  const recover = (payload: object, auth = owner) => app.inject({
    method: 'POST', url: url + '/import', headers: auth, payload,
  });
  return { app, list, start, recover };
}

function serveDownload(bytes: Uint8Array | string, statusCode = 200, headers = {}) {
  download.mockImplementationOnce((_options, respond) => {
    respond(Object.assign(Readable.from([Buffer.from(bytes)]), { statusCode, headers }));
    return new EventEmitter();
  });
}

it('keeps an unresolved import after unsafe links, private DNS, redirects, oversized files or invalid content', async () => {
  const { app, list, start, recover } = await setupRecovery();
  try {
    await start('first');
    await vi.waitFor(async () => expect(await list()).toHaveLength(1));
    const [target] = await list();
    for (const url of ['file:///book.epub', 'http://files.test/', 'https://user:pw@files.test/',
      'https://127.0.0.1/', 'https://[::1]/', 'https://files.test:8000/']) {
      expect((await recover({ ...target, url })).statusCode).toBe(400);
    }
    expect(resolveHost).not.toHaveBeenCalled();
    const payload = { ...target, url: 'https://files.test/book?token=secret' };
    resolveHost.mockResolvedValueOnce({ address: '192.168.1.1' });
    expect((await recover(payload)).statusCode).toBe(422);
    expect(download).not.toHaveBeenCalled();
    serveDownload('', 302, { location: 'https://elsewhere.test' });
    const pdf = await PDFDocument.create();
    pdf.addPage();
    serveDownload(await pdf.save(), 200, { 'content-length': '67108865' });
    serveDownload('<html>Sign in</html>');
    for (let attempt = 0; attempt < 3; attempt++) {
      const result = await recover(payload);
      expect(result.statusCode).toBe(422);
      expect(result.body).not.toContain('secret');
    }
    expect(download).toHaveBeenCalledTimes(3);
    expect(await list()).toEqual([target]);
  } finally {
    await app.close();
  }
});

it('discards a late manual download when the listener starts a fresh search', async () => {
  const { app, list, start, recover } = await setupRecovery();
  try {
    await start('first');
    await vi.waitFor(async () => expect(await list()).toHaveLength(1));
    const [target] = await list();
    const payload = { ...target, url: 'https://files.test/book.pdf' };
    let finish!: () => void;
    resolveHost.mockImplementationOnce(() => new Promise(resolve => {
      finish = () => resolve({ address: '8.8.8.8' });
    }));
    const pdf = await PDFDocument.create();
    pdf.addPage();
    serveDownload(await pdf.save());
    const pending = recover(payload).then(result => result.statusCode);
    await vi.waitFor(() => expect(finish).toBeDefined());
    expect((await recover(payload)).statusCode).toBe(409);
    await start('first');
    finish();
    expect(await pending).toBe(409);
    await vi.waitFor(async () => expect((await list())[0].updatedAt).toBeGreaterThan(target.updatedAt));
  } finally {
    await app.close();
  }
});

it('lets only the owner resolve one listener’s ebook from a direct download without sharing the URL', async () => {
  const { app, list, start, recover } = await setupRecovery();
  try {
    await start('first');
    await start('second');
    await vi.waitFor(async () => expect(await list()).toHaveLength(2));
    const target = (await list()).find((item: { userId: string }) => item.userId === 'first');
    expect(target).toEqual({
      userId: 'first', bookId: book.id, title: book.title, authors: book.authors,
      asin: edition.primaryAsin, updatedAt: expect.any(Number), status: 'unavailable',
    });

    const payload = { userId: 'first', bookId: book.id, updatedAt: target.updatedAt, url: 'https://files.test/book?token=secret' };
    expect((await app.inject({ url: '/api/owner/ebooks', headers: headers() })).statusCode).toBe(401);
    expect((await recover(payload, headers())).statusCode).toBe(401);
    expect((await recover({ ...payload, updatedAt: target.updatedAt - 1 })).statusCode).toBe(409);
    expect(download).not.toHaveBeenCalled();

    const pdf = await PDFDocument.create();
    pdf.addPage();
    const bytes = await pdf.save();
    serveDownload(bytes);
    const result = await recover(payload);
    expect(result.statusCode).toBe(200);
    expect(result.json()).toEqual({ format: 'pdf' });
    expect(download.mock.calls[0][0]).toMatchObject({
      hostname: '8.8.8.8', servername: 'files.test', headers: { host: 'files.test' }, path: '/book?token=secret',
    });
    expect(await list()).toEqual([expect.objectContaining({ userId: 'second' })]);
    const listener = await app.inject({ url: '/api/ebooks', headers: headers('first') });
    expect(listener.json().items[0]).toMatchObject({ status: 'ready', asset: { source: 'Manual import' } });
    expect(listener.body).not.toContain('secret');
    const url = '/api/ebooks/file?id=' + encodeURIComponent(book.id);
    expect((await app.inject({ url, headers: headers('first') })).rawPayload).toEqual(Buffer.from(bytes));
    expect((await app.inject({ url, headers: headers('second') })).statusCode).toBe(404);
    expect((await recover(payload)).statusCode).toBe(409);
    expect(download).toHaveBeenCalledOnce();
  } finally {
    await app.close();
  }
});

it.each([
  ['failed', new Response(null, { status: 503 }), 'failed'],
  ['unavailable', new Response('<feed/>'), 'No matching ebook'],
  ['needs-review', new Response(feed('').replace('<author>', '<contributor>Translator</contributor><author>')), 'review'],
] as const)('alerts the owner once per %s ebook import, even while the listener polls', async (status, response, reason) => {
  const notes: string[] = [];
  vi.stubGlobal('fetch', async (url: URL | string, init: RequestInit) => {
    if (String(url) === 'https://api.pushbullet.com/v2/pushes') {
      notes.push(String(init.body));
      return Response.json({});
    }
    return response.clone();
  });
  const abs = new AbsClient(config.absUrl, config.absLibraryId);
  vi.spyOn(abs, 'findItemByAsinOrTitle').mockResolvedValue(null);
  const app = await buildApp({
    config: { ...config, pushbulletApiKey: 'test-key' }, abs, spokarr: new SpokarrClient('', '', ''),
    ebookCatalogs: [{ name: 'Test', searchUrl: 'https://catalog.test/search?secret=private' }],
  });
  try {
    const url = '/api/ebooks';
    const payload = { book, asin: edition.primaryAsin };
    await app.inject({ method: 'POST', url, headers: headers(), payload });
    await vi.waitFor(() => expect(notes).toHaveLength(1));
    for (let i = 0; i < 2; i++) {
      const list = await app.inject({ url, headers: headers() });
      expect(list.json().items[0].status).toBe(status);
    }
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain(book.title);
    expect(notes[0]).toContain(reason);
    expect(notes[0]).toContain('/setup#ebooks');
    expect(notes[0]).not.toContain('private');
    await app.inject({ method: 'POST', url: url + '/retry?id=' + encodeURIComponent(book.id), headers: headers() });
    await vi.waitFor(() => expect(notes).toHaveLength(2));
  } finally {
    await app.close();
  }
});

it('persists a matched ebook separately, rejects a translation mismatch, and scopes the file to its listener', async () => {
  const pdf = await PDFDocument.create();
  pdf.addPage();
  const bytes = Buffer.from(await pdf.save());
  let language = 'fr';
  let searchCount = 0;
  let downloadCount = 0;
  const upstream = vi.fn(async (input: URL | string) => {
    const url = new URL(input);
    if (url.pathname === '/search') {
      searchCount++;
      return new Response(feed(language));
    }
    if (url.pathname === '/book.pdf') {
      downloadCount++;
      return new Response(new Uint8Array(bytes));
    }
    throw new Error('Unexpected upstream URL');
  });
  vi.stubGlobal('fetch', upstream);
  const abs = new AbsClient(config.absUrl, config.absLibraryId);
  vi.spyOn(abs, 'findItemByAsinOrTitle').mockResolvedValue(null);
  const app = await buildApp({
    config, abs, spokarr: new SpokarrClient('', '', ''),
    ebookCatalogs: [{ name: 'Mobilism', searchUrl: 'http://catalog.test/search?q={query}' }],
  });
  try {
    const payload = { book, asin: edition.primaryAsin };
    const url = '/api/ebooks';
    const start = await app.inject({ method: 'POST', url, headers: headers(), payload });
    expect(start.statusCode).toBe(202);
    expect(start.json().item.status).toBe('searching');
    const list = async () => (await app.inject({ url, headers: headers() })).json().items[0];
    await vi.waitFor(async () => expect((await list()).status).toBe('unavailable'));
    expect(downloadCount).toBe(0);

    language = 'en-US';
    const id = encodeURIComponent(book.id);
    const retry = `${url}/retry?id=${id}`;
    await Promise.all([1, 2].map(() => app.inject({ method: 'POST', url: retry, headers: headers() })));
    await vi.waitFor(async () => expect((await list()).asset).toMatchObject({ format: 'pdf', source: 'Mobilism' }));
    expect(searchCount).toBe(2);
    expect(downloadCount).toBe(1);

    const fileUrl = `${url}/file?id=${id}`;
    const revision = (await list()).asset.revision;
    expect((await app.inject({ url: fileUrl + '&revision=stale', headers: headers() })).statusCode).toBe(404);
    const file = await app.inject({ url: fileUrl + '&revision=' + encodeURIComponent(revision), headers: headers() });
    expect(file.headers['content-type']).toBe('application/pdf');
    expect(file.rawPayload).toEqual(bytes);
    expect((await app.inject({ url: fileUrl, headers: headers('other') })).statusCode).toBe(404);
  } finally {
    await app.close();
  }
});


it('resolves an Anna’s Archive catalog hash through its member endpoint and checks the returned file', async () => {
  const pdf = await PDFDocument.create();
  pdf.addPage();
  const bytes = await pdf.save();
  const md5 = createHash('md5').update(bytes).digest('hex');
  let corrupted = false;
  const mirror = 'https://archive.test';
  const delivery = 'https://delivery.test';
  const catalog = {
    name: 'Anna’s Archive',
    searchUrl: 'https://catalog.test/search?q={query}',
    downloadOrigins: [delivery],
    anna: { baseUrl: mirror, secretKey: 'test-member-key' },
  };
  vi.stubGlobal('fetch', vi.fn(async (url: URL, options: RequestInit) => {
    if (url.origin === 'https://catalog.test') {
      return new Response(feed('en').replace('/book.pdf', `${mirror}/md5/${md5}`));
    }
    if (url.origin === mirror) {
      expect(url.pathname).toBe('/dyn/api/fast_download.json');
      expect(url.searchParams.get('md5')).toBe(md5);
      expect(url.searchParams.get('key')).toBe(catalog.anna.secretKey);
      expect(options.redirect).toBe('error');
      return Response.json({ download_url: `${delivery}/book.pdf` });
    }
    expect(url.origin).toBe(delivery);
    expect(url.searchParams.has('key')).toBe(false);
    return new Response(corrupted ? 'wrong file' : new Uint8Array(bytes));
  }));
  expect((await searchEbookCatalog(catalog, book, edition)).file?.format).toBe('pdf');
  corrupted = true;
  await expect(searchEbookCatalog(catalog, book, edition)).rejects.toThrow('No download could be read');
});

it('searches Anna’s Archive directly and chooses one of several matching files', async () => {
  const pdf = await PDFDocument.create();
  pdf.addPage();
  const bytes = await pdf.save();
  const hash = createHash('md5').update(bytes).digest('hex');
  vi.stubEnv('EBOOK_CATALOGS', '[]');
  vi.stubEnv('EBOOK_ANNA_OPDS', '');
  vi.stubEnv('EBOOK_ANNA_URL', 'https://archive.test/');
  vi.stubEnv('EBOOK_ANNA_KEY', 'member-secret');
  vi.stubEnv('EBOOK_ANNA_DOWNLOAD_ORIGINS', 'https://files.test');
  const [catalog] = ebookCatalogsFromEnvironment();
  const row = (id: string, language: string) => `<div>
    <a class="js-vim-focus" href="/md5/${id}">A Test Book</a>
    <div><span class="icon-[mdi--user-edit]"></span>A. Writer</div>
    <div class="font-mono">English [${language}], pdf, 1MB</div></div>`;
  let html = row(hash, 'en') + row('b'.repeat(32), 'en');
  const upstream = vi.fn(async (url: URL) => {
    if (url.pathname === '/search') {
      expect(url.href).toBe('https://archive.test/search?q=A%20Test%20Book%20A.%20Writer');
      return new Response(html);
    }
    if (url.pathname === '/dyn/api/fast_download.json') {
      expect(url.searchParams.get('md5')).toBe(hash);
      return Response.json({ download_url: 'https://files.test/book.pdf' });
    }
    expect(url.href).toBe('https://files.test/book.pdf');
    return new Response(new Uint8Array(bytes));
  });
  vi.stubGlobal('fetch', upstream);
  expect((await searchEbookCatalog(catalog, book, edition)).file?.format).toBe('pdf');
  expect(upstream).toHaveBeenCalledTimes(3);
  html = row(hash, 'en') + row('b'.repeat(32), 'de');
  expect((await searchEbookCatalog(catalog, book, edition)).file?.format).toBe('pdf');
});

it('uses local metadata without a search request, validates the member download and breaks ties in source order', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'anna-'));
  const path = join(dir, 'index.db');
  const db = new DatabaseSync(path);
  try {
    const pdf = await PDFDocument.create();
    pdf.addPage();
    const bytes = await pdf.save();
    const hash = createHash('md5').update(bytes).digest('hex');
    db.exec('CREATE TABLE books(title_key, title, author, language, volume, edition, format, md5)');
    const insert = db.prepare("INSERT INTO books VALUES('atestbook','A Test Book',?,?,'','','pdf',?)");
    insert.run('Other Writer', 'english', 'a'.repeat(32));
    insert.run('A. Writer', 'german', 'b'.repeat(32));
    vi.stubEnv('EBOOK_CATALOGS', '[]');
    vi.stubEnv('EBOOK_ANNA_INDEX', path);
    vi.stubEnv('EBOOK_ANNA_URL', 'https://archive.test');
    vi.stubEnv('EBOOK_ANNA_OPDS', '');
    vi.stubEnv('EBOOK_ANNA_KEY', 'secret');
    vi.stubEnv('EBOOK_ANNA_DOWNLOAD_ORIGINS', 'https://cdn.test');
    const [catalog] = ebookCatalogsFromEnvironment();
    const upstream = vi.fn(async (url: URL) => {
      if (url.origin === 'https://archive.test') {
        expect(url.pathname).toBe('/dyn/api/fast_download.json');
        expect(url.searchParams.get('md5')).toBe(hash);
        expect(url.searchParams.get('key')).toBe('secret');
        return Response.json({ download_url: 'https://cdn.test/file' });
      }
      expect(url.href).toBe('https://cdn.test/file');
      return new Response(new Uint8Array(bytes));
    });
    vi.stubGlobal('fetch', upstream);
    expect(await searchEbookCatalog(catalog, book, edition)).toEqual({});
    expect(upstream).not.toHaveBeenCalled();
    insert.run('Writer, A.', 'english', hash);
    expect((await searchEbookCatalog(catalog, book, edition)).file?.format).toBe('pdf');
    insert.run('Writer, A.', 'english', 'c'.repeat(32));
    expect((await searchEbookCatalog(catalog, book, edition)).file?.format).toBe('pdf');
    expect(upstream).toHaveBeenCalledTimes(4);
  } finally {
    db.close();
    rmSync(dir, { recursive: true });
  }
});

it.each(['https://localhost/', 'https://127.0.0.1/', 'https://[::1]/', 'https://example.org:8443/', 'http://example.org/'])(
  'rejects unsafe member delivery at %s', async (url) => {
    await expect(memberDelivery(new URL(url), AbortSignal.timeout(1000))).rejects.toThrow(/delivery host/);
  },
);

it.each(['B09CFYHSBQ', 'abs-owned'])('searches for a companion to an owned audiobook identified by %s', async primaryAsin => {
  const abs = new AbsClient(config.absUrl, config.absLibraryId);
  const owned = { ...edition, primaryAsin, asins: primaryAsin === 'abs-owned' ? [] : [primaryAsin], libraryItemId: 'abs-owned' };
  const payload = { book: { ...book, inLibrary: true, libraryItemId: 'abs-owned', defaultEdition: owned, editions: [] }, asin: primaryAsin };
  const attachment = vi.spyOn(abs, 'fetchAttachedEbook').mockResolvedValue(null);
  const lookup = vi.spyOn(abs, 'findItemByAsinOrTitle').mockResolvedValue(null);
  const upstream = vi.fn(async () => new Response('<feed/>'));
  vi.stubGlobal('fetch', upstream);
  const app = await buildApp({ config, abs, spokarr: new SpokarrClient('', '', ''),
    ebookCatalogs: [{ name: 'Test', searchUrl: 'http://catalog.test/search?q={query}' }] });
  try {
    const result = await app.inject({ method: 'POST', url: '/api/ebooks', headers: headers(), payload });
    expect(result.statusCode).toBe(202);
    expect(result.json().item.book.libraryItemId).toBe('abs-owned');
    await vi.waitFor(() => expect(upstream).toHaveBeenCalledOnce());
    expect(attachment).toHaveBeenCalledWith('reader', 'abs-owned', book.title);
    expect(lookup).not.toHaveBeenCalled();
  } finally {
    await app.close();
  }
});

it('keeps exact reading progress during an ABS outage, maps chapters and respects newer rewinds', async () => {
  const db = openDatabase(':memory:');
  const abs = new AbsClient(config.absUrl, config.absLibraryId);
  const timeline = { duration: 1000, chapters: [{ id: 1, title: 'Chapter 2', start: 600, end: 800 }] };
  const lookup = vi.spyOn(abs, 'audioTimeline').mockResolvedValue(timeline);
  let audio = { currentTime: 10, duration: 1000, lastUpdate: 1, libraryItemId: 'audio', isFinished: false, progress: .01 };
  vi.spyOn(abs, 'getItemProgress').mockImplementation(async () => audio);
  const update = vi.spyOn(abs, 'updateProgress').mockImplementation(async (_, id, patch) => {
    expect(id).toBe('audio');
    audio = { ...audio, ...patch, lastUpdate: Date.now() };
  });
  vi.spyOn(abs, 'startPlayback').mockImplementation(async () => ({
    ...timeline, libraryItemId: 'audio', currentTime: audio.currentTime, tracks: [], sessionId: 's',
    title: '', authorName: '', narratorName: null, seriesName: null, coverUrl: '',
  }));
  const app = await buildApp({ config, db, abs });
  try {
    db.exec(`INSERT INTO ebook_assets VALUES ('r', 'epub', x'01', '[]');
      INSERT INTO ebook_imports (user_id,book_id,book_json,edition_json,status,revision,attached_item_id,updated_at)
      VALUES ('reader','b','{}','{}','ready','r','audio',1)`);
    const url = '/api/ebooks/progress?id=b&revision=r';
    const point = { offset: 15, total: 100, changedAt: 100, chapter: { title: 'CHAPTER 02', start: 10, end: 20 } };
    const post = (payload: object) => app.inject({ method: 'POST', url, headers: headers(), payload });
    const read = async () => (await app.inject({ url, headers: headers() })).json();
    const play = async () => (await app.inject({ method: 'POST', url: '/api/player/audio/play', headers: headers() })).json().session;
    expect((await app.inject({ url, headers: headers('other') })).statusCode).toBe(404);
    expect((await app.inject({ url: url + '2', headers: headers() })).statusCode).toBe(404);
    expect((await post({ ...point, offset: 100 })).statusCode).toBe(400);
    lookup.mockRejectedValueOnce(new Error('unavailable'));
    expect((await post(point)).statusCode).toBe(503);
    expect((await read()).reading).toEqual(point);
    expect((await play()).currentTime).toBe(700);
    expect((await post(point)).json().audio).toMatchObject({ offset: 700, changedAt: 100 });
    expect((await read()).audio.changedAt).toBe(100);
    expect((await post({ ...point, offset: 18, changedAt: 99 })).json().reading).toEqual(point);
    expect(update).toHaveBeenCalledTimes(1);
    audio = { ...audio, currentTime: 20, lastUpdate: 200 };
    expect((await post({ ...point, offset: 17, changedAt: 150 })).json().audio.offset).toBe(20);
    expect((await play()).currentTime).toBe(20);
    expect(update).toHaveBeenCalledTimes(1);
    expect((await post({ offset: 1, total: 100, changedAt: 201 })).json().audio.offset).toBe(10);
  } finally {
    await app.close();
  }
});

it('pairs only new audio additions and leaves existing single-format books and failed requests alone', async () => {
  const { EbookImports } = await import('../services/ebook-imports.js');
  const db = openDatabase(':memory:');
  const imports = new EbookImports(db, {} as AbsClient, []);
  try {
    const start = vi.spyOn(imports, 'start');
    imports.pairNewRecording('reader', 'token',
      { ...book, inLibrary: true, libraryItemId: 'audio' }, edition.primaryAsin);
    expect(start).not.toHaveBeenCalled();
    imports.pairNewRecording('reader', 'token', book, edition.primaryAsin);
    expect(start).toHaveBeenCalledTimes(1);
    await imports.close();
    for (const status of ['ready','unavailable','failed']) {
      db.prepare('UPDATE ebook_imports SET status=? WHERE user_id=?').run(status, 'reader');
      imports.pairNewRecording('reader', 'token', book, edition.primaryAsin);
      expect(start).toHaveBeenCalledTimes(1);
    }
  } finally { await imports.close(); db.close(); }
});
