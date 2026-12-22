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

async function start() {
  return server = await buildApp({ config, abs: {
    sessionIsAdmin: async () => true, searchLibrary: async () => [],
  } as unknown as AbsClient });
}

it('reports personal Prowlarr search readiness independently from local downloading', async () => {
  const upstream = vi.fn(async (input: string | URL, options?: RequestInit) => {
    expect(String(input)).toBe('http://personal.test/api/v1/indexer');
    expect(new Headers(options?.headers).get('X-Api-Key')).toBe('fixture-secret-key');
    return Response.json([{ id: 12, enable: true, protocol: 'torrent' }]);
  });
  vi.stubGlobal('fetch', upstream);
  const app = await start();
  const response = await app.inject({ method: 'PATCH', url: '/api/owner/configuration', headers, payload: personal });
  expect(response.statusCode).toBe(200);
  expect(response.json().connections).toMatchObject({
    personalProwlarr: { status: 'connected' }, qBittorrent: { status: 'unconfigured' },
    personalTorrentImport: { status: 'unconfigured' },
  });
  expect(response.body).not.toContain(personal.personalProwlarrApiKey);
  expect(upstream).toHaveBeenCalledTimes(1);
});

it('checks local downloader credentials independent of search and redacts them from the configuration view', async () => {
  const upstream = vi.fn(async (input: string | URL, options?: RequestInit) => {
    const url = new URL(input);
    expect(url.origin).toBe('http://local-client.test');
    expect(options?.redirect).toBe('error');
    if (url.pathname.endsWith('/auth/login')) {
      expect(options?.body).toEqual(new URLSearchParams({ username: 'fixture-user', password: 'fixture-password' }));
      return new Response('Ok.', { headers: { 'Set-Cookie': 'QBT_SID_8080=fixture-session; HttpOnly' } });
    }
    expect(url.pathname).toBe('/api/v2/app/webapiVersion');
    expect(new Headers(options?.headers).get('Cookie')).toBe('QBT_SID_8080=fixture-session');
    return new Response('2.11.4');
  });
  vi.stubGlobal('fetch', upstream);
  const app = await start();
  const response = await app.inject({ method: 'PATCH', url: '/api/owner/configuration', headers, payload: {
    qBittorrentUrl: 'http://local-client.test', qBittorrentUsername: 'fixture-user', qBittorrentPassword: 'fixture-password',
  } });
  expect(response.statusCode).toBe(200);
  expect(response.json().connections).toMatchObject({
    personalProwlarr: { status: 'unconfigured' }, qBittorrent: { status: 'connected' },
  });
  expect(response.body).not.toContain('fixture-password');
  expect(upstream).toHaveBeenCalledTimes(2);
});

