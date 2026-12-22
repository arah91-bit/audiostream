import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { PDFDocument } from 'pdf-lib';
import { afterEach, expect, it, vi } from 'vitest';
import type { CatalogBook, Edition } from '@audiostream/shared';
import { buildApp } from '../app.js';
import { AbsClient } from '../clients/abs.js';
import { SpokarrClient } from '../clients/spokarr.js';
import type { AppConfig } from '../config.js';
import { SESSION_COOKIE_NAME, sealSession } from '../lib/cookie.js';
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

function useCatalogs(catalogs: { name: string; searchUrl: string }[]) {
  vi.stubEnv('EBOOK_CATALOGS', JSON.stringify(catalogs));
  for (const key of ['EBOOK_ANNA_KEY', 'EBOOK_ANNA_OPDS', 'EBOOK_MOBILISM_OPDS']) vi.stubEnv(key, '');
  vi.stubEnv('EBOOK_GUTENBERG', 'false');
}

async function setupRecovery() {
  const abs = new AbsClient(config.absUrl, config.absLibraryId);
  vi.spyOn(abs, 'findItemByAsinOrTitle').mockResolvedValue(null);
  vi.spyOn(abs, 'sessionIsAdmin').mockResolvedValue(true);
  resolveHost.mockReset().mockResolvedValue({ address: '8.8.8.8' });
  download.mockReset();
  useCatalogs([]);
  const app = await buildApp({ config, abs, spokarr: new SpokarrClient('', '', '') });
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
  useCatalogs([{ name: 'Test', searchUrl: 'https://catalog.test/search?secret=private' }]);
  const app = await buildApp({
    config: { ...config, pushbulletApiKey: 'test-key' }, abs, spokarr: new SpokarrClient('', '', ''),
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

it.each(['B09CFYHSBQ', 'abs-owned'])('searches for a companion to an owned audiobook identified by %s', async primaryAsin => {
  const abs = new AbsClient(config.absUrl, config.absLibraryId);
  const owned = { ...edition, primaryAsin, asins: primaryAsin === 'abs-owned' ? [] : [primaryAsin], libraryItemId: 'abs-owned' };
  const payload = { book: { ...book, inLibrary: true, libraryItemId: 'abs-owned', defaultEdition: owned, editions: [] }, asin: primaryAsin };
  const attachment = vi.spyOn(abs, 'fetchAttachedEbook').mockResolvedValue(null);
  const lookup = vi.spyOn(abs, 'findItemByAsinOrTitle').mockResolvedValue(null);
  const upstream = vi.fn(async () => new Response('<feed/>'));
  vi.stubGlobal('fetch', upstream);
  useCatalogs([{ name: 'Test', searchUrl: 'http://catalog.test/search?q={query}' }]);
  const app = await buildApp({ config, abs, spokarr: new SpokarrClient('', '', '') });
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
