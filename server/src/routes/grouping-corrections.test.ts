import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CatalogBook, GroupingBook } from '@audiostream/shared';
import { expect, it, vi } from 'vitest';
import { buildApp } from '../app.js';
import type { AbsClient, AbsRawItem } from '../clients/abs.js';
import type { SpokarrClient } from '../clients/spokarr.js';
import type { AppConfig } from '../config.js';
import { SESSION_COOKIE_NAME, sealSession } from '../lib/cookie.js';

const config: AppConfig = {
  port: 0, nodeEnv: 'test', absUrl: 'http://abs.test', absLibraryId: 'test',
  spokarrUrl: '', spokarrAdminUser: '', spokarrAdminPass: '',
  sessionSecret: 'persistent-secret-0123456789abcdef', pushbulletApiKey: '', dbPath: ':memory:',
};

function headers(id: string, type = 'user') {
  const session = sealSession({
    absServer: config.absUrl, absToken: id,
    user: { id, type, username: id },
  }, config.sessionSecret);
  return { cookie: `${SESSION_COOKIE_NAME}=${session}` };
}

it('combines and separates explicit recordings across restarts and listeners without changing Saved or progress', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'audiostream-grouping-'));
  const installation = { ...config, dbPath: join(directory, 'audiostream.db') };
  const library: AbsRawItem[] = [
    { id: 'first-copy', media: { metadata: { title: 'North River', authorName: 'Writer', language: 'English' } } },
    { id: 'second-copy', media: { metadata: { title: 'The Northern River', authorName: 'Writer', language: 'English' } } },
  ];
  const advance = vi.fn();
  const abs = {
    searchLibrary: vi.fn(async (token: string) => token === 'owner' ? library : library.filter((item) => item.id === token)),
    sessionIsAdmin: vi.fn().mockResolvedValue(true),
    updateProgress: advance,
    getItem: vi.fn(async (token: string, id: string) => token === id ? { id, progress: { currentTime: id === 'first-copy' ? 123 : 456 } } : null),
  } as unknown as AbsClient;
  const spokarr = { search: vi.fn().mockResolvedValue([
    { asin: 'B000RIVER1', title: 'North River', authors: ['Writer'], language: 'English' },
    { asin: 'B000RIVER2', title: 'North River', authors: ['Writer'], language: 'Spanish' },
    { asin: 'B000RIVER3', title: 'North River', subtitle: 'Volume 2', authors: ['Writer'], language: 'English' },
    { asin: 'B000RIVER4', title: 'North River', status: { state: 'available', absId: 'first-copy' }, authors: ['Other Writer'] },
  ]) } as unknown as SpokarrClient;
  const start = () => buildApp({ abs, spokarr, config: installation });
  let app = await start();
  const owner = headers('owner', 'admin');
  const url = '/api/owner/grouping';
  const ownerSearch = async () => (await app.inject({ url: `${url}?q=River`, headers: owner })).json<{ items: GroupingBook[] }>().items;
  const search = async (id: string) => (await app.inject({ url: '/api/search?q=River', headers: headers(id) })).json<{ items: CatalogBook[] }>().items;
  const saved = async (id: string) => (await app.inject({ url: '/api/saved', headers: headers(id) })).json().items;
  const ids = ['first-copy', 'second-copy'];
  try {
    const originals = await Promise.all(ids.map(async (id) => {
      const book = (await search(id)).find(({ libraryItemId }) => libraryItemId === id)!;
      expect((await app.inject({ method: 'POST', url: '/api/saved', headers: headers(id), payload: { book } })).statusCode).toBe(200);
      return await saved(id);
    }));
    expect((await app.inject({ url: `${url}?q=River`, headers: headers('first-copy') })).statusCode).toBe(401);
    const initial = await ownerSearch();
    const first = initial.find((book) => book.recordings.some((item) => item.edition.libraryItemId === 'first-copy'))!;
    const second = initial.find((book) => book.recordings.some((item) => item.edition.libraryItemId === 'second-copy'))!;
    const members = [first, second].map((book) => book.recordings.flatMap(({ keys }) => keys));
    const combine = { operation: 'combine', left: members[0], right: members[1] };
    expect((await app.inject({ method: 'POST', url, headers: headers('first-copy'), payload: combine })).statusCode).toBe(401);
    expect((await app.inject({ method: 'POST', url, headers: owner, payload: combine })).statusCode).toBe(200);

    await app.close();
    library[1].media!.metadata!.title = 'River of the North';
    app = await start();
    const combined = (await ownerSearch()).find((book) => book.recordings.some((item) => item.edition.libraryItemId === 'second-copy'))!;
    expect(combined.recordings.map(({ edition }) => edition.libraryItemId)).toEqual(expect.arrayContaining(['first-copy', 'second-copy']));
    const secondListener = await search('second-copy');
    expect(secondListener.find(({ libraryItemId }) => libraryItemId === 'second-copy')?.editions.map(({ primaryAsin }) => primaryAsin))
      .toEqual(expect.arrayContaining(['B000RIVER1', 'second-copy']));
    expect(secondListener.flatMap(({ editions }) => editions).some(({ libraryItemId }) => libraryItemId === 'first-copy')).toBe(false);
    expect(secondListener.filter((book) => book.editions.some(({ primaryAsin }) => ['B000RIVER2', 'B000RIVER3', 'B000RIVER4'].includes(primaryAsin)))).toHaveLength(3);

    const detached = combined.recordings.find(({ edition }) => edition.primaryAsin === 'B000RIVER1')!;
    expect((await app.inject({ method: 'POST', url, headers: owner, payload: {
      operation: 'separate', left: detached.keys, right: combined.recordings.filter(({ keys }) => keys !== detached.keys).flatMap(({ keys }) => keys),
    } })).statusCode).toBe(200);
    expect((await search('first-copy')).find(({ libraryItemId }) => libraryItemId === 'first-copy')?.editions ?? [])
      .not.toContainEqual(expect.objectContaining({ primaryAsin: 'B000RIVER1' }));
    expect((await search('first-copy')).some(({ editions }) => editions.some(({ primaryAsin }) => primaryAsin === 'B000RIVER1'))).toBe(true);
    expect(await Promise.all(ids.map(saved))).toEqual(originals);
    for (const [index, id] of ids.entries()) {
      const read = await app.inject({ url: `/api/items/${id}`, headers: headers(id) });
      expect(read.json().item.progress.currentTime).toBe(index === 0 ? 123 : 456);
    }
    expect(advance).not.toHaveBeenCalled();
  } finally {
    await app.close();
    await rm(directory, { recursive: true, force: true });
  }
});

