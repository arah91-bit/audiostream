import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CatalogBook, Edition } from '@audiostream/shared';
import { expect, it, vi } from 'vitest';
import { buildApp } from '../app.js';
import type { AppConfig } from '../config.js';
import { SESSION_COOKIE_NAME, sealSession } from '../lib/cookie.js';

it('uses a complete account recording only on Play and only exposes the verified item to authorized listeners', async () => {
  const root = await mkdtemp(join(tmpdir(), 'audiostream-torbox-'));
  const stagingDirectory = join(root, 'stage');
  const targetDirectory = join(root, 'library');
  await Promise.all([mkdir(stagingDirectory), mkdir(targetDirectory)]);
  const config: AppConfig = {
    port: 0, nodeEnv: 'test', absUrl: 'http://abs.test', absLibraryId: 'library',
    spokarrUrl: '', spokarrAdminUser: '', spokarrAdminPass: '', pushbulletApiKey: '',
    sessionSecret: 'test-secret-0123456789abcdef0123456789abcdef', dbPath: join(root, 'db.sqlite'),
    torboxImport: { stagingDirectory, targetDirectory, absTargetDirectory: '/books' },
  };
  const options = {
    config, initialInstallationSettings: {
      absApiKey: 'import-key', torboxApiKey: 'account-key',
      spokarrUrl: 'http://metadata.test', spokarrAdminUser: 'admin', spokarrAdminPass: 'pass',
    },
    grabPollIntervalMs: 20,
  };
  const session = (id: string) => ({ cookie: `${SESSION_COOKIE_NAME}=${sealSession({
    absToken: id, absServer: config.absUrl, user: { id, username: id, type: 'user' },
  }, config.sessionSecret)}` });
  const edition: Edition = {
    title: 'The Golden Island', asins: ['B000000001', 'B000000002'],
    primaryAsin: 'B000000001', narrators: ['Alex Reader'], publisher: 'GraphicAudio',
    isGraphicAudio: true, isUnabridged: true, isUsaRegion: false, releaseDate: null,
    minutes: null, partCount: 2, coverUrl: null, libraryItemId: null,
  };
  const book: CatalogBook = {
    id: 'janewriter::thegoldenisland', title: edition.title, authors: ['Jane Writer'], series: [],
    subtitle: null, summary: null, coverUrl: null, inLibrary: false, libraryItemId: null,
    editions: [edition], defaultEdition: edition,
  };
  const audio = execFileSync('ffmpeg', [
    '-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1',
    '-f', 'mp3', 'pipe:1',
  ]);
  const downloads: number[] = [];
  let verified = false;
  let accountLookups = 0;
  let scans = 0;
  let complete = false;
  let completeAccountCopy = false;
  let truncate = true;
  let permitted = false;
  const torrentName = 'Jane Writer - The Golden Island - Alex Reader - GraphicAudio';
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
    const url = new URL(input);
    const auth = new Headers(init?.headers).get('Authorization');
    if (url.hostname === 'metadata.test') {
      if (url.pathname === '/api/auth/login') {
        return new Response('{}', { headers: { 'set-cookie': 'spokarr_session=fixture' } });
      }
      const asin = url.pathname.split('/').at(-1)!;
      const index = edition.asins.indexOf(asin);
      if (verified && index >= 0) {
        return Response.json({
          asin, title: `${edition.title} (Part ${index + 1} of 2)`,
          authors: book.authors, narrators: edition.narrators, publisher: 'GraphicAudio',
          abridged: false, language: 'english',
        });
      }
      return new Response('[]', { status: 404 });
    }
    if (url.hostname === 'api.torbox.app') {
      expect(init?.method ?? 'GET').toBe('GET');
      if (url.pathname.endsWith('/mylist')) {
        accountLookups++;
        expect(auth).toBe('Bearer account-key');
        const part = (id: number) => ({ id, size: audio.length, name: `Part ${id} of 2.mp3` });
        expect([...url.searchParams.keys()].every((key) => ['offset', 'limit', 'id', 'files'].includes(key))).toBe(true);
        const exact = { id: 32, name: torrentName, download_finished: true, files: [part(2), part(1)] };
        const entries = [
          { ...exact, id: 31, files: [part(1)] },
          { ...exact, id: 30, name: torrentName.replace('Alex Reader', 'Another Reader') },
          { ...exact, id: 29, name: torrentName.replace('Alex Reader', 'Alex Reader Jr') },
          ...(completeAccountCopy ? [exact] : []),
        ];
        if (url.searchParams.has('id')) {
          const id = Number(url.searchParams.get('id'));
          expect([31, 32]).toContain(id);
          return Response.json({ success: true, data: entries.find(entry => entry.id === id) });
        }
        expect(url.searchParams.get('files')).toBe('false');
        if (url.searchParams.get('offset') === '0') {
          const data = Array.from({ length: Number(url.searchParams.get('limit')) }, (_, i) =>
            ({ id: 100 + i, name: 'Other book', download_finished: true }));
          return Response.json({ success: true, data });
        }
        expect(url.searchParams.get('offset')).toBe('1000');
        return Response.json({ success: true, data: entries.map(({ id, name, download_finished }) =>
          ({ id, name, download_finished })) });
      }
      expect(url.pathname).toBe('/v1/api/torrents/requestdl');
      expect(url.searchParams.get('token')).toBe('account-key');
      expect(url.searchParams.get('torrent_id')).toBe('32');
      const part = Number(url.searchParams.get('file_id'));
      downloads.push(part);
      return Response.json({ success: true, data: `https://cdn.torbox.app/${part}` });
    }
    if (url.hostname === 'cdn.torbox.app') {
      expect(auth).toBeNull();
      return new Response(Uint8Array.from(truncate && url.pathname === '/2' ? audio.subarray(0, 10) : audio),
        { headers: { 'Content-Length': String(audio.length) } });
    }
    expect(url.hostname).toBe('abs.test');
    if (url.pathname === '/api/libraries/library') return Response.json({
      id: 'library', mediaType: 'book', folders: [{ path: '/books' }],
    });
    if (url.pathname === '/api/libraries/library/scan') {
      scans++;
      return new Response(null, { status: 204 });
    }
    if (url.pathname === '/api/libraries/library/items') {
      const [dirname] = await readdir(targetDirectory);
      return Response.json({ results: dirname ? [{ id: 'whole', path: '/books/' + dirname }] : [] });
    }
    if (url.pathname === '/api/items/whole') {
      if (auth !== 'Bearer import-key' && !permitted) return new Response(null, { status: 403 });
      const [dirname] = await readdir(targetDirectory);
      const duration = 1.045;
      const tracks = Array.from({ length: complete ? 2 : 1 }, (_, i) => ({
        index: i + 1, ino: String(i + 1), duration, startOffset: i * duration,
        metadata: { path: `/books/${dirname}/00000${i + 1}.mp3` },
      }));
      return Response.json({
        id: 'whole', libraryId: 'library', path: '/books/' + dirname,
        media: { metadata: {}, duration: tracks.length * duration, tracks, chapters: tracks.map((_, i) => ({
          id: i, title: `Part ${i + 1}`, start: i * duration, end: (i + 1) * duration,
        })) },
      });
    }
    throw new Error('Unexpected Audiobookshelf endpoint ' + url.pathname);
  }));
  let app;
  try {
    app = await buildApp(options);
    const listener = session('listener');
    expect((await app.inject({ url: '/api/search?q=The%20Golden%20Island', headers: listener })).statusCode).toBe(200);
    expect(accountLookups).toBe(0);
    const play = (headers: typeof listener, play = true) => app!.inject({ method: 'POST', url: '/api/jobs/grab', headers,
      payload: { title: edition.title, asins: edition.asins, book, play } });
    const readJob = (id: string, headers = listener) => app!.inject({ url: '/api/jobs/' + id, headers });
    await play(session('queue'), false);
    expect(accountLookups).toBe(0);
    const missing = (await play(session('missing'))).json().job;
    await vi.waitFor(async () => expect((await readJob(missing.id, session('missing'))).json().job.status).toBe('failed'));
    expect(downloads).toEqual([]);
    expect(accountLookups).toBe(0);
    expect(await readdir(targetDirectory)).toEqual([]);

    verified = true;
    completeAccountCopy = true;
    const truncated = (await play(listener)).json().job;
    await vi.waitFor(async () => expect((await readJob(truncated.id)).json().job.status).toBe('failed'));
    expect(downloads).toEqual([1, 2]);
    expect(await readdir(targetDirectory)).toEqual([]);
    expect(scans).toBe(0);

    truncate = false;
    const [first, second] = await Promise.all([play(listener), play(session('second'))]);
    expect(first.statusCode).toBe(200);
    const job = first.json().job;
    expect(second.json().job.id).toBe(job.id);
    await vi.waitFor(() => expect(scans).toBeGreaterThan(0), { timeout: 5000 });
    expect(downloads).toEqual([1, 2, 1, 2]);
    expect((await readJob(job.id)).json().job.status).toBe('processing');
    expect((await readJob(job.id, session('uninvolved'))).statusCode).toBe(404);
    const [dirname] = await readdir(targetDirectory);
    expect((await readdir(join(targetDirectory, dirname))).filter((filename) => filename.endsWith('.mp3')))
      .toEqual(['000001.mp3', '000002.mp3']);
    await app.close();
    app = await buildApp(options);
    complete = true;
    await vi.waitFor(async () => expect((await readJob(job.id)).json().job).toMatchObject({
      status: 'processing', message: 'Waiting for a playable audiobook in your library…', libraryItemId: null,
    }));
    permitted = true;
    await vi.waitFor(async () => expect((await readJob(job.id, session('second'))).json().job)
      .toMatchObject({ status: 'ready', libraryItemId: 'whole' }));
    expect(downloads).toEqual([1, 2, 1, 2]);
    expect((await app.inject({ url: '/api/saved', headers: session('second') })).json().items[0])
      .toMatchObject({ book: { defaultEdition: { libraryItemId: 'whole' } } });
  } finally {
    await app?.close();
    vi.unstubAllGlobals();
    await rm(root, { recursive: true, force: true });
  }
});
