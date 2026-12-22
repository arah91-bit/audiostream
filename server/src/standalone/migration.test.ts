import { mkdtempSync, statSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../app.js';
import { loadConfig } from '../config.js';
import { openDatabase } from '../db/sqlite.js';
import { Accounts } from './accounts.js';
import { readSource, type Snapshot } from './import-source.js';
import { migrate } from './migration.js';
import { ListenerData } from './library.js';
import { resolveMode } from './mode.js';

let dir: string;
let root: string;
let dbPath: string;
let snapshot: Snapshot;
let app: FastifyInstance | undefined;
const url = 'http://source.invalid';
const password = 'previous passphrase';
const user = { id: 'existing-id', username: 'sam', type: 'user' };
const position = {
  libraryItemId: 'original',
  currentTime: 3,
  duration: 8,
  progress: 0.375,
  lastUpdate: 100,
  isFinished: false,
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'as-migrate-'));
  root = join(dir, 'books');
  dbPath = join(dir, 'test.db');
  mkdirSync(join(root, 'One'), { recursive: true });
  const file = join(root, 'One', 'chapter.wav');
  execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=duration=8', file]);
  snapshot = {
    url,
    libraryId: 'lib',
    books: [
      {
        path: 'One',
        id: 'original',
        metadata: { title: 'A Title' },
        duration: 8,
        tracks: [{ filename: 'chapter.wav', ino: '007', size: statSync(file).size }],
      },
    ],
    listeners: [
      {
        ...user,
        disabled: false,
        restricted: false,
        positions: [position],
        bookmarks: [{ libraryItemId: 'original', title: 'Here', time: 2, createdAt: 50 }],
        history: [{ id: 'event', libraryItemId: 'original', timeListening: 2, startedAt: 50 }],
      },
    ],
  };
});

afterEach(async () => {
  await app?.close();
  app = undefined;
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

it('uses read-only API pages and matches legacy inodes by full path when absent from tracks', async () => {
  const metadata = { path: '/mnt/One/chapter.wav', size: snapshot.books[0].tracks[0].size };
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    expect(init?.redirect).toBe('error');
    expect(init?.method ?? 'GET').toBe('GET');
    const path = String(input).slice(url.length);
    if (path === '/api/users') return Response.json({ users: [user] });
    if (path === '/api/users/existing-id')
      return Response.json({
        ...user,
        isActive: true,
        mediaProgress: [position],
        bookmarks: [],
        permissions: {
          accessAllLibraries: true,
          accessAllTags: true,
          accessExplicitContent: false,
          download: true,
        },
      });
    if (path.includes('listening-sessions')) return Response.json({ page: 0, total: 0, sessions: [] });
    if (path.includes('libraries/lib/items'))
      return Response.json({ page: 0, total: 2, results: [{ id: 'original' }, { id: 'ebook' }] });
    if (path.includes('items/ebook?')) {
      return Response.json({
        id: 'ebook', libraryId: 'lib', path: '/mnt/Another',
        media: {
          tracks: [], audioFiles: [], duration: 0,
          ebookFile: { metadata: { path: '/mnt/Another/Only.epub' } },
        },
      });
    }
    return Response.json({
      id: 'original',
      libraryId: 'lib',
      path: '/mnt/One',
      media: {
        duration: 8,
        metadata: { title: 'A Title' },
        tracks: [{ metadata }],
        audioFiles: [{ metadata, ino: '007' }],
      },
    });
  });
  const result = await readSource(url, 'lib', '/mnt', 'key');
  expect(result.books).toEqual(snapshot.books);
  expect(result.ebookOnly).toBe(1);
  expect(result.listeners[0]).toMatchObject({ restricted: false, allowExplicit: false, id: user.id, positions: [position] });
  expect(fetch).toHaveBeenCalledTimes(6);
});

it('blocks bypass, ambiguous accounts, restricted access, missing files and premature cutover', async () => {
  const db = openDatabase(dbPath);
  try {
    const config = { ...loadConfig(), dbPath, absUrl: url };
    expect(() => resolveMode(db, { ...config, mode: 'standalone' })).toThrow(/Migrate/);
    resolveMode(db, config);
    const accounts = new Accounts(db);
    const other = { ...snapshot.listeners[0], id: 'other' };
    await expect(
      migrate(db, root, { ...snapshot, listeners: [...snapshot.listeners, other] }, 'prepare'),
    ).rejects.toThrow(/different account/);
    await expect(
      migrate(db, root, { ...snapshot, listeners: [{ ...other, restricted: true }] }, 'prepare'),
    ).rejects.toThrow(/restrictions/);
    expect(accounts.list()).toEqual([]);
    await migrate(db, root, snapshot, 'check');
    expect(accounts.list()).toEqual([]);
    await migrate(db, root, snapshot, 'prepare');
    await expect(migrate(db, root, snapshot, 'cutover')).rejects.toThrow(/Unconfirmed/);
    snapshot.books[0].tracks[0].size++;
    await expect(migrate(db, root, snapshot, 'cutover', true)).rejects.toThrow(/size mismatch/);
    expect(resolveMode(db, config)).toBe('migration');
    expect(new ListenerData(db).position(user.id, 'original')).toBeNull();
  } finally {
    db.close();
  }
});