it('applies explicit recording corrections to Browse and Home shelves without moving unrelated cards', async () => {
  const recordings = [
    { asin: 'B000RIVER1', title: 'North River', authors: ['Writer'] },
    { asin: 'B000RIVER3', title: 'River of Ice', authors: ['Another Writer'] },
    { asin: 'B000RIVER2', title: 'The Northern River', authors: ['Writer'] },
  ];
  const spokarr = {
    search: async () => recordings,
    discover: async () => [{ id: 'shelf', title: 'Shelf', items: recordings }],
  } as unknown as SpokarrClient;
  const abs = {
    sessionIsAdmin: async () => true,
    searchLibrary: async () => [],
    getLibraryItems: async () => [],
    getMeProgress: async () => new Map(),
    getHomeShelves: async () => ({ continueListening: [], progress: new Map() }),
  } as unknown as AbsClient;
  const app = await buildApp({ abs, spokarr, config });
  const owner = headers('owner', 'admin');
  const listener = headers('listener');
  const shelf = async (url: string) => {
    const response = await app.inject({ url, headers: listener });
    expect(response.statusCode).toBe(200);
    const payload = response.json();
    return (payload.sections?.[0]?.items ?? payload.discoverRows?.[0]?.items ?? payload.items) as CatalogBook[];
  };
  const recordingIds = (book: CatalogBook) => book.editions.map(({ primaryAsin }) => primaryAsin).sort();
  const urls = ['/api/browse', '/api/home', '/api/browse/categories/fantasy'];
  try {
    for (const url of urls) {
      expect((await shelf(url)).map(recordingIds)).toEqual(recordings.map(({ asin }) => [asin]));
    }
    const preview = (await app.inject({ url: '/api/owner/grouping?q=River', headers: owner })).json<{ items: GroupingBook[] }>().items;
    const keys = (asin: string) => preview.flatMap(({ recordings }) => recordings)
      .find(({ edition }) => edition.primaryAsin === asin)!.keys;
    const response = await app.inject({
      method: 'POST', url: '/api/owner/grouping', headers: owner,
      payload: { operation: 'combine', left: keys('B000RIVER1'), right: keys('B000RIVER2') },
    });
    expect(response.statusCode).toBe(200);
    for (const url of urls) {
      expect((await shelf(url)).map(recordingIds)).toEqual([
        ['B000RIVER1', 'B000RIVER2'], ['B000RIVER3'],
      ]);
    }
  } finally {
    await app.close();
  }
});
