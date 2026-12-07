import { expect, it, vi } from 'vitest';
import { buildApp } from '../app.js';
import type { AbsClient } from '../clients/abs.js';
import type { SpokarrClient } from '../clients/spokarr.js';
import type { AppConfig } from '../config.js';
import { SESSION_COOKIE_NAME, sealSession } from '../lib/cookie.js';

const config: AppConfig = {
  port: 0, nodeEnv: 'test', absUrl: 'http://abs.test', absLibraryId: 'lib-1',
  spokarrUrl: '', spokarrAdminUser: '', spokarrAdminPass: '', pushbulletApiKey: '',
  sessionSecret: 'test-secret-0123456789abcdef0123456789abcdef',
  dbPath: ':memory:',
};
const headers = { cookie: `${SESSION_COOKIE_NAME}=${sealSession({
  absToken: 'listener-token', user: { id: 'test-owner', username: 'alice', type: 'admin' },
}, config.sessionSecret)}` };

it('enriches a verified work, excludes print-only results, and keeps the API key private', async () => {
  const title = 'Project Hail Mary';
  const startPlayback = vi.fn(async () => ({ sessionId: 'owned-session', tracks: [] }));
  const upstream = vi.fn(async (input: URL) => {
    expect(input.origin + input.pathname).toBe('https://www.googleapis.com/books/v1/volumes');
    expect(input.searchParams.get('q')).toContain('intitle:');
    expect(input.searchParams.get('key')).toBe('fixture-key');
    return Response.json({ items: [
      { id: 'different', volumeInfo: { title, authors: ['Someone Else'], description: 'Wrong work', printType: 'BOOK' } },
      { id: 'unrelated', volumeInfo: { title: 'Print Only', authors: ['Andy Weir'], description: 'No recording', printType: 'BOOK' } },
      { id: 'matched', volumeInfo: { title, authors: ['Andy Weir'], description: 'A science fiction story.', printType: 'BOOK' } },
    ] }, { headers: { 'Cache-Control': 'private, max-age=60' } });
  });
  vi.stubGlobal('fetch', upstream);
  const app = await buildApp({
    config,
    abs: {
      sessionIsAdmin: async () => true,
      searchLibrary: async (_: string, q: string) => q === title
        ? [{ id: 'owned', media: { metadata: { title, authorName: 'Andy Weir' } } }]
        : [],
      startPlayback,
    } as unknown as AbsClient,
    spokarr: { search: async () => [] } as unknown as SpokarrClient,
  });
  const search = (query: string, suffix = '') =>
    app.inject({ url: `/api/search?q=${encodeURIComponent(query)}${suffix}`, headers });

  try {
    const saved = await app.inject({
      method: 'PATCH', url: '/api/owner/configuration', headers, payload: { googleBooksApiKey: 'fixture-key' },
    });
    expect(saved.statusCode).toBe(200);
    expect(saved.json().secretsConfigured.googleBooksApiKey).toBe(true);
    expect(saved.body).not.toContain('fixture-key');

    const preview = (await search(title, '&scope=library')).json();
    expect(preview.items[0].defaultEdition.libraryItemId).toBe('owned');
    expect((await search('Print Only')).json().items).toEqual([]);
    expect(upstream).not.toHaveBeenCalled();

    const results = (await search(title)).json();
    expect(results.items).toEqual(preview.items);
    expect(results.googleBooks).toEqual({
      [preview.items[0].id]: { volumeId: 'matched', description: 'A science fiction story.' },
    });
    expect((await search(title)).json()).toEqual(results);
    expect(upstream).toHaveBeenCalledTimes(1);

    const playback = await app.inject({ method: 'POST', url: '/api/player/owned/play', headers });
    expect(playback.json().session.sessionId).toBe('owned-session');
    expect(startPlayback).toHaveBeenCalledWith('listener-token', 'owned', undefined);
  } finally {
    await app.close();
    vi.unstubAllGlobals();
  }
});
