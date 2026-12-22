import { afterEach, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../app.js';
import type { AbsClient } from '../clients/abs.js';
import type { AppConfig } from '../config.js';
import { SESSION_COOKIE_NAME, sealSession } from '../lib/cookie.js';

const config: AppConfig = {
  port: 0,
  nodeEnv: 'test',
  absUrl: 'http://abs.test',
  absLibraryId: 'library',
  spokarrUrl: '',
  spokarrAdminUser: '',
  spokarrAdminPass: '',
  sessionSecret: 'test-secret-0123456789abcdef0123456789abcdef',
  pushbulletApiKey: '',
  dbPath: ':memory:',
};

const headers = { cookie: `${SESSION_COOKIE_NAME}=${sealSession({
  absToken: 'listener-token',
  user: { id: 'owner', username: 'alice', type: 'admin' },
}, config.sessionSecret)}` };

const query = '/api/search?q=Pride%20and%20Prejudice';

function project(id: string, title: string, readers: string[]) {
  return {
    id, title, language: 'English', num_sections: '1', totaltimesecs: 47204,
    url_librivox: `https://librivox.org/project-${id}/`,
    authors: [{ id: '155', first_name: 'Jane', last_name: 'Austen' }],
    sections: [{
      id: `1${id}`, section_number: '0',
      listen_url: `https://archive.org/download/project-${id}/chapter.mp3`,
      readers: readers.map((display_name) => ({ display_name })),
    }],
  };
}

let app: FastifyInstance | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
  vi.unstubAllGlobals();
});

it('finds separate performances by title alone and retains the selected project in Saved', async () => {
  const upstream = vi.fn(async (input: string | URL) => {
    const url = new URL(input);
    expect(url.origin + url.pathname).toBe('https://librivox.org/api/feed/audiobooks');
    expect(url.searchParams.get('title')).toBe('^Pride and Prejudice');
    expect(url.searchParams.get('extended')).toBe('1');
    expect(url.searchParams.get('format')).toBe('json');
    return Response.json({ books: [
      project('253', 'Pride and Prejudice', ['Chris Goringe', 'Another Reader']),
      project('254', 'Pride and Prejudice (version 2)', ['Annie Coleman Rothenberg']),
      { ...project('22765', 'Pride and Prejudice', []), url_librivox: '', sections: [] },
      { ...project('42', 'Pride and Prejudice (version 42)', ['Fixture Reader']), num_sections: '2' },
      project('6415', 'Pride and Prejudice: A Play', ['Elizabeth Klett']),
    ] });
  });
  vi.stubGlobal('fetch', upstream);
  app = await buildApp({
    config,
    abs: {
      sessionIsAdmin: async () => true,
      searchLibrary: async () => [],
    } as unknown as AbsClient,
  });

  expect((await app.inject({ url: query, headers })).json().items).toEqual([]);
  expect(upstream).not.toHaveBeenCalled();
  const enabled = await app.inject({
    method: 'PATCH', url: '/api/owner/configuration', headers, payload: { librivoxEnabled: 'true' },
  });
  expect(enabled.statusCode).toBe(200);
  expect((await app.inject({ url: `${query}&scope=library`, headers })).json().items).toEqual([]);
  expect(upstream).not.toHaveBeenCalled();

  const search = await app.inject({ url: query, headers });
  expect(search.statusCode).toBe(200);
  const { items } = search.json();
  expect(items).toHaveLength(2);
  const book = items.find((item: { title: string }) => item.title === 'Pride and Prejudice');
  expect(book.authors).toEqual(['Jane Austen']);
  expect(book.editions).toHaveLength(2);
  expect(book.editions).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: 'librivox::253', narrators: ['Chris Goringe', 'Another Reader'] }),
    expect.objectContaining({
      id: 'librivox::254', title: 'Pride and Prejudice (version 2)',
      narrators: ['Annie Coleman Rothenberg'], asins: [],
      sources: [expect.objectContaining({ provider: 'librivox', recordingId: '254' })],
    }),
  ]));
  expect(upstream).toHaveBeenCalledTimes(1);
  expect((await app.inject({ url: query, headers })).json()).toEqual(search.json());
  expect(upstream).toHaveBeenCalledTimes(1);

  const selected = book.editions.find((edition: { id: string }) => edition.id === 'librivox::254');
  const saved = await app.inject({
    method: 'POST', url: '/api/saved', headers, payload: { book: { ...book, defaultEdition: selected } },
  });
  expect(saved.statusCode).toBe(200);
  expect((await app.inject({ url: '/api/saved', headers })).json().items[0].book.defaultEdition).toEqual(selected);
});

