import { afterEach, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../app.js';
import type { AbsClient } from '../clients/abs.js';
import type { AppConfig } from '../config.js';
import { SESSION_COOKIE_NAME, sealSession } from '../lib/cookie.js';

const config: AppConfig = {
  port: 0, nodeEnv: 'test', dbPath: ':memory:', absUrl: 'http://abs.test', absLibraryId: 'books',
  sessionSecret: 'fixture-secret', pushbulletApiKey: '', spokarrUrl: '', spokarrAdminUser: '', spokarrAdminPass: '',
};
const headers = { cookie: `${SESSION_COOKIE_NAME}=${sealSession({
  absToken: 'listener', user: { id: 'owner', username: 'owner', type: 'admin' },
}, config.sessionSecret)}` };
const personal = { personalProwlarrUrl: 'http://personal.test', personalProwlarrApiKey: 'fixture-secret-key' };

let server: FastifyInstance | undefined;
afterEach(async () => {
  await server?.close();
  server = undefined;
  vi.unstubAllGlobals();
});

it.each(['complete', 'lost response', 'redirect', 'failed job', 'outside mount'])('keeps a personal NZB on local SABnzbd (%s)', async (scenario) => {
  const { execFileSync } = await import('node:child_process');
  const { mkdtemp, mkdir, readFile, readdir, rm, writeFile } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const root = await mkdtemp(join(tmpdir(), 'personal-nzb-'));
  try {
    const [stagingDirectory, targetDirectory, completedDirectory] = ['staging', 'target', 'completed'].map((dir) => join(root, dir));
    await Promise.all([stagingDirectory, targetDirectory, join(completedDirectory, 'demo')].map((dir) =>
      mkdir(dir, { recursive: true })));
    const stageTrack = (name: string, seconds: number) => writeFile(join(completedDirectory, 'demo', name),
      execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=duration=' + seconds,
        '-f', 'mp3', 'pipe:1'], { maxBuffer: 1024 * 1024 }));
    await Promise.all([stageTrack('10.mp3', 40), stageTrack('2.mp3', 20)]);
    const competingTorrent = scenario === 'complete';
    const privateNzb = '<nzb><file subject="private-nzb-body"/></nzb>';
    const nzoId = 'SABnzbd_nzo_fixture';
    const sabApiKey = 'private-sab-credential';
    const release = {
      guid: 'private-release', indexerId: 12, protocol: 'usenet', categories: [{ id: 3030 }],
      title: 'Fixture Author - Fixture Cup (Fixture Narrator) [2024] [Unabridged] [MP3] [192 kbps]',
      downloadUrl: 'http://personal.test/12/download?apikey=private-release-secret',
    };
    let tag = '';
    let completed = false;
    let indexed = false;
    let listenerAccess = false;
    let incomplete = true;
    let searches = 0;
    let adds = 0;
    let scans = 0;
    const upstream = vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = new URL(input);
      if (url.origin === 'https://api.audiobookdb.org') {
        const work = { id: 'cup', title: 'Fixture Cup', releaseCount: 1,
          people: [{ role: { name: 'Author' }, person: { name: 'Fixture Author' } }] };
        return url.pathname === '/api/search' ? Response.json([work]) : Response.json({
          ...work, releases: [{ id: 'recording', title: 'Fixture Cup', duration: '00:01:00',
            language: { name: 'English' }, releaseDate: '2024-02-06', disambiguation: 'Unabridged',
            people: [{ role: { name: 'Narrator' }, person: { name: 'Fixture Narrator' } }] }],
        });
      }
      if (url.origin === 'http://personal.test') {
        expect(init?.redirect).toBe('manual');
        expect(new Headers(init?.headers).get('X-Api-Key')).toBe(personal.personalProwlarrApiKey);
        if (url.pathname.endsWith('/indexer')) return Response.json([
          { id: 12, protocol: 'usenet', enable: true },
          ...(competingTorrent ? [{ id: 13, protocol: 'torrent', enable: true }] : []),
        ]);
        if (url.pathname.endsWith('/search')) {
          searches++;
          if (competingTorrent && url.searchParams.get('indexerIds') === '13') {
            return Response.json([{ ...release, protocol: 'torrent', indexerId: 13,
              title: release.title.replace('[MP3] [192 kbps]', '[M4B] [64 kbps]'),
              magnetUrl: 'magnet:?xt=urn:btih:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' }]);
          }
          expect(url.searchParams.getAll('indexerIds')).toEqual(['12']);
          expect(url.searchParams.get('categories')).toBe('3030');
          expect(url.searchParams.get('query')).toBe('Fixture Cup Fixture Author');
          return Response.json([
            { ...release, guid: 'wrong', title: release.title.replace('Fixture Narrator)', 'Fixture Narrator Jr)'),
              downloadUrl: 'https://api.torbox.app/forbidden' },
            release,
          ]);
        }
        expect(url.pathname).toBe('/12/download');
        return new Response(privateNzb);
      }
      if (url.origin === 'http://local-sab.test') {
        expect(url.pathname).toBe('/api');
        expect(url.searchParams.get('apikey')).toBe(sabApiKey);
        expect(init?.redirect).toBe('error');
        const mode = url.searchParams.get('mode');
        if (mode === 'queue') {
          return Response.json({ queue: { slots: tag && !completed ? [{
            nzo_id: nzoId, filename: tag, status: 'Downloading', percentage: '50',
          }] : [] } });
        }
        if (mode === 'history') {
          expect(url.searchParams.get('nzo_ids') ?? url.searchParams.get('search')).toEqual(
            url.searchParams.has('nzo_ids') ? nzoId : expect.stringMatching(/^audiostream-/),
          );
          const storage = scenario === 'outside mount' ? '/another-book/demo' : '/downloads/demo';
          return Response.json({ history: { slots: tag && completed ? [{
            nzo_id: nzoId, name: tag, status: scenario === 'failed job' ? 'Failed' : 'Completed', storage,
          }] : [] } });
        }
        expect(init?.method).toBe('POST');
        const data = init?.body as FormData;
        expect(data.get('mode')).toBe('addfile');
        const file = data.get('nzbfile') as File;
        expect(await file.text()).toBe(privateNzb);
        expect([...data.values()].filter((value) => typeof value === 'string').join(' ')).not.toMatch(/private-release|https?:/);
        adds++;
        if (scenario === 'redirect') return Response.redirect('https://api.torbox.app/forbidden', 307);
        tag = String(data.get('nzbname'));
        expect(file.name).toBe(tag + '.nzb');
        if (scenario === 'lost response') throw new Error('Connection closed');
        return Response.json({ status: true, nzo_ids: [nzoId] });
      }
      if (url.origin === config.absUrl) {
        if (url.pathname === '/api/libraries') return Response.json({ libraries: [] });
        if (url.pathname === '/api/libraries/books') return Response.json({
          id: 'books', mediaType: 'book', folders: [{ path: '/books' }],
        });
        if (url.pathname === '/api/libraries/books/scan') {
          scans++;
          return new Response(null, { status: 204 });
        }
        const [directory] = await readdir(targetDirectory);
        const publishedPath = '/books/' + directory;
        if (url.pathname === '/api/libraries/books/items') return Response.json({
          results: indexed ? [{ id: 'complete', path: publishedPath }] : [],
        });
        if (url.pathname === '/api/items/complete') {
          if (!listenerAccess && new Headers(init?.headers).get('Authorization') === 'Bearer listener') {
            return new Response(null, { status: 403 });
          }
          const manifest = JSON.parse(await readFile(join(targetDirectory, directory, '.audiostream-publication.json'), 'utf8'));
          const tracks = manifest.tracks.map(({ file, duration }: { file: string; duration: number }, i: number) => ({
            index: i + 1, ino: String(i + 1), duration, startOffset: i ? manifest.tracks[0].duration : 0,
            metadata: { path: publishedPath + '/' + file },
          }));
          return Response.json({ id: 'complete', libraryId: 'books', path: publishedPath, media: {
            metadata: {}, duration: tracks[0].duration + (incomplete ? 0 : tracks[1].duration),
            tracks: incomplete ? tracks.slice(0, 1) : tracks, chapters: manifest.chapters,
          } });
        }
      }
      throw new Error('Unexpected upstream origin or endpoint');
    });
    vi.stubGlobal('fetch', upstream);
    const options = {
      config: { ...config, dbPath: join(root, 'db.sqlite'), torboxImport: {
        stagingDirectory, targetDirectory, absTargetDirectory: '/books',
      }, sabnzbdImport: {
        stagingDirectory, targetDirectory, absTargetDirectory: '/books',
        completedDirectory, remoteDirectory: '/downloads',
      }, ...(competingTorrent && { personalTorrentImport: {
        stagingDirectory, targetDirectory, absTargetDirectory: '/books',
        completedDirectory, remoteDirectory: '/downloads',
      } }) },
      initialInstallationSettings: {
        ...personal,
        ...(competingTorrent && { qBittorrentUrl: 'http://local-client.test',
          qBittorrentUsername: 'local-user', qBittorrentPassword: 'private-client-password' }),
        publicProwlarrUrl: 'http://public.test', publicProwlarrApiKey: 'fixture-public-key', publicProwlarrIndexerIds: '4',
        sabnzbdUrl: 'http://local-sab.test', sabnzbdApiKey: sabApiKey,
        absApiKey: 'import-key', torboxApiKey: 'fixture-cloud-key', audiobookDbApiKey: 'approved-fixture-key', audiobookDbContact: 'operator@example.com',
        audiobookDbAgreementConfirmed: 'true',
      },
      abs: { sessionIsAdmin: async () => true, searchLibrary: async () => [] } as unknown as AbsClient,
      grabPollIntervalMs: 20,
    };
    // Keep installation health probes out of the acquisition traffic assertion.
    // Acquisition polling continues to use real timeouts.
    const setRealInterval = globalThis.setInterval;
    vi.stubGlobal('setInterval', (callback: () => void) => setRealInterval(callback, 2 ** 31 - 1));
    server = await buildApp(options);
    const search = await server.inject({ url: '/api/search?q=Fixture%20Cup', headers });
    const [book] = search.json().items;
    expect(search.body).not.toContain('private-release');
    expect(searches).toBe(0);
    const play = await server.inject({ method: 'POST', url: '/api/jobs/grab', headers, payload: {
      title: book.title, book, source: book.defaultEdition.sources[0],
    } });
    expect(play.statusCode).toBe(200);
    const jobUrl = '/api/jobs/' + play.json().job.id;
    const get = async () => (await server!.inject({ url: jobUrl, headers })).json().job;
    if (scenario === 'redirect') {
      await vi.waitFor(async () => expect(await get()).toMatchObject({ status: 'failed' }));
    } else {
      await vi.waitFor(async () => expect(await get()).toMatchObject({ status: 'downloading', progress: 50 }));
      expect(await readdir(targetDirectory)).toEqual([]);
      await server.close();
      server = await buildApp(options);
      await vi.waitFor(async () => expect(await get()).toMatchObject({ status: 'downloading', progress: 50 }));
      completed = true;
    }
    if (scenario === 'complete' || scenario === 'lost response') {
      await vi.waitFor(() => expect(scans).toBeGreaterThan(0), { timeout: 7000 });
      expect(await get()).toMatchObject({ status: 'processing', libraryItemId: null });
      const [directory] = await readdir(targetDirectory);
      const manifest = JSON.parse(await readFile(join(targetDirectory, directory, '.audiostream-publication.json'), 'utf8'));
      expect(manifest.tracks).toHaveLength(2);
      expect(manifest.tracks[0].duration).toBeCloseTo(20, 0);
      expect(manifest.tracks[1].duration).toBeCloseTo(40, 0);
      indexed = true;
      expect(await get()).toMatchObject({ status: 'processing', libraryItemId: null });
      incomplete = false;
      await vi.waitFor(async () => expect(await get()).toMatchObject({
        status: 'processing', message: 'Waiting for a playable audiobook in your library…', libraryItemId: null,
      }));
      listenerAccess = true;
      await vi.waitFor(async () => expect(await get()).toMatchObject({ status: 'ready', libraryItemId: 'complete' }));
    } else {
      await vi.waitFor(async () => expect(await get()).toMatchObject({ status: 'failed', libraryItemId: null }));
      expect(scans).toBe(0);
      expect(await readdir(targetDirectory)).toEqual([]);
    }
    expect(adds).toBe(1);
    expect(searches).toBe(competingTorrent ? 2 : 1);
    const allTraffic = upstream.mock.calls.map(([input]) => new URL(input));
    expect(allTraffic.filter(({ origin }) =>
      ![config.absUrl, 'https://api.audiobookdb.org', 'http://personal.test', 'http://local-sab.test'].includes(origin),
    ).map(({ origin, pathname }) => origin + pathname)).toEqual([]);
    const otherTraffic = upstream.mock.calls.filter(([input]) => !['http://personal.test', 'http://local-sab.test']
      .includes(new URL(input).origin));
    expect(JSON.stringify(otherTraffic)).not.toMatch(/private-release|private-sab-credential|private-nzb-body|fixture-secret-key/);
    expect(JSON.stringify(await get())).not.toMatch(/private-release|private-sab-credential|private-nzb-body/);
  } finally {
    await server?.close();
    server = undefined;
    await rm(root, { recursive: true, force: true });
  }
}, 15_000);
