import { localReading, queueReading, uploadReading } from './readingSync';
import type { EbookImport } from '@audiostream/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { enqueueOfflineMutation, readOfflineMutations } from './offlineStore';
import { flushOfflineSync } from './syncManager';

const userId = 'progress-test';
const preferences = {
  theme: 'dark' as const,
  defaultSpeed: 1,
  skipForwardSeconds: 30,
  skipBackSeconds: 15,
  updatedAt: 0,
};
const queue = { items: [], overridden: false, updatedAt: 0 };
const params = { userId, preferences, queue, saved: [] };

function enqueue(libraryItemId: string, currentTime: number, timestamp: number) {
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
  return Response.json({ preferences, queue, saved: [], syncedAt: 300 });
}

describe('offline playback progress sync', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
  });

  it('uploads the original playback change time and keeps the authoritative position', async () => {
    enqueue('item-1', 80, 100);
    const rewind = { currentTime: 60, duration: 100, lastUpdate: 300, isFinished: false };
    const requests = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      if (url === '/api/sync') return syncResponse();
      return Response.json({ ok: true, applied: false, position: rewind, changedAt: 200 });
    });
    const applyPosition = vi.fn();
    await flushOfflineSync({ ...params, applyPosition });
    expect(JSON.parse(String(requests.mock.calls[0][1]?.body)).changedAt).toBe(100);
    expect(applyPosition).toHaveBeenCalledWith('item-1', 60, 100);
    expect(readOfflineMutations(userId)).toEqual([]);
  });

  it('delivers the newer position on the next flush after a delayed response', async () => {
    enqueue('item-1', 150, 100);
    const positions: number[] = [];
    let respond!: (response: Response) => void;
    const delayedResponse = new Promise<Response>((resolve) => {
      respond = resolve;
    });
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      if (url === '/api/sync') return syncResponse();
      const { currentTime } = JSON.parse(String(init?.body));
      positions.push(currentTime);
      return currentTime === 150 ? delayedResponse : Response.json({ ok: true });
    });

    const first = flushOfflineSync(params);
    enqueue('item-1', 175, 100);
    respond(Response.json({ ok: true }));
    await first;
    await flushOfflineSync(params);

    expect(positions).toEqual([150, 175]);
    expect(readOfflineMutations(userId)).toEqual([]);
  });

  it('retains newer work across overlapping reconnect attempts', async () => {
    enqueue('item-1', 150, 100);
    let remotePosition = 0;
    let finishFirstWrite!: () => void;
    const firstWrite = new Promise<void>((resolve) => {
      finishFirstWrite = resolve;
    });
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      if (url === '/api/sync') return syncResponse();
      const { currentTime } = JSON.parse(String(init?.body));
      if (currentTime === 150) await firstWrite;
      remotePosition = currentTime;
      return Response.json({ ok: true });
    });

    const first = flushOfflineSync(params);
    enqueue('item-1', 175, 250);
    const second = flushOfflineSync(params);
    finishFirstWrite();
    await Promise.all([first, second]);
    await flushOfflineSync(params);

    expect(remotePosition).toBe(175);
    expect(readOfflineMutations(userId)).toEqual([]);
  });

  it.each([false, true])('retries a deferred session close (checkpoint: %s)', async (hasCheckpoint) => {
    const checkpoint = hasCheckpoint ? { currentTime: 155, duration: 300, timeListened: 7 } : undefined;
    // The stored close must survive subsequent progress for the same item.
    const close = {
      type: 'playback_close' as const, id: 'close-session-1', libraryItemId: 'item-1',
      sessionId: 'session-1', timestamp: 100, checkpoint,
    };
    enqueueOfflineMutation(userId, close);
    enqueue('item-1', 170, 200);
    let available = false;
    const requests = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      if (url === '/api/sync') return syncResponse();
      if (url === '/api/player/session/session-1/close' && !available) {
        return Response.json({}, { status: 502 });
      }
      return Response.json({ ok: true });
    });

    await flushOfflineSync(params);
    expect(readOfflineMutations(userId)).toEqual([JSON.parse(JSON.stringify(close))]);
    available = true;
    await flushOfflineSync(params);

    const closes = requests.mock.calls.filter(([url]) => url === '/api/player/session/session-1/close');
    expect(closes).toHaveLength(2);
    expect(JSON.parse(String(closes[1][1]?.body))).toEqual(
      checkpoint ? { libraryItemId: 'item-1', changedAt: 100, ...checkpoint } : {}
    );
    expect(readOfflineMutations(userId)).toEqual([]);
  });

  it('retries failed progress without resending successful updates after reconciliation fails', async () => {
    enqueue('item-1', 150, 100);
    enqueue('item-2', 200, 100);
    let firstAttempt = true;
    const successfulItems: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      if (url === '/api/sync') {
        return firstAttempt ? Response.json({}, { status: 502 }) : syncResponse();
      }
      if (url === '/api/items/item-2/progress' && firstAttempt) {
        return Response.json({}, { status: 502 });
      }
      successfulItems.push(String(url));
      return Response.json({ ok: true });
    });

    await expect(flushOfflineSync(params)).rejects.toThrow();
    expect(readOfflineMutations(userId)).toMatchObject([
      { libraryItemId: 'item-2', currentTime: 200 },
    ]);

    firstAttempt = false;
    await flushOfflineSync(params);

    expect(successfulItems).toEqual(['/api/items/item-1/progress', '/api/items/item-2/progress']);
    expect(readOfflineMutations(userId)).toEqual([]);
  });
});

it('preserves reading changes through failures, overlapping uploads, and later rewinds', async () => {
  const item = { book: { id: 'book' }, asset: { revision: 'rev' } } as EbookImport;
  const first = queueReading(userId, item, { changedAt: 10, kind: 'text', value: 5 });
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) =>
    url === '/api/sync' ? syncResponse() : new Response(null, { status: 503 }));
  try {
    await flushOfflineSync(params);
    expect(readOfflineMutations(userId)).toEqual([first]);
    let resolve!: (response: Response) => void;
    fetch.mockImplementationOnce(() => new Promise<Response>((done) => { resolve = done; }));
    const pending = uploadReading(userId, first);
    const rewind = queueReading(userId, item, { changedAt: 11, kind: 'text', value: 2 });
    resolve(Response.json({ position: first.point }));
    await pending;
    expect(readOfflineMutations(userId)).toEqual([rewind]);
    fetch.mockImplementationOnce(async () => Response.json({ position: rewind.point }));
    await flushOfflineSync(params);
    expect(readOfflineMutations(userId)).toHaveLength(0);
    expect(localReading(userId, item)).toEqual(rewind.point);
    expect(localReading('other', item)).toBeUndefined();
  } finally {
    fetch.mockRestore();
    localStorage.clear();
  }
});
