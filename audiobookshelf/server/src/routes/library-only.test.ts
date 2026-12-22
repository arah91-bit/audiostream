import { afterEach, expect, it, vi } from 'vitest';
import { buildApp } from '../app.js';
import type { AppConfig } from '../config.js';
import { openDatabase } from '../db/sqlite.js';
import { SESSION_COOKIE_NAME, sealSession } from '../lib/cookie.js';

const config: AppConfig = {
  port: 0,
  nodeEnv: 'test',
  absUrl: 'http://abs.test',
  absLibraryId: 'library',
  spokarrUrl: '',
  spokarrAdminUser: '',
  spokarrAdminPass: '',
  sessionSecret: 'persistent-secret-0123456789abcdef',
  pushbulletApiKey: '',
  dbPath: ':memory:',
};

const listener = { id: 'listener', username: 'alice', type: 'user' };
const libraryItemId = 'doctorow-library-item';
const query = "The Reverse Centaur's Guide to Life After AI";
const metadata = { title: 'The Reverse Centaur’s Guide to Life After AI', authorName: 'Cory Doctorow' };

afterEach(() => vi.restoreAllMocks());

it('signs in with Audiobookshelf and plays a title-only result without optional sources', async () => {
  const upstream = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname === '/login') {
      return Response.json({ user: { ...listener, accessToken: 'listener-token' } });
    }
    if (new Headers(init?.headers).get('authorization') !== 'Bearer listener-token') {
      return new Response(null, { status: 401 });
    }
    if (url.pathname === '/api/libraries/library/search' && url.searchParams.get('q') === query) {
      return Response.json({ book: [] });
    }
    if (url.pathname === '/api/libraries/library/items') {
      return Response.json({
        results: [
          { id: 'unrelated', media: { metadata: { title: 'Little Brother', authorName: 'Cory Doctorow' } } },
          { id: libraryItemId, media: { metadata, duration: 3600 } },
        ],
        total: 2,
      });
    }
    if (url.pathname === `/api/items/${libraryItemId}/play` && init?.method === 'POST') {
      return Response.json({
        id: 'doctorow-playback',
        libraryItemId,
        mediaMetadata: metadata,
        duration: 3600,
        currentTime: 120,
        audioTracks: [{ index: 1, ino: '42', startOffset: 0, duration: 3600, mimeType: 'audio/mp4' }],
      });
    }
    if (url.pathname === `/api/items/${libraryItemId}/file/42`) {
      return new Response('audio bytes', { headers: { 'content-type': 'audio/mp4' } });
    }
    return new Response(null, { status: 404 });
  });

  const app = await buildApp({ config });
  try {
    const login = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { username: 'alice', password: 'secret' },
    });
    expect(login.json()).toEqual({ user: listener });
    const cookie = String(login.headers['set-cookie']).split(';')[0];

    const result = await app.inject({ url: '/api/search', query: { q: query }, headers: { cookie } });
    expect(result.statusCode).toBe(200);
    expect(result.json().items).toMatchObject([
      { title: metadata.title, libraryItemId, defaultEdition: { asins: [], libraryItemId } },
    ]);

    const playback = await app.inject({
      method: 'POST',
      url: `/api/player/${result.json().items[0].libraryItemId}/play`,
      headers: { cookie },
    });
    expect(playback.statusCode).toBe(200);
    expect(playback.json().session).toMatchObject({
      sessionId: 'doctorow-playback',
      libraryItemId,
      currentTime: 120,
      tracks: [{ streamUrl: `/api/player/stream/${libraryItemId}/42` }],
    });
    const audio = await app.inject({ url: playback.json().session.tracks[0].streamUrl, headers: { cookie } });
    expect(audio.statusCode).toBe(200);
    expect(audio.headers['content-type']).toBe('audio/mp4');
    expect(audio.body).toBe('audio bytes');
    expect(upstream.mock.calls.every(([input]) => new URL(String(input)).origin === config.absUrl)).toBe(true);
  } finally {
    await app.close();
  }
});

it('keeps a legacy Saved entry playable and exposes the same edition identity in search', async () => {
  const bookId = `abs::${libraryItemId}`;
  const legacyBook = {
    id: bookId,
    title: metadata.title,
    authors: [metadata.authorName],
    inLibrary: true,
    libraryItemId,
    defaultEdition: { asins: [], primaryAsin: libraryItemId, libraryItemId },
    editions: [],
  };
  const db = openDatabase(':memory:');
  db.prepare(`
    INSERT INTO saved_books (user_id, book_id, book_json, is_bookmarked, saved_at, updated_at)
    VALUES (?, ?, ?, 1, 1, 1)
  `).run(listener.id, bookId, JSON.stringify(legacyBook));

  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const { pathname } = new URL(String(input));
    if (pathname === '/api/libraries/library/search') {
      return Response.json({ book: [{ libraryItem: {
        id: libraryItemId,
        media: { metadata: { ...metadata, asin: 'B012345678' } },
      } }] });
    }
    if (pathname === `/api/items/${libraryItemId}/play`) {
      return Response.json({ id: 'doctorow-playback', libraryItemId });
    }
    return new Response(null, { status: 404 });
  });
  const session = sealSession(
    { absToken: 'listener-token', absServer: config.absUrl, user: listener },
    config.sessionSecret,
  );
  const headers = { cookie: `${SESSION_COOKIE_NAME}=${session}` };

  const app = await buildApp({ config, db });
  try {
    const saved = await app.inject({ url: '/api/saved', headers });
    expect(saved.statusCode).toBe(200);
    expect(saved.json().items).toMatchObject([{
      id: bookId,
      isBookmarked: true,
      book: {
        id: bookId,
        defaultEdition: { id: `edition::abs::${libraryItemId}`, primaryAsin: libraryItemId, libraryItemId },
      },
    }]);
    const result = await app.inject({ url: '/api/search', query: { q: query }, headers });
    expect(result.json().items).toMatchObject([{
      id: bookId,
      defaultEdition: { id: `edition::abs::${libraryItemId}`, asins: ['B012345678'], libraryItemId },
    }]);
    const savedItem = saved.json().items[0];
    const playback = await app.inject({
      method: 'POST',
      url: `/api/player/${savedItem.book.defaultEdition.libraryItemId}/play`,
      headers,
    });
    expect(playback.statusCode).toBe(200);
    expect(playback.json().session).toMatchObject({ sessionId: 'doctorow-playback', libraryItemId });
  } finally {
    await app.close();
  }
});
