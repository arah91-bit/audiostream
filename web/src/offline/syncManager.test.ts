import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  enqueueOfflineMutation,
  readOfflineMutations,
  readOfflineSnapshot,
  rememberBookNotes,
} from './offlineStore';
import { flushOfflineSync, offlineSyncRetryDelay } from './syncManager';

const userId = 'progress-test';
const preferences = {
  theme: 'dark' as const,
  defaultSpeed: 1,
  skipForwardSeconds: 30,
  skipBackSeconds: 15,
  updatedAt: 0,
};
const queue = { items: [], overridden: false, updatedAt: 0 };

function enqueue(libraryItemId: string, currentTime: number, timestamp = 100) {
  enqueueOfflineMutation(userId, {
    id: `prog-${libraryItemId}`,
    type: 'playback_progress',
    libraryItemId,
    sessionId: `offline-${libraryItemId}`,
    currentTime,
    timeListened: 25,
    duration: 3600,
    timestamp,
  });
}

function syncResponse() {
  return Response.json({ preferences, queue, saved: [], syncedAt: 250 });
}

describe('offline playback progress sync', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
  });

  it('backs off after failures and caps the delay at five minutes', () => {
    expect(Array.from({ length: 10 }, (_, attempt) => offlineSyncRetryDelay(attempt))).toEqual([
      250, 5000, 10000, 20000, 40000, 80000, 160000, 300000, 300000, 300000,
    ]);
  });

  it('retains a newer local BookNote edit while acknowledging the in-flight edit', async () => {
    enqueueOfflineMutation(userId, {
      id: 'book_note:book-1', type: 'book_note', bookId: 'book-1', text: 'Offline edit', timestamp: 100,
    });
    rememberBookNotes(userId, [{ bookId: 'book-2', text: 'Previously read note', updatedAt: 50 }]);

    const fetch = vi.spyOn(globalThis, 'fetch')
      .mockImplementationOnce(async (_url, init) => {
        expect(JSON.parse(String(init?.body)).bookNotes).toEqual([
          { bookId: 'book-1', text: 'Offline edit', updatedAt: 100 },
        ]);
        enqueueOfflineMutation(userId, {
          id: 'book_note:book-1', type: 'book_note', bookId: 'book-1', text: null, timestamp: 120,
        });
        return Response.json({
          preferences, queue, saved: [], syncedAt: 110,
          bookNotes: [{ bookId: 'book-1', text: 'Offline edit', updatedAt: 100 }],
        });
      })
      .mockImplementationOnce(async (_url, init) => {
        expect(JSON.parse(String(init?.body)).bookNotes).toEqual([
          { bookId: 'book-1', text: null, updatedAt: 120 },
        ]);
        return Response.json({
          preferences, queue, saved: [], syncedAt: 130,
          bookNotes: [{ bookId: 'book-1', text: null, updatedAt: 120 }],
        });
      });

    await flushOfflineSync({ userId, preferences, queue, saved: [] });
    expect(readOfflineMutations(userId)).toEqual([
      expect.objectContaining({ type: 'book_note', bookId: 'book-1', text: null, timestamp: 120 }),
    ]);
    await flushOfflineSync({ userId, preferences, queue, saved: [] });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(readOfflineMutations(userId)).toEqual([]);
    expect(readOfflineSnapshot(userId).bookNotes).toEqual([
      { bookId: 'book-2', text: 'Previously read note', updatedAt: 50 },
    ]);
  });

  it('batches local winners and leaves the newer remote winner untouched', async () => {
    enqueue('ahead-local', 150);
    enqueue('ahead-remote', 150);
    enqueue('new-book', 200);
    let writes: unknown;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      if (url === '/api/items/ahead-local/progress') {
        return Response.json({ progress: { currentTime: 80, lastUpdate: 200 } });
      }
      if (url === '/api/items/ahead-remote/progress') {
        return Response.json({ progress: { currentTime: 220, lastUpdate: 200 } });
      }
      if (url === '/api/items/new-book/progress') {
        return Response.json({ progress: null });
      }
      if (url === '/api/progress/batch') {
        writes = JSON.parse(String(init?.body));
        return Response.json({ updatedItemIds: ['ahead-local', 'new-book'] });
      }
      if (url === '/api/sync') return syncResponse();
      throw new Error(`Unexpected request: ${url}`);
    });

    await flushOfflineSync({ userId, preferences, queue, saved: [] });
    expect(writes).toEqual({ items: [
      { libraryItemId: 'ahead-local', currentTime: 150, duration: 3600, isFinished: false },
      { libraryItemId: 'new-book', currentTime: 200, duration: 3600, isFinished: false },
    ] });
    expect(readOfflineMutations(userId)).toEqual([]);
  });

  it('closes a queued PlaybackSession without applying its stale position when remote wins', async () => {
    enqueueOfflineMutation(userId, {
      id: 'prog-item-1',
      type: 'playback_progress',
      libraryItemId: 'item-1',
      sessionId: 'live-session',
      currentTime: 150,
      timeListened: 25,
      duration: 3600,
      closeSession: true,
      timestamp: 100,
    });
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      if (url === '/api/sync') return syncResponse();
      if (url === '/api/player/session/live-session/close') return Response.json({ ok: true });
      return Response.json({ progress: { currentTime: 250, lastUpdate: 200 } });
    });

    await flushOfflineSync({ userId, preferences, queue, saved: [] });
    const close = fetch.mock.calls.find(([url]) => url === '/api/player/session/live-session/close');
    expect(JSON.parse(String(close?.[1]?.body))).toEqual({ preserveProgress: true });
    expect(readOfflineMutations(userId)).toEqual([]);
  });

  it('keeps a queued update when the upstream position check fails', async () => {
    enqueue('unreachable', 150);
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      expect(init?.method).toBe(url === '/api/sync' ? 'POST' : undefined);
      return url === '/api/sync' ? syncResponse() : Response.json({}, { status: 502 });
    });
    await flushOfflineSync({ userId, preferences, queue, saved: [] });
    expect(fetch.mock.calls.map(([url]) => url)).toEqual(['/api/items/unreachable/progress', '/api/sync']);
    expect(readOfflineMutations(userId)).toMatchObject([{ libraryItemId: 'unreachable', currentTime: 150 }]);
  });

  it('keeps a newer local update added while an earlier write was in flight', async () => {
    enqueue('new-book', 150);
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      if (url === '/api/sync') return syncResponse();
      if (init?.method === 'POST') {
        enqueue('new-book', 175, 250);
        return Response.json({ ok: true });
      }
      return Response.json({ progress: null });
    });

    await flushOfflineSync({ userId, preferences, queue, saved: [] });
    expect(readOfflineMutations(userId)).toMatchObject([{ libraryItemId: 'new-book', currentTime: 175 }]);
  });

  it('syncs progress queued during an earlier write even when the server timestamps that write later', async () => {
    enqueue('new-book', 150);
    let remote: { currentTime: number; lastUpdate: number; isFinished: boolean } | null = null;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      if (url === '/api/sync') return syncResponse();
      if (init?.method === 'POST') {
        const { currentTime } = JSON.parse(String(init.body));
        if (currentTime === 150) enqueue('new-book', 175, 250);
        remote = { currentTime, lastUpdate: 300, isFinished: false };
        return Response.json({ ok: true });
      }
      return Response.json({ progress: remote });
    });

    const params = { userId, preferences, queue, saved: [] };
    await flushOfflineSync(params);
    await flushOfflineSync(params);
    expect(remote).toMatchObject({ currentTime: 175 });
    expect(readOfflineMutations(userId)).toEqual([]);
  });

  it('reconciles queued per-book speed overrides during offline sync and saves snapshot', async () => {
    enqueueOfflineMutation(userId, {
      id: 'spd-1',
      type: 'book_speed',
      libraryItemId: 'item-1',
      speed: 1.2,
      timestamp: 100,
    });
    enqueueOfflineMutation(userId, {
      id: 'spd-2',
      type: 'book_speed',
      libraryItemId: 'item-1',
      speed: 1.35,
      timestamp: 200,
    });

    let capturedBody: unknown = null;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      if (url === '/api/sync') {
        capturedBody = JSON.parse(String(init?.body ?? '{}'));
        return Response.json({
          preferences,
          queue,
          saved: [],
          bookSpeeds: { 'item-1': 1.35, 'item-9': 1.6 },
          syncedAt: 300,
        });
      }
      throw new Error(`Unexpected request: ${url}`);
    });

    const reconciled = await flushOfflineSync({ userId, preferences, queue, saved: [] });
    expect(capturedBody).toMatchObject({
      bookSpeeds: [{ libraryItemId: 'item-1', speed: 1.35, updatedAt: 200 }],
    });
    expect(reconciled.bookSpeeds).toEqual({ 'item-1': 1.35, 'item-9': 1.6 });
    expect(readOfflineSnapshot(userId).bookSpeeds).toEqual({
      'item-1': 1.35,
      'item-9': 1.6,
    });
    expect(readOfflineMutations(userId)).toEqual([]);
  });
});
