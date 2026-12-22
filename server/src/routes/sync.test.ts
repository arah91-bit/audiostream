import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type {
  CatalogBook,
  GrabJob,
  PlayQueueItem,
  SavedBook,
  SyncReconcileRequest,
  UserPreferences,
} from '@audiostream/shared';
import { buildApp } from '../app.js';
import type { AbsClient } from '../clients/abs.js';
import type { AppConfig } from '../config.js';
import { PreferencesStore } from '../db/preferences-store.js';
import { QueueStore } from '../db/queue-store.js';
import { SavedStore } from '../db/saved-store.js';
import { openDatabase } from '../db/sqlite.js';
import { SESSION_COOKIE_NAME, sealSession } from '../lib/cookie.js';

function makeTestConfig(): AppConfig {
  return {
    port: 0,
    nodeEnv: 'test',
    absUrl: 'http://abs.test',
    absLibraryId: 'lib-1',
    spokarrUrl: 'http://spokarr.test',
    spokarrAdminUser: 'admin',
    spokarrAdminPass: 'pass',
    sessionSecret: 'test-secret-0123456789abcdef0123456789abcdef',
    pushbulletApiKey: '',
    dbPath: ':memory:',
  };
}

function authCookie(config: AppConfig, userId = 'user-1'): string {
  const sealed = sealSession(
    {
      absToken: `token-${userId}`,
      absServer: config.absUrl,
      user: { id: userId, username: 'alice', type: 'user' },
    },
    config.sessionSecret
  );
  return `${SESSION_COOKIE_NAME}=${sealed}`;
}

function makeBook(id: string, title: string): CatalogBook {
  return {
    id,
    title,
    subtitle: null,
    authors: ['Author'],
    series: [],
    summary: null,
    coverUrl: null,
    inLibrary: true,
    libraryItemId: `lib-${id}`,
    defaultEdition: {
      asins: [`ASIN-${id}`],
      primaryAsin: `ASIN-${id}`,
      title,
      narrators: [],
      isGraphicAudio: false,
      isUnabridged: true,
      isUsaRegion: true,
      releaseDate: null,
      minutes: 60,
      partCount: 1,
      coverUrl: null,
      libraryItemId: `lib-${id}`,
    },
    editions: [],
  };
}

