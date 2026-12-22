import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { AudioStreamBackup, CatalogBook } from '@audiostream/shared';
import { buildApp } from '../app.js';
import type { AppConfig } from '../config.js';
import { NotesStore } from '../db/notes-store.js';
import { PreferencesStore } from '../db/preferences-store.js';
import { QueueStore } from '../db/queue-store.js';
import { RatingsStore } from '../db/ratings-store.js';
import { SavedStore } from '../db/saved-store.js';
import { SeriesNotesStore } from '../db/series-notes-store.js';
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

function authCookie(config: AppConfig, userId = 'user-1', username = 'alice'): string {
  const sealed = sealSession(
    {
      absServer: config.absUrl, absToken: `token-${userId}`,
      user: { id: userId, username, type: 'user' },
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
    authors: ['Brandon Sanderson'],
    series: [{ title: 'Mistborn', seq: '1' }],
    summary: null,
    coverUrl: null,
    inLibrary: true,
    libraryItemId: `lib-${id}`,
    defaultEdition: {
      asins: [`ASIN-${id}`],
      primaryAsin: `ASIN-${id}`,
      title,
      narrators: ['Michael Kramer'],
      isGraphicAudio: false,
      isUnabridged: true,
      isUsaRegion: true,
      releaseDate: '2006-07-17',
      minutes: 1440,
      partCount: 1,
      coverUrl: null,
      libraryItemId: `lib-${id}`,
    },
    editions: [],
  };
}

describe('versioned JSON backup export/import routes (SQLite + app.inject)', () => {
  const apps: FastifyInstance[] = [];

  afterEach(async () => {
    while (apps.length > 0) {
      await apps.pop()?.close();
    }
  });

  it('rejects unauthenticated requests and exports all user data in versioned JSON', async () => {
    const config = makeTestConfig();
    const db = openDatabase(':memory:');
    new PreferencesStore(db).upsert('alice', {
      theme: 'light',
      defaultSpeed: 1.5,
      playerToolbarActions: ['speed', 'bookmarks', 'sleep'],
    }, 1000);
    const savedBook = makeBook('book-1', 'Mistborn');
    new SavedStore(db).bookmark('alice', savedBook, 1100);
    const queuedBook = makeBook('book-2', 'The Well of Ascension');
    new QueueStore(db).replace('alice', [{
      book: queuedBook,
      edition: queuedBook.defaultEdition,
      addedAt: 1200,
      source: 'series',
    }], true, 1200);
    new RatingsStore(db).set('alice', 'book-1', 5, 1300);
    const bookNote = new NotesStore(db).save('alice', 'book-1', 'Personal note', 1350);
    new SeriesNotesStore(db).create('alice', {
      seriesName: 'Mistborn',
      name: 'Vin',
      role: 'Mistborn',
      notes: 'Street urchin turned hero.',
    }, 1400);

    const app = await buildApp({ config, db });
    apps.push(app);

    const unauth = await app.inject({ method: 'GET', url: '/api/backup' });
    expect(unauth.statusCode).toBe(401);

    const res = await app.inject({
      method: 'GET',
      url: '/api/backup',
      headers: { cookie: authCookie(config, 'alice') },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as AudioStreamBackup;
    expect(body.version).toBe(1);
    expect(Date.parse(body.exportedAt)).not.toBeNaN();
    expect(body.preferences).toMatchObject({
      theme: 'light',
      defaultSpeed: 1.5,
      playerToolbarActions: ['speed', 'bookmarks', 'sleep'],
    });
    expect(body.saved).toHaveLength(1);
    expect(body.saved[0].id).toBe('book-1');
    expect(body.queue.items).toHaveLength(1);
    expect(body.queue.items[0].book.id).toBe('book-2');
    expect(body.ratings).toEqual([{ bookId: 'book-1', rating: 5, updatedAt: 1300 }]);
    expect(body.notes).toHaveLength(1);
    expect(body.bookNotes).toEqual([bookNote]);
    expect(body.notes[0].name).toBe('Vin');
  });

  it('validates schema on import without corrupting existing data and restores valid backups', async () => {
    const config = makeTestConfig();
    const db = openDatabase(':memory:');
    new RatingsStore(db).set('alice', 'existing-book', 4, 500);
    new RatingsStore(db).set('bob', 'bob-book', 3, 500);
    const notesStore = new NotesStore(db);
    const existingNote = notesStore.save('alice', 'existing-book', 'Current note', 500);
    const otherUserNote = notesStore.save('bob', 'bob-book', 'Private note', 500);

    const app = await buildApp({ config, db });
    apps.push(app);
    const aliceHeaders = { cookie: authCookie(config, 'alice') };
    const bobHeaders = { cookie: authCookie(config, 'bob', 'bob') };

    const book = makeBook('imported-1', 'The Way of Kings');
    const validBackup: AudioStreamBackup = {
      version: 1,
      exportedAt: '2026-01-01T00:00:00.000Z',
      preferences: {
        theme: 'system',
        defaultSpeed: 1.75,
        skipForwardSeconds: 45,
        skipBackSeconds: 10,
        autoFinishNearEnd: false,
        playerToolbarActions: ['sleep', 'speed', 'chapters'],
        updatedAt: 2000,
      },
      saved: [
        {
          id: book.id,
          book,
          isBookmarked: true,
          unstartedGrab: null,
          savedAt: 2000,
          updatedAt: 2000,
        },
      ],
      queue: {
        items: [
          {
            book,
            edition: book.defaultEdition,
            addedAt: 2000,
            source: 'manual',
          },
        ],
        overridden: true,
        updatedAt: 2000,
      },
      ratings: [{ bookId: book.id, rating: 5, updatedAt: 2000 }],
      notes: [
        {
          id: 'note-1',
          seriesKey: 'the stormlight archive',
          seriesName: 'The Stormlight Archive',
          name: 'Dalinar Kholin',
          role: 'Highprince',
          notes: 'Blackthorn.',
          createdAt: 2000,
          updatedAt: 2000,
        },
      ],
    };

    const invalidPayloads: Record<string, unknown>[] = [
      { ...validBackup, version: 2 },
      { ...validBackup, preferences: { ...validBackup.preferences, theme: 'sepia' } },
      { ...validBackup, bookNotes: [{ bookId: 'b1', text: false, updatedAt: 100 }] },
      { ...validBackup, ratings: [{ bookId: 'b1', rating: 9, updatedAt: 100 }] },
      { ...validBackup, notes: [{ id: 'n1', seriesName: '', name: 'Kal', notes: '', createdAt: 1, updatedAt: 1 }] },
      { ...validBackup, saved: [{ id: 'bad', book: { id: '' }, isBookmarked: true, unstartedGrab: null, savedAt: 1, updatedAt: 1 }] },
    ];

    for (const bad of invalidPayloads) {
      const badRes = await app.inject({
        method: 'POST',
        url: '/api/backup/import',
        headers: aliceHeaders,
        payload: bad,
      });
      expect(badRes.statusCode).toBe(400);
    }

    // Existing rating untouched after rejected imports
    const beforeValid = await app.inject({ method: 'GET', url: '/api/ratings', headers: aliceHeaders });
    expect(beforeValid.json().ratings).toEqual([{ bookId: 'existing-book', rating: 4, updatedAt: 500 }]);

    expect(notesStore.list('alice')).toEqual([existingNote]);

    // A portable backup must never authorize access to another listener's server-side job.
    const forged = await app.inject({
      method: 'POST', url: '/api/backup/import', headers: aliceHeaders,
      payload: { ...validBackup, saved: [{
        ...validBackup.saved[0],
        unstartedGrab: { id: 'series-forged', seriesGrabId: 'series-forged', seriesGrabOrder: 1, status: 'queued' },
      }] },
    });
    expect(forged.statusCode).toBe(200);
    expect(new SavedStore(db).getByJobId('alice', 'series-forged')).toBeNull();

    // Older backups preserve existing BookNotes
    const importRes = await app.inject({
      method: 'POST',
      url: '/api/backup/import',
      headers: aliceHeaders,
      payload: validBackup,
    });
    expect(importRes.statusCode).toBe(200);
    expect(importRes.json()).toMatchObject({
      ok: true,
      preferences: {
        theme: 'system',
        defaultSpeed: 1.75,
        playerToolbarActions: ['sleep', 'speed', 'chapters'],
      },
    });

    expect(notesStore.list('alice')).toEqual([existingNote]);

    const bookNotes = [{ bookId: book.id, text: 'Imported note', updatedAt: 2000 }];
    const withBookNotes = await app.inject({
      method: 'POST',
      url: '/api/backup/import',
      headers: aliceHeaders,
      payload: { ...validBackup, bookNotes },
    });
    expect(withBookNotes.statusCode).toBe(200);
    const { importedAt } = withBookNotes.json();
    const importedNote = { ...bookNotes[0], updatedAt: importedAt };
    expect(withBookNotes.json().bookNotes).toEqual([importedNote]);
    const staleWrite = await app.inject({
      method: 'POST',
      url: '/api/sync',
      headers: aliceHeaders,
      payload: { bookNotes: [{ bookId: book.id, text: 'Offline edit before import', updatedAt: importedAt - 1 }] },
    });
    expect(staleWrite.json().bookNotes).toEqual([importedNote]);
    expect(notesStore.list('bob')).toEqual([otherUserNote]);

    const exportedAfter = await app.inject({ method: 'GET', url: '/api/backup', headers: aliceHeaders });
    expect(exportedAfter.json().ratings).toEqual([{ bookId: book.id, rating: 5, updatedAt: 2000 }]);
    expect(exportedAfter.json().bookNotes).toEqual([importedNote]);
    expect(exportedAfter.json().notes[0].name).toBe('Dalinar Kholin');
    expect(exportedAfter.json().saved[0].id).toBe(book.id);
    expect(exportedAfter.json().queue.items[0].book.id).toBe(book.id);

    // Bob's data untouched
    const bobRatings = await app.inject({ method: 'GET', url: '/api/ratings', headers: bobHeaders });
    expect(bobRatings.json().ratings).toEqual([{ bookId: 'bob-book', rating: 3, updatedAt: 500 }]);
  });
});