it.each(['local', 'local-with-public', 'public-fallback'])('recovers the selected route across restart: %s', async (scenario) => {
  const publicFallback = scenario === 'public-fallback';
  const usePublic = scenario !== 'local';
  const { execFileSync } = await import('node:child_process');
  const { mkdtemp, mkdir, readFile, readdir, rm, writeFile } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const root = await mkdtemp(join(tmpdir(), 'personal-torrent-'));
  try {
    const [stagingDirectory, targetDirectory, completedDirectory] = ['staging', 'target', 'completed'].map((dir) => join(root, dir));
    await Promise.all([stagingDirectory, targetDirectory, join(completedDirectory, 'demo')].map((dir) =>
      mkdir(dir, { recursive: true })));
    const audio = execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=duration=30',
      '-f', 'mp3', 'pipe:1'], { maxBuffer: 1024 * 1024 });
    const completePublicAudio = execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=duration=60',
      '-f', 'mp3', 'pipe:1'], { maxBuffer: 1024 * 1024 });
    await Promise.all(['2.mp3', '10.mp3'].map((name) => writeFile(join(completedDirectory, 'demo', name), audio)));
    const torrentHash = 'abcdef0123456789abcdef0123456789abcdef01';
    const magnet = `magnet:?xt=urn:btih:${torrentHash}&tr=https%3A%2F%2Fprivate-tracker.test%2Fpasskey`;
    const release = {
      guid: 'private-release', indexerId: 12, protocol: 'torrent', categories: [{ id: 3030 }],
      title: 'Fixture Author - Fixture Cup (Fixture Narrator) [2024] [Unabridged] [MP3]',
      downloadUrl: 'http://personal.test/12/download?apikey=private-release-secret',
    };
    let tag = '';
    let fileProgress = 0.5;
    let indexed = false;
    let listenerAccess = false;
    let incomplete = true;
    let searches = 0;
    let adds = 0;
    let scans = 0;
    let rejectPrivateRedirect = true;
    let publicAdded = false;
    const publicHash = '1234567890abcdef1234567890abcdef12345678';
    const deniedHeaders = { cookie: `${SESSION_COOKIE_NAME}=${sealSession({
      absToken: 'denied', user: { id: 'denied', username: 'denied', type: 'user' },
    }, config.sessionSecret)}` };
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
      if (url.origin === 'http://public.test') {
        expect(new Headers(init?.headers).get('x-api-key')).toBe('public-key');
        if (url.pathname.endsWith('/indexer')) {
          return Response.json([{ id: 4, protocol: 'torrent', privacy: 'public', enable: true }]);
        }
        expect(url.searchParams.get('query')).toBe('Fixture Cup Fixture Author');
        return Response.json([{
          title: 'Fixture Cup - Fixture Author - Fixture Narrator - Unabridged',
          protocol: 'torrent', indexerId: 4, categories: [{ id: 3030 }],
          infoHash: publicHash,
        }]);
      }
      if (url.origin === 'https://api.torbox.app') {
        const serialized = JSON.stringify([url.href, [...new Headers(init?.headers)],
          init?.body instanceof FormData ? [...init.body] : init?.body]);
        expect(serialized).not.toMatch(/private-release|private-tracker|passkey|fixture-secret-key|abcdef012345|personal.test|local-client.test/);
        if (url.pathname.endsWith('/createtorrent')) {
          expect([...init!.body as FormData]).toEqual([
            ['magnet', 'magnet:?xt=urn:btih:1234567890abcdef1234567890abcdef12345678'],
          ]);
          publicAdded = true;
          return Response.json({ success: true, data: { torrent_id: 42, hash: publicHash } });
        }
        if (url.pathname.endsWith('/requestdl')) {
          expect(url.searchParams.get('torrent_id')).toBe('42');
          return Response.json({ success: true, data: 'https://cdn.torbox.app/fixture' });
        }
        expect(url.pathname).toBe('/v1/api/torrents/mylist');
        const entry = { id: 42, hash: publicHash, name: 'Fixture Cup', progress: fileProgress,
          download_finished: fileProgress === 1, files: [{ id: 1, size: completePublicAudio.length, name: 'Fixture.mp3' }] };
        return Response.json({ success: true, data: url.searchParams.has('id') ? entry : publicAdded ? [entry] : [] });
      }
      if (url.origin === 'https://cdn.torbox.app') {
        expect([...new Headers(init?.headers)]).not.toContainEqual(['authorization', 'Bearer fixture-torbox-key']);
        return new Response(Uint8Array.from(completePublicAudio), { headers: { 'Content-Length': String(completePublicAudio.length) } });
      }
      if (url.origin === 'http://personal.test') {
        expect(init?.redirect).toBe('manual');
        if (url.pathname.endsWith('/indexer')) return Response.json([{ id: 12, protocol: 'torrent', enable: true }]);
        if (url.pathname.endsWith('/search')) {
          searches++;
          expect(url.searchParams.getAll('indexerIds')).toEqual(['12']);
          expect(url.searchParams.get('categories')).toBe('3030');
          expect(url.searchParams.get('query')).toBe('Fixture Cup Fixture Author');
          return Response.json([
            { ...release, guid: 'wrong', title: release.title.replace('Fixture Narrator)', 'Fixture Narrator Jr)'),
              downloadUrl: 'https://api.torbox.app/forbidden' },
            ...(publicFallback ? [] : [release]),
          ]);
        }
        expect(url.pathname).toBe('/12/download');
        return new Response(null, { status: 302, headers: { Location: rejectPrivateRedirect && scenario === 'local' ? 'https://api.torbox.app/forbidden' : magnet } });
      }
      if (url.origin === 'http://local-client.test') {
        const endpoint = url.pathname.replace('/api/v2/', '');
        if (endpoint === 'auth/login') return new Response('Ok.', { headers: { 'Set-Cookie': 'SID=fixture-session' } });
        if (endpoint === 'app/webapiVersion') return new Response('2.11.4');
        if (endpoint === 'torrents/info') {
          if (rejectPrivateRedirect) return new Response(null, { status: 503 });
          return Response.json(tag && (url.searchParams.get('tag') === tag || url.searchParams.get('hashes') === torrentHash) ? [{
            hash: torrentHash, tags: tag, state: fileProgress === 1 ? 'uploading' : 'downloading',
            progress: 1, save_path: '/downloads', content_path: '/downloads/demo',
          }] : []);
        }
        if (endpoint === 'torrents/add') {
          const data = init?.body as FormData;
          expect(data.get('urls')).toBe(magnet);
          expect(data.get('savepath')).toBe('/downloads');
          tag = String(data.get('tags'));
          adds++;
          // The client accepted the add despite a lost response.
          throw new Error('Connection closed');
        }
        if (endpoint === 'torrents/files') {
          expect(url.searchParams.get('hash')).toBe(torrentHash);
          return Response.json(['10.mp3', '2.mp3'].map((name, index) =>
            ({ name: 'demo/' + name, index, progress: fileProgress, size: audio.length, priority: 1 })));
        }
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
          const token = new Headers(init?.headers).get('Authorization');
          if (token === 'Bearer denied' || (!listenerAccess && token === 'Bearer listener')) {
            return new Response(null, { status: 403 });
          }
          const manifest = JSON.parse(await readFile(join(targetDirectory, directory, '.audiostream-publication.json'), 'utf8'));
          const tracks = manifest.tracks.map(({ file, duration }: { file: string; duration: number }, i: number) => ({
            index: i + 1, ino: String(i + 1), duration, startOffset: i ? manifest.tracks[0].duration : 0,
            metadata: { path: publishedPath + '/' + file },
          }));
          return Response.json({ id: 'complete', libraryId: 'books', path: publishedPath, media: {
            metadata: {}, duration: tracks[0].duration + (incomplete ? 0 : (tracks[1]?.duration ?? 0)),
            tracks: incomplete ? [] : tracks, chapters: manifest.chapters,
          } });
        }
      }
      throw new Error('Unexpected upstream origin or endpoint');
    });
    vi.stubGlobal('fetch', upstream);
    const options = {
      config: { ...config, dbPath: join(root, 'db.sqlite'), personalTorrentImport: {
        stagingDirectory, targetDirectory, absTargetDirectory: '/books',
        completedDirectory, remoteDirectory: '/downloads',
      }, torboxImport: { stagingDirectory, targetDirectory, absTargetDirectory: '/books' } },
      initialInstallationSettings: {
        ...personal, qBittorrentUrl: 'http://local-client.test', qBittorrentUsername: 'username', qBittorrentPassword: 'password',
        absApiKey: 'import-key', torboxApiKey: 'fixture-torbox-key', audiobookDbApiKey: 'approved-fixture-key', audiobookDbContact: 'operator@example.com',
        audiobookDbAgreementConfirmed: 'true',
        ...(usePublic && { publicProwlarrUrl: 'http://public.test',
          publicProwlarrApiKey: 'public-key', publicProwlarrIndexerIds: '4' }),
      },
      abs: { sessionIsAdmin: async () => true, searchLibrary: async () => [] } as unknown as AbsClient,
      grabPollIntervalMs: 20,
    };
    server = await buildApp(options);
    const search = await server.inject({ url: '/api/search?q=Fixture%20Cup', headers });
    const [book] = search.json().items;
    expect(search.body).not.toContain('private-release');
    expect(searches).toBe(0);
    const play = (requestHeaders: typeof headers) => server!.inject({
      method: 'POST', url: '/api/jobs/grab', headers: requestHeaders,
      payload: { title: book.title, book, source: book.defaultEdition.sources[0] },
    });
    const [firstPlay, secondPlay] = await Promise.all([play(headers), play(deniedHeaders)]);
    expect(firstPlay.statusCode).toBe(200);
    expect(secondPlay.json().job.id).toBe(firstPlay.json().job.id);
    const jobUrl = '/api/jobs/' + firstPlay.json().job.id;
    const get = async (requestHeaders = headers) => (await server!.inject({
      url: jobUrl, headers: requestHeaders,
    })).json().job;
    if (!publicFallback) {
      await vi.waitFor(async () => expect(await get()).toMatchObject({ status: 'failed' }));
      expect(adds).toBe(0);
      const queue = await server.inject({ url: '/api/owner/recording-requests', headers });
      const [request] = queue.json().requests;
      rejectPrivateRedirect = false;
      const retry = await server.inject({
        method: 'POST', url: '/api/owner/recording-requests/' + request.id + '/retry', headers,
      });
      expect(retry.json()).toEqual({ outcome: 'acquiring' });
    }
    await vi.waitFor(async () => expect(await get()).toMatchObject({ status: 'downloading', progress: 50 }));
    expect(await readdir(targetDirectory)).toEqual([]);
    await server.close();
    server = await buildApp(options);
    await vi.waitFor(async () => expect(await get()).toMatchObject({ status: 'downloading', progress: 50 }));
    fileProgress = 1;
    await vi.waitFor(() => expect(scans).toBeGreaterThan(0), { timeout: 7000 });
    expect(await get()).toMatchObject({ status: 'processing', libraryItemId: null });
    indexed = true;
    expect(await get()).toMatchObject({ status: 'processing', libraryItemId: null });
    incomplete = false;
    await vi.waitFor(async () => expect(await get()).toMatchObject({
      status: 'processing', message: 'Waiting for a playable audiobook in your library…', libraryItemId: null,
    }));
    listenerAccess = true;
    await vi.waitFor(async () => expect(await get()).toMatchObject({ status: 'ready', libraryItemId: 'complete' }));
    expect(await get(deniedHeaders)).toMatchObject({ status: 'processing', libraryItemId: null });
    const saved = async (requestHeaders: typeof headers) => (await server!.inject({
      url: '/api/saved', headers: requestHeaders,
    })).body;
    expect(await saved(headers)).toContain('"libraryItemId":"complete"');
    expect(await saved(deniedHeaders)).not.toContain('"libraryItemId":"complete"');
    expect(adds).toBe(publicFallback ? 0 : 1);
    expect(searches).toBe(publicFallback ? 1 : 2);
    expect(upstream.mock.calls.filter(([url]) =>
      new URL(url).pathname.endsWith('/createtorrent'))).toHaveLength(publicFallback ? 1 : 0);
    if (!publicFallback) {
      const cloudRequests = upstream.mock.calls.map(([input]) => new URL(input))
        .filter(url => url.hostname === 'api.torbox.app' || url.hostname === 'public.test');
      // The installation health monitor can check configured indexers during a slow import.
      expect(cloudRequests.every(url => usePublic && url.href === 'http://public.test/api/v1/indexer')).toBe(true);
    }
    expect(JSON.stringify(await get())).not.toMatch(/private-release|private-tracker|abcdef012345/);
  } finally {
    await server?.close();
    server = undefined;
    await rm(root, { recursive: true, force: true });
  }
}, 15_000);

