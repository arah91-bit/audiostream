import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { buildApp } from '../app.js';
import type { AbsClient } from '../clients/abs.js';
import type { AppConfig } from '../config.js';
import { SESSION_COOKIE_NAME, sealSession } from '../lib/cookie.js';

it.each([
  { cached: true, betterAccount: false, label: 'cached public copy' },
  { cached: true, betterAccount: false, otherReader: true, label: 'same work with a different narrator' },
  { cached: true, betterAccount: false, otherReader: true, alternateRuntime: true, label: 'catalog-confirmed alternate runtime' },
  { cached: false, betterAccount: false, label: 'uncached public copy' },
  { cached: false, betterAccount: true, label: 'higher-bitrate account copy' },
  { cached: true, betterAccount: true, weakPublic: true, label: 'complete account copy ahead of low-seed public torrents' },
])('selects and safely publishes the $label on Play', async ({ cached, betterAccount, weakPublic = false, otherReader = false, alternateRuntime = false }) => {
  const root = await mkdtemp(join(tmpdir(), 'audiostream-public-torbox-'));
  const stagingDirectory = join(root, 'stage');
  const targetDirectory = join(root, 'library');
  await Promise.all([mkdir(stagingDirectory), mkdir(targetDirectory)]);
  const config: AppConfig = {
    port: 0, nodeEnv: 'test', absUrl: 'http://abs.test', absLibraryId: 'library',
    spokarrUrl: '', spokarrAdminUser: '', spokarrAdminPass: '', pushbulletApiKey: '',
    sessionSecret: 'test-secret-0123456789abcdef0123456789abcdef', dbPath: join(root, 'db.sqlite'),
    torboxImport: { stagingDirectory, targetDirectory, absTargetDirectory: '/books' },
  };
  const settings = {
    absApiKey: 'import-key', torboxApiKey: 'torbox-key',
    publicProwlarrUrl: 'http://public.test', publicProwlarrApiKey: 'public-key', publicProwlarrIndexerIds: '4,5',
    audnexusEnabled: 'true', audnexusUrl: 'http://metadata.test',
  };
  const headers = { cookie: `${SESSION_COOKIE_NAME}=${sealSession({
    absToken: 'listener', absServer: config.absUrl, user: { id: 'listener', username: 'listener', type: 'user' },
  }, config.sessionSecret)}` };
  const metadata = {
    asin: 'B01ABCDEFG', region: 'us', title: 'Public Domain Book', language: 'english',
    authors: [{ name: 'Jane Writer' }], narrators: [{ name: 'Alex Reader' }],
    formatType: 'unabridged', runtimeLengthMin: alternateRuntime ? 7 : 1,
  };
  const release = {
    title: otherReader ? 'Public Domain Book - Jane Writer - Another Reader' : 'Public Domain Book - Jane Writer - Alex Reader - Unabridged [192 kbps]',
    seeders: weakPublic ? 9 : 10, indexerId: 4, protocol: 'torrent', categories: [{ id: 3030 }],
    infoHash: '1234567890abcdef1234567890abcdef12345678',
    downloadUrl: 'http://public.test/download?apikey=public-key',
    magnetUrl: 'magnet:?xt=urn:btih:1234567890abcdef1234567890abcdef12345678&tr=https://tracker.test/private-key',
  };
  const audio = execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=60', ...(otherReader ? ['-metadata', 'comment=Narrated by: Another Reader'] : []), '-f', 'mp3', 'pipe:1']);
  let searches = 0;
  let additions = 0;
  let queued = !cached && !betterAccount;
  let accountLookups = 0;
  let accountAvailable = false;
  let metadataAvailable = true;
  const accountCopy = {
    id: 64, name: release.title.replace('192 kbps', weakPublic ? '64 kbps' : '320 kbps'), download_finished: true,
    files: [{ id: 1, size: audio.length, name: 'Book.mp3' }],
  };
  let remoteCalls = 0;
  let downloads = 0;
  let currentPrivacy = 'public';
  let revokeAfterSearch = false;
  let scopes = [6];
  let responseProtocol = 'torrent';
  let responsePrivacy: string | undefined;
  let permitted = false;
  let completeManifest = false;
  let finishTorrent = cached;
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
    const url = new URL(input);
    const auth = new Headers(init?.headers);
    if (url.hostname === 'metadata.test') return Response.json(metadataAvailable ? [
      metadata, ...(alternateRuntime ? [{ ...metadata, asin: 'B01HIJKLMN', narrators: [{ name: 'Another Reader' }], runtimeLengthMin: 1 }] : []),
    ] : []);
    if (url.hostname === 'public.test') {
      expect(auth.get('x-api-key')).toBe('public-key');
      if (url.pathname === '/api/v1/indexer') return Response.json([
        { id: 4, privacy: 'public', protocol: 'torrent', enable: true },
        { id: 5, privacy: currentPrivacy, protocol: 'torrent', enable: true },
        { id: 6, privacy: 'private', protocol: 'torrent', enable: true },
      ]);
      expect(url.pathname).toBe('/api/v1/search');
      searches++;
      expect(url.searchParams.getAll('indexerIds')).toEqual(['4', '5']);
      expect(url.searchParams.get('categories')).toBe('3030');
      expect(url.searchParams.get('query')).toContain(metadata.title);
      expect(url.href).not.toContain('untrusted');
      if (revokeAfterSearch) currentPrivacy = 'private';
      return Response.json(scopes.flatMap((indexerId) => [
        { ...release, indexerId, protocol: responseProtocol, privacy: responsePrivacy },
        { ...release, indexerId, protocol: responseProtocol, privacy: responsePrivacy,
          seeders: 9, title: release.title.replace('192 kbps', '384 kbps'),
          infoHash: '1111111111111111111111111111111111111111' },
      ]));
    }
    if (url.hostname === 'api.torbox.app') {
      if (url.pathname.endsWith('/mylist') && !url.searchParams.has('bypass_cache')) {
        expect(auth.get('authorization')).toBe('Bearer torbox-key');
        if (url.searchParams.get('id') === String(accountCopy.id)) {
          return Response.json({ success: true, data: accountCopy });
        }
        accountLookups++;
        expect([...url.searchParams.keys()]).toEqual(['offset', 'limit', 'files']);
        return Response.json({ success: true, data: accountAvailable ? [accountCopy] : [] });
      }
      remoteCalls++;
      if (url.pathname.endsWith('/requestdl')) {
        expect(accountAvailable || finishTorrent).toBe(true);
        expect(url.searchParams.get('torrent_id')).toBe(accountAvailable ? String(accountCopy.id) : '32');
        expect(url.searchParams.get('file_id')).toBe('1');
        expect(url.searchParams.get('token')).toBe('torbox-key');
        downloads++;
        return Response.json({ success: true, data: 'https://nexus-309.snam.tb-cdn.io/audio' });
      }
      expect(auth.get('authorization')).toBe('Bearer torbox-key');
      expect(auth.get('x-api-key')).toBeNull();
      if (url.pathname.endsWith('/getqueued')) {
        expect(url.searchParams.get('type')).toBe('torrent');
        return Response.json({success:true, data:queued ? [{id:77,hash:release.infoHash}] : []});
      }
      if (url.pathname.endsWith('/createtorrent')) {
        expect(init?.method).toBe('POST');
        expect([...init!.body as FormData]).toEqual([['magnet', 'magnet:?xt=urn:btih:' + release.infoHash]]);
        additions++;
        if (queued) return Response.json({success:false,error:'DIFF_ISSUE',detail:'Download already queued.'}, {status:400});
        return Response.json({ success: true, data: { torrent_id: 32, hash: release.infoHash.toUpperCase() } });
      }
      expect(url.pathname).toBe('/v1/api/torrents/mylist');
      const entry = { id: 32, name: release.title, hash: "a".repeat(40), alternative_hashes: [release.infoHash.toUpperCase()], download_finished: finishTorrent,
        progress: finishTorrent ? 1 : 0.5, files: [{ id: 1, size: audio.length, name: 'Book.mp3' }] };
      return Response.json({ success: true, data: url.searchParams.has('id') ? entry : additions ? [entry] : [] });
    }
    if (url.hostname === 'nexus-309.snam.tb-cdn.io') {
      expect(auth.get('authorization')).toBeNull();
      return new Response(Uint8Array.from(audio), { headers: { 'Content-Length': String(audio.length) } });
    }
    expect(url.hostname).toBe('abs.test');
    if (url.pathname === '/api/libraries/library') return Response.json({
      id: 'library', mediaType: 'book', folders: [{ path: '/books' }],
    });
    if (url.pathname === '/api/libraries/library/scan') return new Response(null, { status: 204 });
    if (url.pathname === '/api/libraries/library/items') {
      const [dirname] = await readdir(targetDirectory);
      return Response.json({ results: dirname ? [{ id: 'complete', path: '/books/' + dirname }] : [] });
    }
    if (url.pathname === '/api/items/complete') {
      if (auth.get('authorization') !== 'Bearer import-key' && !permitted) return new Response(null, { status: 403 });
      const [dirname] = await readdir(targetDirectory);
      const duration = 60.029;
      return Response.json({
        id: 'complete', libraryId: 'library', path: '/books/' + dirname,
        media: { metadata: {}, duration, tracks: [{
          index: 1, ino: '1', duration, startOffset: 0, metadata: { path: `/books/${dirname}/000001.mp3` },
        }], chapters: completeManifest ? [{ id: 0, title: 'Part 1', start: 0, end: duration }] : [] },
      });
    }
    throw new Error('Unexpected Audiobookshelf endpoint ' + url.pathname);
  }));
  let app;
  try {
    app = await buildApp({ config, initialInstallationSettings: settings, grabPollIntervalMs: 20 });
    const discovery = await app.inject({ url: '/api/search?q=Public%20Domain%20Book', headers });
    expect(discovery.statusCode).toBe(200);
    const [book] = discovery.json().items;
    expect(book).toMatchObject({ title: metadata.title });
    const play = (run = true) => app!.inject({ method: 'POST', url: '/api/jobs/grab', headers,
      payload: { title: metadata.title, asins: [metadata.asin], book: { ...book, authors: ['untrusted'] }, play: run } });
    await play(false);
    expect(searches).toBe(0);
    expect(remoteCalls).toBe(0);

    await play();
    expect(searches).toBe(1);
    expect(remoteCalls).toBe(0);
    scopes = [4];
    responseProtocol = 'usenet';
    await play();
    expect(remoteCalls).toBe(0);
    responseProtocol = 'torrent';
    responsePrivacy = 'private';
    await play();
    expect(remoteCalls).toBe(0);
    responsePrivacy = undefined;
    currentPrivacy = 'semiPrivate';
    await play();
    expect(searches).toBe(3);
    expect(remoteCalls).toBe(0);

    currentPrivacy = 'public';
    // A clean public miss permits independent account inventory lookup and
    // then the original ASIN path. A privacy rejection above permits neither.
    scopes = [];
    const missed = (await play()).json().job;
    expect(missed).toMatchObject({ status: 'failed', message: 'Acquisition is unavailable. Saved for admin attention.' });
    expect(accountLookups).toBe(1);
    expect(remoteCalls).toBe(0);
    scopes = [4];
    revokeAfterSearch = true;
    const rejected = (await play()).json().job;
    await vi.waitFor(async () => expect((await app!.inject({
      url: '/api/jobs/' + rejected.id, headers,
    })).json().job.status).toBe('failed'));
    expect(remoteCalls).toBe(0);

    revokeAfterSearch = false;
    currentPrivacy = 'public';
    expect(accountLookups).toBe(1);
    accountAvailable = betterAccount;
    const [one, two] = await Promise.all([play(), play()]);
    expect(one.statusCode).toBe(200);
    const id = one.json().job.id;
    expect(id).toMatch(betterAccount ? /^grab-torbox-[a-f0-9]{64}$/ : /^grab-torbox-public-/);
    expect(two.json().job.id).toBe(id);
    expect(accountLookups).toBe(2);
    const read = async () => (await app!.inject({ url: '/api/jobs/' + id, headers })).json().job;
    if (!cached && !betterAccount) {
      await vi.waitFor(async () => expect(await read()).toMatchObject({ status: 'downloading', message: expect.stringContaining('Queued at TorBox') }));
      expect(downloads).toBe(0);
      await app.close();
      queued = false;
      app = await buildApp({ config, initialInstallationSettings: settings, grabPollIntervalMs: 20 });
      await vi.waitFor(async () => expect(await read()).toMatchObject({ status: 'downloading', progress: 50 }));
      expect(additions).toBe(1);
      finishTorrent = true;
    }
    await vi.waitFor(() => expect(downloads).toBe(1));
    await vi.waitFor(async () => expect(await read()).toMatchObject({ status: 'processing', libraryItemId: null }));
    completeManifest = true;
    await vi.waitFor(async () => expect(await read()).toMatchObject({
      status: 'processing', message: 'Waiting for a playable audiobook in your library…', libraryItemId: null,
    }));
    permitted = true;
    await vi.waitFor(async () => expect(await read()).toMatchObject({ status: 'ready', libraryItemId: 'complete' }));
    if (otherReader) {
      const [directory] = await readdir(targetDirectory);
      const imported = JSON.parse(await readFile(join(targetDirectory, directory, 'metadata.json'), 'utf8'));
      expect(imported.narrators).toEqual(['Another Reader']);
      expect(imported.asin).toBe(alternateRuntime ? 'B01HIJKLMN' : undefined);
    }
    expect(additions).toBe(betterAccount ? 0 : 1);
    if (betterAccount) {
      await app.close();
      metadataAvailable = false;
      app = await buildApp({ config, initialInstallationSettings: settings, grabPollIntervalMs: 20 });
      expect((await play()).json().job.id).toBe(id);
      await vi.waitFor(async () => expect(await read()).toMatchObject({ status: 'ready', libraryItemId: 'complete' }));
      expect(downloads).toBe(1);
      expect(additions).toBe(0);
    }
  } finally {
    await app?.close();
    vi.unstubAllGlobals();
    await rm(root, { recursive: true, force: true });
  }
});