describe('POST /api/sync latest-timestamp-wins reconciliation (SQLite + app.inject)', () => {
  const apps: FastifyInstance[] = [];

  afterEach(async () => {
    while (apps.length > 0) {
      await apps.pop()?.close();
    }
  });

  it('rejects unauthenticated requests', async () => {
    const config = makeTestConfig();
    const db = openDatabase(':memory:');
    const app = await buildApp({ config, db });
    apps.push(app);

    const res = await app.inject({
      method: 'POST',
      url: '/api/sync',
      payload: {},
    });
    expect(res.statusCode).toBe(401);
  });

  it('rejects malformed sync snapshots before changing any collection', async () => {
    const config = makeTestConfig();
    const db = openDatabase(':memory:');
    const app = await buildApp({ config, db });
    apps.push(app);
    const headers = { cookie: authCookie(config) };
    const prefs = new PreferencesStore(db);
    const queue = new QueueStore(db);
    const saved = new SavedStore(db);
    const book = makeBook('book', 'Current');
    const current = queue.append('user-1', book);
    const preferences = { ...prefs.get('user-1'), defaultSpeed: 2, updatedAt: 200 };
    const replacement = { items: [], overridden: true, updatedAt: current.updatedAt + 100 };
    const invalid = { ...book, editions: null };
    for (const payload of [
      { preferences: { ...preferences, defaultSpeed: 0 } },
      { preferences, queue: { ...replacement, items: [{ ...current.items[0], book: invalid }] } },
      { preferences, queue: replacement, saved: { items: [{
        id: book.id, book: invalid, savedAt: 50, updatedAt: 100, isBookmarked: true, unstartedGrab: null,
      }] } },
      { preferences, queue: replacement, saved: { items: [], deleted: {} } },
    ]) {
      expect((await app.inject({ method: 'POST', url: '/api/sync', headers, payload })).statusCode).toBe(400);
      expect(prefs.get('user-1').updatedAt).toBe(0);
      expect(queue.getState('user-1')).toEqual(current);
      expect(saved.list('user-1')).toEqual([]);
    }
  });

  it('deletes the exact Saved and Play Queue ID including literal percent escapes', async () => {
    const config = makeTestConfig();
    const db = openDatabase(':memory:');
    const app = await buildApp({ config, db });
    apps.push(app);
    const headers = { cookie: authCookie(config) };
    const queue = new QueueStore(db);
    const saved = new SavedStore(db);
    for (const id of ['item%20one', 'item one']) {
      const book = makeBook(id, id);
      queue.append('user-1', book);
      saved.bookmark('user-1', book);
    }
    for (const collection of ['queue', 'saved']) {
      const url = '/api/' + collection + '/' + encodeURIComponent('item%20one');
      expect((await app.inject({ method: 'DELETE', url, headers })).statusCode).toBe(200);
    }
    expect(queue.getState('user-1').items.map(row => row.book.id)).toEqual(['item one']);
    expect(saved.list('user-1').map(row => row.id)).toEqual(['item one']);
  });

  it('keeps subsequent online edits when a device with an ahead clock resends its snapshot', async () => {
    const config = makeTestConfig();
    const app = await buildApp({ config, db: openDatabase(':memory:') });
    apps.push(app);
    const headers = { cookie: authCookie(config) };
    const book = makeBook('book', 'Queue item');
    const updatedAt = Date.now() + 30_000;
    const snapshot = {
      queue: {
        items: [{ book, edition: book.defaultEdition, source: 'manual', addedAt: updatedAt }],
        overridden: true, updatedAt,
      },
      preferences: { theme: 'light', defaultSpeed: 2, skipForwardSeconds: 30, skipBackSeconds: 15, updatedAt },
    };
    const sync = async () => (await app.inject({ method: 'POST', url: '/api/sync', headers, payload: snapshot })).json();
    expect((await sync()).queue.items).toHaveLength(1);
    expect((await app.inject({ method: 'DELETE', url: '/api/queue', headers })).statusCode).toBe(200);
    const edit = await app.inject({ method: 'PUT', url: '/api/preferences', headers, payload: { defaultSpeed: 1.5 } });
    expect(edit.statusCode).toBe(200);
    const result = await sync();
    expect(result.queue.items).toEqual([]);
    expect(result.queue.updatedAt).toBeGreaterThan(updatedAt);
    expect(result.preferences.defaultSpeed).toBe(1.5);
    expect(result.preferences.updatedAt).toBeGreaterThan(updatedAt);
  });

  it('reconciles preferences and play queue using latest-timestamp-wins', async () => {
    const config = makeTestConfig();
    const db = openDatabase(':memory:');
    const prefsStore = new PreferencesStore(db);
    const queueStore = new QueueStore(db);

    // Server has preferences at t=2000 and queue at t=1000
    prefsStore.upsert(
      'user-1',
      { theme: 'light', defaultSpeed: 1.5 },
      2000
    );
    const serverBook = makeBook('b1', 'Server Book');
    const serverQueueItem: PlayQueueItem = {
      book: serverBook,
      edition: serverBook.defaultEdition,
      addedAt: 1000,
      source: 'manual',
    };
    queueStore.replace('user-1', [serverQueueItem], true, 1000);

    const app = await buildApp({ config, db });
    apps.push(app);

    const clientPrefs: UserPreferences = {
      theme: 'dark',
      defaultSpeed: 2.0,
      skipForwardSeconds: 45,
      skipBackSeconds: 15,
      updatedAt: 1500, // older than server (2000) -> server wins
    };

    const clientBook = makeBook('b2', 'Client Book');
    const clientQueueItem: PlayQueueItem = {
      book: clientBook,
      edition: clientBook.defaultEdition,
      addedAt: 3000,
      source: 'manual',
    };

    const res = await app.inject({
      method: 'POST',
      url: '/api/sync',
      headers: { cookie: authCookie(config) },
      payload: {
        preferences: clientPrefs,
        queue: {
          items: [clientQueueItem],
          overridden: true,
          updatedAt: 3000, // newer than server (1000) -> client wins
        },
      },
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.preferences.theme).toBe('light');
    expect(body.preferences.defaultSpeed).toBe(1.5);
    expect(body.preferences.updatedAt).toBe(2000);

    expect(body.queue.items).toHaveLength(1);
    expect(body.queue.items[0].book.id).toBe('b2');
    expect(body.queue.updatedAt).toBe(3000);
  });

  it('reconciles saved books and offline unbookmark deletions by item updatedAt', async () => {
    const config = makeTestConfig();
    const db = openDatabase(':memory:');
    const savedStore = new SavedStore(db);

    const bookA = makeBook('a', 'Book A');
    const bookB = makeBook('b', 'Book B');
    // Server has Book A at t=2000 and Book B at t=1000
    savedStore.reconcileUpsert('user-1', {
      id: 'a',
      book: bookA,
      isBookmarked: true,
      unstartedGrab: null,
      savedAt: 1000,
      updatedAt: 2000,
    });
    savedStore.reconcileUpsert('user-1', {
      id: 'b',
      book: bookB,
      isBookmarked: true,
      unstartedGrab: null,
      savedAt: 1000,
      updatedAt: 1000,
    });

    const app = await buildApp({ config, db });
    apps.push(app);

    const bookC = makeBook('c', 'Book C');
    const clientBookC: SavedBook = {
      id: 'c',
      book: bookC,
      isBookmarked: true,
      unstartedGrab: null,
      savedAt: 2500,
      updatedAt: 2500,
    };

    const res = await app.inject({
      method: 'POST',
      url: '/api/sync',
      headers: { cookie: authCookie(config) },
      payload: {
        saved: {
          items: [clientBookC],
          deleted: [
            { bookId: 'a', deletedAt: 1500 }, // older than server A (2000) -> keep A
            { bookId: 'b', deletedAt: 2200 }, // newer than server B (1000) -> delete B
          ],
        },
      },
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    const ids = (body.saved as SavedBook[]).map((s) => s.id).sort();
    expect(ids).toEqual(['a', 'c']);
  });

  it('keeps a removed bookmark out of Saved when a stale snapshot arrives after restart', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'audiostream-sync-'));
    const config = { ...makeTestConfig(), dbPath: join(dir, 'sync.db') };
    const cookie = authCookie(config);
    const book = makeBook('removed', 'Removed Book');
    const snapshot: SavedBook = {
      id: book.id,
      book,
      isBookmarked: true,
      unstartedGrab: null,
      savedAt: 100,
      updatedAt: 100,
    };
    const sync = (app: FastifyInstance, saved: SyncReconcileRequest['saved']) =>
      app.inject({ method: 'POST', url: '/api/sync', headers: { cookie }, payload: { saved } });

    let app = await buildApp({ config });
    try {
      const saved = await sync(app, { items: [snapshot] });
      expect(saved.json().saved).toEqual([expect.objectContaining({ id: book.id })]);

      const removed = await sync(app, { items: [], deleted: [{ bookId: book.id, deletedAt: 200 }] });
      expect(removed.json().saved).toEqual([]);

      const stale = await sync(app, { items: [snapshot] });
      expect(stale.json().saved).toEqual([]);

      await app.close();
      app = await buildApp({ config });
      const afterRestart = await sync(app, { items: [snapshot] });
      expect(afterRestart.json().saved).toEqual([]);
    } finally {
      await app.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reconciles explicit bookmark actions independently of newer GrabJob updates', async () => {
    const config = makeTestConfig();
    const app = await buildApp({ config });
    apps.push(app);
    const book = makeBook('grab', 'Grab Book');
    const bookmark: SavedBook = {
      id: book.id,
      book,
      isBookmarked: true,
      unstartedGrab: null,
      savedAt: 100,
      updatedAt: 100,
    };
    const job: GrabJob = {
      id: 'grab-job',
      title: book.title,
      asins: book.defaultEdition.asins,
      status: 'downloading',
      progress: 20,
      message: null,
      libraryItemId: null,
    };
    const sync = async (saved: SyncReconcileRequest['saved']) => {
      const response = await app.inject({
        method: 'POST',
        url: '/api/sync',
        headers: { cookie: authCookie(config) },
        payload: { saved },
      });
      expect(response.statusCode).toBe(200);
      return response.json().saved;
    };

    await sync({ items: [bookmark] });
    expect(await sync({
      items: [{ ...bookmark, isBookmarked: false, unstartedGrab: job, updatedAt: 400 }],
    })).toEqual([expect.objectContaining({ isBookmarked: true, unstartedGrab: job })]);

    expect(await sync({ items: [], deleted: [{ bookId: book.id, deletedAt: 200 }] }))
      .toEqual([expect.objectContaining({ isBookmarked: false, unstartedGrab: job })]);

    expect(await sync({
      items: [{ ...bookmark, unstartedGrab: job, bookmarkUpdatedAt: 100, updatedAt: 500 }],
    })).toEqual([expect.objectContaining({ isBookmarked: false, unstartedGrab: job })]);

    expect(await sync({ items: [{ ...bookmark, updatedAt: 300 }] }))
      .toEqual([expect.objectContaining({ isBookmarked: true, unstartedGrab: job })]);
  });

  it('supports direct progress sync via POST /api/items/:itemId/progress for offline-started playback', async () => {
    const config = makeTestConfig();
    const db = openDatabase(':memory:');
    const updateProgress = vi.fn().mockResolvedValue(undefined);
    const abs = { updateProgress } as unknown as AbsClient;
    const app = await buildApp({ config, db, abs });
    apps.push(app);

    const res = await app.inject({
      method: 'POST',
      url: '/api/items/item-42/progress',
      headers: { cookie: authCookie(config) },
      payload: { currentTime: 450, duration: 1800, progress: 0.25 },
    });

    expect(res.statusCode).toBe(200);
    expect(updateProgress).toHaveBeenCalledWith('token-user-1', 'item-42', {
      currentTime: 450,
      duration: 1800,
      progress: 0.25,
      isFinished: false,
    });
  });
});