it('confirms on the original server, cuts over once, resumes locally with no network and isolates listeners', async () => {
  const config = { ...loadConfig(), dbPath, mediaDir: root, absUrl: url, absLibraryId: 'lib' };
  const network = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    if (String(input) === url + '/login') return Response.json({ user: { ...user, accessToken: 'old' } });
    throw new Error('Unexpected network request');
  });
  const db = openDatabase(dbPath);
  app = await buildApp({ config, db });
  snapshot.listeners.push({
    ...snapshot.listeners[0],
    id: 'second',
    username: 'lee',
    positions: [],
    bookmarks: [],
    history: [],
  });
  await migrate(db, root, snapshot, 'prepare');
  const login = () =>
    app!.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'sam', password } });
  const previous = await login();
  const cookie = 'audiostream_session=' + previous.cookies[0].value;
  const claim = await app.inject({
    method: 'POST',
    url: '/api/auth/claim',
    headers: { cookie },
    payload: { password },
  });
  expect(claim.statusCode).toBe(200);
  await app.close();
  app = undefined;
  const final = openDatabase(dbPath);
  try {
    await expect(migrate(final, root, snapshot, 'cutover')).rejects.toThrow(/lee/);
    snapshot.books[0].hasCover = true;
    const report = await migrate(final, root, snapshot, 'cutover', true, async () => ({
      mime: 'image/jpeg',
      bytes: Buffer.from('art'),
    }));
    expect(report).toMatchObject({ positions: 1, bookmarks: 1, sessions: 1, pending: ['lee'] });
    await expect(migrate(final, root, snapshot, 'cutover')).rejects.toThrow(/Already/);
  } finally {
    final.close();
  }
  network.mockClear();
  app = await buildApp({ config });
  expect((await app.inject({ url: '/api/auth/me', headers: { cookie } })).statusCode).toBe(401);
  const local = await login();
  expect(local.json().user.id).toBe(user.id);
  const headers = { cookie: 'audiostream_session=' + local.cookies[0].value };
  expect((await app.inject({ url: '/api/covers/original', headers })).body).toBe('art');
  const play = await app.inject({ method: 'POST', url: '/api/player/original/play', headers });
  const { session } = play.json();
  expect(session.currentTime).toBe(3);
  expect(session.tracks[0].ino).toBe('007');
  const stream = await app.inject({
    url: session.tracks[0].streamUrl,
    headers: { ...headers, range: 'bytes=1-10' },
  });
  expect(stream.statusCode).toBe(206);
  expect(stream.rawPayload.length).toBe(10);
  expect((await app.inject({ url: '/api/items/original/bookmarks', headers })).json().bookmarks[0].time).toBe(
    2,
  );
  const sync = (changedAt: number, currentTime: number) =>
    app!.inject({
      method: 'POST',
      headers,
      url: '/api/player/session/' + session.sessionId + '/sync',
      payload: { libraryItemId: 'original', currentTime, timeListened: 1, changedAt, duration: 8 },
    });
  expect((await sync(200, 1)).json().applied).toBe(true);
  expect((await sync(150, 4)).json().applied).toBe(false);
  const home = (await app.inject({ url: '/api/home', headers })).json();
  expect(home.continueListening[0].progress.currentTime).toBe(1);
  expect(home.discoverRows[0].items[0].libraryItemId).toBe('original');
  const other = openDatabase(dbPath);
  try {
    const data = new ListenerData(other);
    // The delayed change adds one second of listening without undoing the rewind.
    expect(data.stats(user.id).seconds).toBe(4);
    const checkpoint = (payload: object, suffix = '') =>
      app!.inject({
        method: 'POST',
        headers,
        url: '/api/items/original/progress' + suffix,
        payload,
      });
    const offline = {
      changedAt: 300,
      currentTime: 5,
      duration: 8,
      timeListened: 1,
      listening: [
        { changedAt: 200, seconds: 1 },
        { changedAt: 240, seconds: 1.5 },
        { changedAt: 300, seconds: 1 },
      ],
    };
    expect((await checkpoint(offline)).json().applied).toBe(true);
    expect((await checkpoint(offline)).json().applied).toBe(false);
    expect(data.stats(user.id).seconds).toBe(6.5);
    expect((await checkpoint({ changedAt: 283, currentTime: 4, timeListened: 0.5 })).json().applied).toBe(
      false,
    );
    expect(data.position(user.id, 'original')?.currentTime).toBe(5);
    expect((await checkpoint({ changedAt: 330, timeListened: 1 }, '/finish')).json().applied).toBe(true);
    expect(
      (await checkpoint({ changedAt: 420, listening: [{ changedAt: 420, seconds: -1 }] })).statusCode,
    ).toBe(400);
    expect((await app.inject({ url: '/api/listener/stats', headers })).json()).toMatchObject({
      seconds: 8,
      completed: 1,
    });
    const code = new Accounts(other).recover('second');
    const recovery = await app.inject({
      method: 'POST',
      url: '/api/auth/recover',
      payload: { username: 'lee', code, password },
    });
    expect(recovery.json().user.id).toBe('second');
    const otherHeaders = { cookie: 'audiostream_session=' + recovery.cookies[0].value };
    expect((await app.inject({ url: '/api/home', headers: otherHeaders })).json().continueListening).toEqual(
      [],
    );
    expect(
      (await app.inject({ url: '/api/items/original/bookmarks', headers: otherHeaders })).json().bookmarks,
    ).toEqual([]);
  } finally {
    other.close();
  }
  expect(network).not.toHaveBeenCalled();
});