it('rejects a TorBox address configured as a personal source or local downloader before outbound traffic', async () => {
  const upstream = vi.fn();
  vi.stubGlobal('fetch', upstream);
  const app = await start();
  for (const field of ['personalProwlarrUrl', 'qBittorrentUrl']) {
    const response = await app.inject({
      method: 'PATCH', url: '/api/owner/configuration', headers,
      payload: { [field]: 'https://api.torbox.app.' },
    });
    expect(response.statusCode).toBe(400);
    expect(response.body).not.toContain('torbox.app');
  }
  expect(upstream).not.toHaveBeenCalled();
});

it('continues a clean personal and public miss through the exact Spokarr ASIN on the original job', async () => {
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const root = await mkdtemp(join(tmpdir(), 'audiostream-spokarr-alternate-'));
  const asin = 'B012345678';
  const metadata = { asin, title: 'Exact Recording', authors: ['Fixture Author'],
    narrators: ['Fixture Narrator'], language: 'English', minutes: 60, abridged: false };
  let submitted = false;
  let available = false;
  let failed = false;
  const remote = () => ({
    id: 'remote-request', asin, status: available ? 'available' : failed ? 'failed' : 'downloading',
    progress: available ? 100 : 50, absId: available ? 'imported-item' : null,
  });
  const createAndApproveRequest = vi.fn(async (requested: string) => {
    expect(requested).toBe(asin);
    submitted = true;
    return remote();
  });
  let unavailable = false;
  const spokarr = {
    search: async () => [metadata],
    getBook: async (requested: string) => {
      if (unavailable) throw new Error('Temporary upstream outage');
      expect(requested).toBe(asin);
      return { ...metadata, request: submitted ? remote() : null };
    },
    getRequests: async () => submitted ? [remote()] : [],
    createAndApproveRequest,
  } as unknown as import('../clients/spokarr.js').SpokarrClient;
  const authorized = vi.fn(async (token: string, id: string) => {
    expect(id).toBe('imported-item');
    if (token !== 'listener') throw new Error('Audiobookshelf denied access');
    return {
      id, asin, narrators: ['Fixture Narrator'],
      session: {
        narratorName: 'Fixture Narrator', duration: 3600,
        tracks: [{ index: 1, ino: 'track-1', startOffset: 0, duration: 3600 }],
        chapters: [{ id: 1, start: 0, end: 3600, title: 'Chapter 1' }],
      },
    };
  });
  const mount = { stagingDirectory: root, targetDirectory: root, absTargetDirectory: '/books' };
  const options = {
    config: { ...config, dbPath: join(root, 'db.sqlite'), torboxImport: mount,
      personalTorrentImport: { ...mount, completedDirectory: root, remoteDirectory: '/downloads' } },
    initialInstallationSettings: {
      ...personal, qBittorrentUrl: 'http://local-client.test', qBittorrentUsername: 'local-user', qBittorrentPassword: 'local-password',
      absApiKey: 'import-key', torboxApiKey: 'account-key', publicProwlarrUrl: 'http://public.test',
      publicProwlarrApiKey: 'public-key', publicProwlarrIndexerIds: '4',
    },
    abs: { searchLibrary: async () => [], getAudioManifest: authorized } as unknown as AbsClient,
    spokarr,
    grabPollIntervalMs: 20,
  };
  const upstream = vi.fn(async (input: URL, init?: RequestInit) => {
    const url = new URL(input);
    if (url.origin === 'http://personal.test') {
      if (url.pathname.endsWith('/indexer')) return Response.json([{ id: 12, enable: true, protocol: 'torrent' }]);
      return Response.json([{
        title: 'Exact Recording - Fixture Author - Wrong Narrator (Unabridged)',
        downloadUrl: 'http://personal.test/12/download?secret=private-secret',
        magnetUrl: 'magnet:?xt=urn:btih:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        guid: 'private-guid', indexerId: 12, protocol: 'torrent', categories: [{ id: 3030 }],
      }]);
    }
    if (url.origin === 'http://public.test') {
      expect(url.href).not.toMatch(/Wrong\+Narrator|private-secret|private-guid|aaaaaaa/);
      expect(new Headers(init?.headers).get('x-api-key')).toBe('public-key');
      if (url.pathname.endsWith('/indexer')) return Response.json([{ id: 4, enable: true, protocol: 'torrent', privacy: 'public' }]);
      return Response.json([]);
    }
    expect(url.href).toBe('https://api.torbox.app/v1/api/torrents/mylist?offset=0&limit=1000&files=false');
    expect([...new Headers(init?.headers)]).toEqual([['authorization', 'Bearer account-key']]);
    expect(init?.body).toBeUndefined();
    return Response.json({ success: true, data: [] });
  });
  vi.stubGlobal('fetch', upstream);
  try {
    server = await buildApp(options);
    const play = () => server!.inject({ method: 'POST', url: '/api/jobs/grab', headers,
      payload: { title: metadata.title, asins: [asin] } });
    const job = (await play()).json().job;
    expect(job.id).toMatch(/^grab-personal-/);
    const read = async () => (await server!.inject({ url: '/api/jobs/' + job.id, headers })).json().job;
    await vi.waitFor(async () => expect(await read()).toMatchObject({ id: job.id, status: 'downloading' }));
    await server.close();
    unavailable = true;
    server = await buildApp(options);
    await new Promise(resolve => setTimeout(resolve, 50));
    unavailable = false;
    expect((await play()).json().job.id).toBe(job.id);
    failed = true;
    await vi.waitFor(async () => expect(await read()).toMatchObject({ id: job.id, status: 'failed' }));
    available = true;
    await vi.waitFor(async () => expect(await read()).toMatchObject({ id: job.id, status: 'ready', libraryItemId: 'imported-item' }));
    expect(createAndApproveRequest).toHaveBeenCalledExactlyOnceWith(asin);
    expect(upstream.mock.calls.filter(([url]) => new URL(url).hostname === 'api.torbox.app')).toHaveLength(1);
  } finally {
    await server?.close();
    server = undefined;
    await rm(root, { recursive: true, force: true });
  }
});