it('resumes the exact staged recording across listeners and restart, then verifies the ordered ABS item', async () => {
  const { execFileSync } = await import('node:child_process');
  const { mkdtemp, mkdir, readdir, readFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const root = await mkdtemp(join(tmpdir(), 'audiostream-librivox-'));
  try {
    const stagingDirectory = join(root, 'stage');
    const targetDirectory = join(root, 'library');
    await Promise.all([mkdir(stagingDirectory), mkdir(targetDirectory)]);
    const audio = execFileSync('ffmpeg', [
      '-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1',
      '-f', 'mp3', 'pipe:1',
    ]);
    const raw = project('254', 'Pride and Prejudice (version 2)', ['Annie Coleman Rothenberg']);
    const second = { ...raw.sections[0], id: '2254', section_number: '1',
      listen_url: 'https://archive.org/download/project-254/chapter-2.mp3' };
    const exact = { ...raw, num_sections: '2', totaltimesecs: 2, sections: [second, raw.sections[0]] };
    const downloads: string[] = [];
    let indexed = false;
    let interruptSecondSection = true;
    let incompleteManifest = false;
    let scans = 0;
    let listenersCanPlay = false;
    let publicationName = '';
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = new URL(input);
      if (url.hostname === 'librivox.org') {
        expect(url.searchParams.get('id')).toBe('254');
        expect(url.searchParams.get('extended')).toBe('1');
        return Response.json({ books: [project('253', 'Wrong recording', []), exact] });
      }
      if (url.hostname === 'archive.org') {
        const section = url.pathname.split('/').at(-1)!;
        downloads.push(section);
        if (section === 'chapter-2.mp3' && interruptSecondSection) {
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
          });
        }
        return new Response(Uint8Array.from(audio), { headers: { 'Content-Length': String(audio.length) } });
      }
      if (url.pathname === '/api/libraries/library') return Response.json({
        id: 'library', mediaType: 'book', folders: [{ path: '/books' }],
      });
      if (url.pathname === '/api/libraries/library/scan') {
        scans++;
        return new Response(null, { status: 204 });
      }
      if (url.pathname === '/api/libraries/library/items') return Response.json({
        results: indexed ? [{ id: 'complete-edition', path: '/books/' + publicationName }] : [],
      });
      if (url.pathname === '/api/items/complete-edition') {
        if (!listenersCanPlay && new Headers(init?.headers).get('Authorization') !== 'Bearer import-key') {
          return new Response(null, { status: 403 });
        }
        const published = JSON.parse(await readFile(join(targetDirectory, publicationName, '.audiostream-publication.json'), 'utf8'));
        const tracks = published.tracks.map(({ file, duration }: {file: string; duration: number}, i: number) => ({
          index: i + 1, ino: String(i + 1), duration,
          startOffset: i ? published.tracks[0].duration : 0,
          metadata: { path: '/books/' + publicationName + '/' + file },
        }));
        return Response.json({
          id: 'complete-edition', libraryId: 'library', path: '/books/' + publicationName,
          media: { metadata: {}, duration: tracks[0].duration + (incompleteManifest ? 0 : tracks[1].duration),
            tracks: incompleteManifest ? tracks.slice(0, 1) : tracks, chapters: [] },
        });
      }
      throw new Error('Unexpected upstream request ' + url);
    }));
    const options = {
      config: { ...config, dbPath: join(root, 'db.sqlite'), librivoxImport: {
        stagingDirectory, targetDirectory, absTargetDirectory: '/books',
      } },
      initialInstallationSettings: { librivoxEnabled: 'true', absApiKey: 'import-key' },
      grabPollIntervalMs: 20,
    };
    const ownerHeaders = { cookie: `${SESSION_COOKIE_NAME}=${sealSession({
      absToken: 'listener-token', absServer: config.absUrl, user: { id: 'owner', username: 'alice', type: 'admin' },
    }, config.sessionSecret)}` };
    const secondHeaders = { cookie: `${SESSION_COOKIE_NAME}=${sealSession({
      absToken: 'second-token', absServer: config.absUrl, user: { id: 'second', username: 'bob', type: 'user' },
    }, config.sessionSecret)}` };
    const payload = { source: { provider: 'librivox', recordingId: '254' }, asins: [], title: raw.title };
    const start = async (cookie: typeof headers) => {
      const response = await app!.inject({ method: 'POST', url: '/api/jobs/grab', headers: cookie, payload });
      expect(response.statusCode).toBe(200);
      return response.json().job;
    };

    app = await buildApp(options);
    const job = await start(ownerHeaders);
    expect((await start(secondHeaders)).id).toBe(job.id);
    await vi.waitFor(() => expect(downloads).toEqual(['chapter.mp3', 'chapter-2.mp3']));
    await vi.waitFor(async () => expect((await app!.inject({ url: '/api/jobs/' + job.id, headers: ownerHeaders })).json().job)
      .toMatchObject({ status: 'downloading', progress: 50 }));
    expect(await readdir(targetDirectory)).toEqual([]);
    await app.close();

    interruptSecondSection = false;
    app = await buildApp(options);
    await app.ready();
    await vi.waitFor(() => expect(scans).toBeGreaterThan(0), { timeout: 5000 });
    expect((await app.inject({ url: '/api/jobs/' + job.id, headers: ownerHeaders })).json().job.status).toBe('processing');
    expect((await start(secondHeaders)).id).toBe(job.id);
    const dirs = await readdir(targetDirectory);
    expect(dirs).toHaveLength(1);
    [publicationName] = dirs;
    expect((await readdir(join(targetDirectory, publicationName))).filter((file) => file.endsWith('.mp3'))).toEqual([
      '000001.mp3', '000002.mp3',
    ]);
    expect(downloads).toEqual(['chapter.mp3', 'chapter-2.mp3', 'chapter-2.mp3']);
    await app.close();

    app = await buildApp(options);
    indexed = true;
    incompleteManifest = true;
    const jobUrl = '/api/jobs/' + job.id;
    await vi.waitFor(async () => expect((await app!.inject({ url: jobUrl, headers: ownerHeaders })).json().job)
      .toMatchObject({ status: 'processing', message: 'Waiting for Audiobookshelf to import the complete recording…' }));
    incompleteManifest = false;
    await vi.waitFor(async () => expect((await app!.inject({ url: jobUrl, headers: ownerHeaders })).json().job)
      .toMatchObject({ status: 'processing', message: 'Waiting for a playable audiobook in your library…' }));
    listenersCanPlay = true;
    await vi.waitFor(async () => expect((await app!.inject({ url: jobUrl, headers: secondHeaders })).json().job)
      .toMatchObject({ status: 'ready', libraryItemId: 'complete-edition' }));
    expect((await app.inject({ url: '/api/saved', headers: secondHeaders })).json().items[0])
      .toMatchObject({ book: { defaultEdition: { id: 'librivox::254', libraryItemId: 'complete-edition' } } });
    expect(await readdir(targetDirectory)).toEqual(dirs);
    expect(downloads).toEqual(['chapter.mp3', 'chapter-2.mp3', 'chapter-2.mp3']);
  } finally {
    await app?.close();
    app = undefined;
    await rm(root, { recursive: true, force: true });
  }
});