it('replays post-cutover rewinds, deleted bookmarks, reading and activity once against the same restored identities', async () => {
  const initial = async () => {
    const db = openDatabase(':memory:');
    resolveMode(db, { ...loadConfig(), dbPath: ':memory:', absUrl: url });
    await migrate(db, root, snapshot, 'prepare');
    await new Accounts(db).claim(url, user, password);
    await migrate(db, root, snapshot, 'cutover');
    db.exec(`CREATE TABLE reading_intervals (listener TEXT, end_ms INTEGER, seconds REAL, PRIMARY KEY(listener,end_ms));
      INSERT INTO ebook_assets VALUES ('edition','epub',x'01','[]');
      INSERT INTO ebook_imports (user_id,book_id,book_json,edition_json,status,revision,attached_item_id,updated_at)
        VALUES ('existing-id','book','{}','{}','ready','edition','original',1)`);
    return db;
  };
  const first = await initial();
  const restored = await initial();
  try {
    const listener = new ListenerData(first);
    listener.save(user.id, { ...position, currentTime: 2, lastUpdate: 130 });
    listener.save(user.id, { ...position, currentTime: 1, lastUpdate: 140 });
    listener.record(user.id, 'original', 'play:140', 140, 5);
    first.exec(`DELETE FROM audio_bookmarks;
      INSERT INTO reading_intervals VALUES ('existing-id',125,12);
      INSERT INTO reading_positions VALUES ('existing-id','book','edition',125,'{"offset":2}')`);
    const { replay } = await import('./replay.js');
    expect(replay(restored, first)).toEqual({ audio: 1, bookmarks: 1, reading: 1, listened: 1, read: 1 });
    expect(replay(restored, first)).toEqual({ audio: 0, bookmarks: 0, reading: 0, listened: 0, read: 0 });
    const data = new ListenerData(restored);
    expect(data.position(user.id, 'original')?.currentTime).toBe(1);
    expect(data.stats(user.id).seconds).toBe(7);
    expect(restored.prepare('SELECT * FROM audio_bookmarks').get()).toBeUndefined();
    data.save(user.id, { ...position, lastUpdate: 150 });
    expect(replay(restored, first).audio).toBe(0);
    restored.exec("UPDATE migration_recordings SET fingerprint='replaced'");
    expect(() => replay(restored, first)).toThrow(/Unmatched recording/);
  } finally {
    first.close();
    restored.close();
  }
});