it('rejects a personal endpoint, a shared key, and an allowlist containing a private indexer', async () => {
  const config: AppConfig = {
    port: 0, nodeEnv: 'test', absUrl: 'http://abs.test', absLibraryId: 'library',
    spokarrUrl: '', spokarrAdminUser: '', spokarrAdminPass: '', pushbulletApiKey: '',
    sessionSecret: 'test-secret-0123456789abcdef0123456789abcdef', dbPath: ':memory:',
  };
  const headers = { cookie: `${SESSION_COOKIE_NAME}=${sealSession({
    absToken: 'owner', user: { id: 'owner', username: 'owner', type: 'admin' },
  }, config.sessionSecret)}` };
  const upstream = vi.fn(async (input: URL, init?: RequestInit) => {
    const key = new Headers(init?.headers).get('x-api-key');
    if (input.hostname === 'personal.test') {
      expect(input.pathname).toBe('/prowlarr/api/v1/indexer');
      expect(key).toBe('personal-key');
      return Response.json([{ id: 2, privacy: 'private', protocol: 'torrent', enable: true }]);
    }
    expect(input.href).toBe('http://public.test/api/v1/indexer');
    expect(key).toBe('public-key');
    return Response.json([
      { id: 4, privacy: 'public', protocol: 'torrent', enable: true },
      { id: 6, privacy: 'private', protocol: 'torrent', enable: true },
    ]);
  });
  vi.stubGlobal('fetch', upstream);
  const app = await buildApp({ config, abs: { sessionIsAdmin: async () => true } as unknown as AbsClient });
  const patch = (payload: Record<string, string>) => app.inject({
    method: 'PATCH', url: '/api/owner/configuration', headers, payload,
  });
  try {
    const personal = await patch({
      personalProwlarrUrl: 'http://Personal.Test:80/prowlarr/', personalProwlarrApiKey: 'personal-key',
    });
    expect(personal.statusCode).toBe(200);
    upstream.mockClear();
    const publicSettings = {
      publicProwlarrUrl: 'http://public.test', publicProwlarrApiKey: 'public-key',
      publicProwlarrIndexerIds: '4', torboxApiKey: 'torbox-key',
    };
    const sameUrl = await patch({ ...publicSettings, publicProwlarrUrl: 'http://personal.test./prowlarr' });
    expect(sameUrl.statusCode).toBe(400);
    expect(sameUrl.json().diagnostic.setting).toBe('publicProwlarrUrl');
    const sameKey = await patch({ ...publicSettings, publicProwlarrApiKey: 'personal-key' });
    expect(sameKey.statusCode).toBe(400);
    expect(sameKey.json().diagnostic.setting).toBe('publicProwlarrApiKey');
    expect(sameKey.body).not.toContain('personal-key');
    expect(upstream).not.toHaveBeenCalled();

    const mixed = await patch({ ...publicSettings, publicProwlarrIndexerIds: '4,6' });
    expect(mixed.statusCode).toBe(400);
    expect(mixed.json().diagnostic.setting).toBe('publicProwlarrIndexerIds');
    expect(upstream).toHaveBeenCalledOnce();
    const active = await app.inject({ url: '/api/owner/configuration', headers });
    expect(active.json().secretsConfigured).toMatchObject({
      personalProwlarrApiKey: true, publicProwlarrApiKey: false, torboxApiKey: false,
    });
  } finally {
    await app.close();
    vi.unstubAllGlobals();
  }
});