it('queues a failed LibriVox Play and retries the exact verified recording with Spokarr disabled', async () => {
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const root = await mkdtemp(join(tmpdir(), 'audiostream-librivox-retry-'));
  let now = Date.now();
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
  const exact = project('254', 'Pride and Prejudice', ['Annie Coleman Rothenberg']);
  const upstream = vi.fn(async (input: string | URL) => {
    const url = new URL(input);
    if (url.origin === 'https://librivox.org') {
      if (url.searchParams.has('id')) {
        expect(url.searchParams.get('id')).toBe(exact.id);
        return Response.json({ books: [] });
      }
      return Response.json({ books: [project('253', exact.title, ['Different Reader']), exact] });
    }
    if (url.origin === 'http://abs.test' && url.pathname === '/api/libraries/library') {
      return Response.json({ id: 'library', mediaType: 'book', folders: [{ path: '/books' }] });
    }
    throw new Error('Unexpected provider call');
  });
  vi.stubGlobal('fetch', upstream);
  try {
    app = await buildApp({
      config: { ...config, dbPath: join(root, 'app.sqlite'),
        librivoxImport: { stagingDirectory: root, targetDirectory: root, absTargetDirectory: '/books' } },
      initialInstallationSettings: { librivoxEnabled: 'true', absApiKey: 'import-key' },
      abs: { sessionIsAdmin: async () => true, getLibraryItems: async () => [] } as unknown as AbsClient,
    });
    const play = await app.inject({
      method: 'POST', url: '/api/jobs/grab', headers,
      payload: { title: exact.title, source: { provider: 'librivox', recordingId: exact.id } },
    });
    const id = play.json().job.id;
    const read = () => app!.inject({ url: '/api/jobs/' + id, headers });
    await vi.waitFor(async () => expect((await read()).json().job).toMatchObject({
      status: 'failed', message: expect.stringContaining('Added to the automatic download queue.'),
    }));
    const queue = () => app!.inject({ url: '/api/owner/recording-requests', headers });
    const { requests } = (await queue()).json();
    expect(requests).toMatchObject([{ title: exact.title, deliveryStatus: 'unavailable' }]);
    now += 3100;
    const retry = await app.inject({
      method: 'POST', url: `/api/owner/recording-requests/${requests[0].id}/retry`, headers,
    });
    expect(retry.json()).toEqual({ outcome: 'acquiring' });
    now += 3100;
    await vi.waitFor(() => {
      const requests = upstream.mock.calls.map(([url]) => new URL(url));
      expect(requests.filter((url) => url.hostname === 'librivox.org' && url.searchParams.get('id') === exact.id)).toHaveLength(2);
    });
    expect((await queue()).json().requests).toHaveLength(1);
  } finally {
    await app?.close();
    app = undefined;
    clock.mockRestore();
    await rm(root, { recursive: true, force: true });
  }
});