it('carries a verified returning listener through an offline cutover and excludes revoked or unobserved sessions', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const { default: bcrypt } = await import('bcrypt');
  const { startRollout } = await import('../lib/session-rollout.js');
  const { sealSession, unsealSession } = await import('../lib/cookie.js');
  const config = { ...loadConfig(), dbPath, mediaDir: root, absUrl: url, absLibraryId: 'lib' };
  const record = { ...user, isActive: true, isLocked: false, permissions: {
    accessAllLibraries:true, accessAllTags:true, accessExplicitContent:false, download:true,
  }};
  const first = openDatabase(dbPath);
  startRollout(first, config, [record]);
  snapshot.listeners[0].allowExplicit = false;
  expect(first.prepare('SELECT restricted FROM rollout_listeners').get()?.restricted).toBe(0);
  // Previously deployed rollouts also put supported explicit-only limits here.
  first.exec('UPDATE rollout_listeners SET restricted=1');
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
    if (String(input) === url + '/api/me') return Response.json(record);
    throw new Error('Unexpected upstream request');
  });
  app = await buildApp({ config, db:first });
  const cookie = (refreshToken: string, absServer = url) => 'audiostream_session=' + sealSession({
    user: { ...user, type:'root' }, absServer, absToken: 'synthetic-access', refreshToken,
  }, config.sessionSecret);
  await migrate(first, root, snapshot, 'prepare');
  for (const token of ['current', 'revoked', 'expired']) {
    const headers = { cookie: cookie(token) };
    expect((await app.inject({ url:'/api/auth/me', headers })).statusCode).toBe(200);
    expect((await app.inject({ url:'/api/auth/mode', headers })).json().claimable).toBe(false);
  }
  const legacy = 'audiostream_session=' + sealSession({
    user, absServer:url, absToken:'synthetic-legacy',
  },config.sessionSecret);
  expect((await app.inject({url:'/api/auth/me',headers:{cookie:legacy}})).statusCode).toBe(200);
  expect(first.prepare('SELECT count(*) n FROM rollout_sessions').get()?.n).toBe(4);
  await app.close();
  app = undefined;
  const final = openDatabase(dbPath);
  const identity = new DatabaseSync(':memory:');
  try {
    identity.exec(`
      CREATE TABLE libraries (id TEXT, mediaType TEXT);
      INSERT INTO libraries VALUES('lib','book');
      CREATE TABLE users (id TEXT, username TEXT, isActive INT, isLocked INT, pash TEXT, token TEXT, permissions TEXT);
      CREATE TABLE sessions (userId TEXT, refreshToken TEXT, expiresAt TEXT);
      INSERT INTO sessions VALUES ('existing-id','current',datetime('now','+10 days')),
        ('existing-id','unseen',datetime('now','+10 days')), ('existing-id','expired',datetime('now','-1 day'));
    `);
    identity.prepare("INSERT INTO users VALUES (?,?,1,0,?,'synthetic-legacy',?)")
      .run(user.id,user.username,await bcrypt.hash(password,8),JSON.stringify(record.permissions));
    await expect(migrate(final,root,snapshot,'cutover')).rejects.toThrow(/identity snapshot/);
    const result = await migrate(final, root, snapshot, 'cutover', false, undefined,
      { snapshot:identity, sessionSecret:config.sessionSecret });
    expect(result).toMatchObject({passwordsImported:1,sessionsImported:2,pending:[]});
    expect(new Accounts(final).allowsExplicit(user.id)).toBe(false);
  } finally { identity.close(); final.close(); }
  fetch.mockClear();
  app = await buildApp({ config });
  const me = (value:string) => app!.inject({ url:'/api/auth/me', headers: { cookie:value } });
  for (const token of ['revoked','expired','unseen']) expect((await me(cookie(token))).statusCode).toBe(401);
  expect((await me(cookie('current','https://other.invalid'))).statusCode).toBe(401);
  const savedLegacy = await me(legacy);
  expect(savedLegacy.json().user).toEqual(user);
  expect(savedLegacy.cookies[0].value.startsWith('local.')).toBe(true);
  const response = await me(cookie('current'));
  expect(response.statusCode).toBe(200);
  expect(response.json().user).toEqual(user);
  const local = unsealSession(response.cookies[0].value, config.sessionSecret);
  expect(local?.local).toBe(true);
  expect(local?.refreshToken).toBeUndefined();
  expect(local?.absToken).not.toBe('synthetic-access');
  const saved = 'audiostream_session=' + response.cookies[0].value;
  const login = await app.inject({ method:'POST',url:'/api/auth/login',payload:{username:user.username,password} });
  expect(login.statusCode).toBe(200);
  expect((await me(saved)).statusCode).toBe(200);
  await app.inject({ method:'POST',url:'/api/auth/logout',headers:{ cookie:saved } });
  expect((await me(cookie('current'))).statusCode).toBe(401);
  expect((await me(saved)).statusCode).toBe(401);
  const later = Date.now() + 31 * 86_400_000;
  const time = vi.spyOn(Date, 'now').mockReturnValue(later);
  expect((await me(legacy)).statusCode).toBe(401);
  expect((await me('audiostream_session=' + savedLegacy.cookies[0].value)).statusCode).toBe(200);
  time.mockRestore();
  expect(fetch).not.toHaveBeenCalled();
});