it('recognizes a reconciled zero-based count and requires every story in catalog order', async () => {
  const { LibrivoxClient, matchLibrivoxWork } = await import('../clients/librivox.js');
  const raw = project('12', 'Collected stories', ['Reader']);
  const sections = ['Second story', 'First story'].map((title, i) => ({
    ...raw.sections[0], title, id: String(20 + i), section_number: String(i), playtime: '60',
  }));
  const full = { ...raw, sections, totaltimesecs: 120, num_sections: '1' };
  vi.stubGlobal('fetch', async () => Response.json({ books: [full] }));
  const client = new LibrivoxClient(() => true);
  const { candidate } = await client.getProject('12', new AbortController().signal);
  const requested = { ...candidate, book: { ...candidate.book, title: 'Stories', subtitle: 'First story; and Second story' } };
  const chapters = ['First story', 'Second story'];
  expect(matchLibrivoxWork([full], requested, chapters)?.sections.map(s => s.id)).toEqual([21, 20]);
  expect(matchLibrivoxWork([{ ...full, totaltimesecs: 130 }], requested, chapters)).toBeNull();
  expect(matchLibrivoxWork([{ ...full, sections: sections.slice(0, 1) }], requested, chapters)).toBeNull();
  expect(matchLibrivoxWork([full], { ...requested, book: { ...requested.book, authors: ['Other author'] } }, chapters)).toBeNull();
});
