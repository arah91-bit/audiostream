import { createIndexedDb } from '../test/indexedDb';
import { LAST_USER_KEY } from './offlineStore';
import type { CatalogBook, PlaybackSession } from '@audiostream/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { downloadLibraryItem, getOfflinePlaybackSession } from './downloadManager';

const itemId = 'item-1';
const book: CatalogBook = {
  id: 'catalog-1',
  title: 'Audiobook',
  subtitle: null,
  authors: ['Author'],
  series: [],
  summary: null,
  coverUrl: null,
  inLibrary: true,
  libraryItemId: itemId,
  defaultEdition: {
    asins: [],
    primaryAsin: 'edition-1',
    title: 'Audiobook',
    narrators: [],
    isGraphicAudio: false,
    isUnabridged: true,
    isUsaRegion: true,
    releaseDate: null,
    minutes: null,
    partCount: 1,
    coverUrl: null,
    libraryItemId: itemId,
  },
  editions: [],
};

const trackUrl = (ino: string) => `/api/player/stream/${itemId}/${ino}`;

function stubDownload(
  transfers: Record<string, () => Response>,
  { storage, sizes = {} }: {
    storage?: Pick<StorageManager, 'persist'>;
    sizes?: Record<string, number>;
  } = {}
) {
  vi.stubGlobal('indexedDB', createIndexedDb());
  localStorage.setItem(LAST_USER_KEY, JSON.stringify({ id: 'user-1', username: 'listener', type: 'user' }));
  const entries = new Map<string, Uint8Array<ArrayBuffer>>();
  const headers = new Map<string, Headers>();
  const cache = {
    match: async (url: string) => {
      const blob = entries.get(url);
      return blob ? new Response(blob, { headers: headers.get(url) }) : undefined;
    },
    put: async (url: string, response: Response) => {
      headers.set(url, response.headers);
      entries.set(url, new Uint8Array(await response.arrayBuffer()));
    },
    delete: async (url: string) => entries.delete(url),
  };
  vi.stubGlobal('caches', { open: async () => cache });
  vi.stubGlobal('navigator', { storage });
  const session: PlaybackSession = {
    sessionId: `offline-${itemId}`,
    libraryItemId: itemId,
    title: book.title,
    authorName: 'Author',
    narratorName: null,
    coverUrl: '',
    duration: 30,
    currentTime: 0,
    chapters: [],
    tracks: Object.keys(transfers).map((ino, index) => ({
      index,
      ino,
      startOffset: index * 10,
      duration: 10,
      mimeType: 'audio/mp4',
      streamUrl: trackUrl(ino),
      sizeBytes: sizes[ino],
    })),
  };
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (request) => {
    const url = String(request);
    if (url.endsWith('/download-session')) return Response.json({ session });
    const transfer = transfers[url.split('/').pop() ?? ''];
    if (!transfer) throw new Error(`Unexpected request ${url}`);
    return transfer();
  });
  return entries;
}

function streamTrack(length: number, onCancel?: () => void) {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({
    start(stream) {
      controller = stream;
    },
    cancel: onCancel,
  });
  return {
    response: new Response(body, { headers: { 'Content-Length': String(length) } }),
    enqueue: (bytes: number) => controller.enqueue(new Uint8Array(bytes)),
    finish: () => controller.close(),
  };
}

describe('downloadLibraryItem', () => {
  afterEach(() => {
    localStorage.clear();
    vi.unstubAllGlobals();
  });

  it('reports byte progress before a single-file download finishes', async () => {
    const audio = streamTrack(100);
    const entries = stubDownload({ a: () => audio.response });
    const progress: number[] = [];
    const download = downloadLibraryItem('user-1', book, itemId, (percent) => progress.push(percent));

    try {
      audio.enqueue(25);
      await vi.waitFor(() => expect(progress).toContain(25));
      expect(entries.size).toBe(0);
      audio.enqueue(30);
      await vi.waitFor(() => expect(progress).toContain(55));
    } finally {
      audio.enqueue(45);
      audio.finish();
      await download;
    }

    expect(progress.at(-1)).toBe(100);
    expect(entries.get(trackUrl('a'))?.byteLength).toBe(100);
    expect((await download).totalBytes).toBe(100);
  });

  it('rejects a truncated track and retains resumable audio without publishing an offline session', async () => {
    const entries = stubDownload({
      a: () => new Response('first', { headers: { 'Content-Length': '5' } }),
      b: () => new Response('short', { headers: { 'Content-Length': '10' } }),
    });

    await expect(downloadLibraryItem('user-1', book, itemId)).rejects.toThrow(/size/i);
    expect(entries.get(trackUrl('a'))?.byteLength).toBe(5);
    expect(entries.has(trackUrl('b'))).toBe(false);
    expect(getOfflinePlaybackSession('user-1', itemId)).toBeNull();
  });

  it('cancels the active stream and retains earlier tracks for resume', async () => {
    const streamCancelled = vi.fn();
    const audio = streamTrack(100, streamCancelled);
    const entries = stubDownload({
      a: () => new Response('first'),
      b: () => audio.response,
    });
    const controller = new AbortController();
    const download = downloadLibraryItem('user-1', book, itemId, undefined, controller.signal);
    const rejected = expect(download).rejects.toMatchObject({ name: 'AbortError' });

    await vi.waitFor(() => expect(entries.has(trackUrl('a'))).toBe(true));
    audio.enqueue(20);
    controller.abort();

    await rejected;
    expect(entries.get(trackUrl('a'))?.byteLength).toBe(5);
    expect(entries.has(trackUrl('b'))).toBe(false);
    expect(streamCancelled).toHaveBeenCalled();
    expect(getOfflinePlaybackSession('user-1', itemId)).toBeNull();
  });

  it('requests persistent storage and continues if the browser rejects the request', async () => {
    const persist = vi.fn().mockRejectedValue(new Error('Permission denied'));
    stubDownload({ a: () => new Response('audio') }, { storage: { persist } });

    await expect(downloadLibraryItem('user-1', book, itemId)).resolves.toMatchObject({
      totalBytes: 5,
    });
    expect(persist).toHaveBeenCalled();
  });

  it('reports progress across tracks by their byte sizes', async () => {
    const first = streamTrack(100);
    const second = streamTrack(400);
    stubDownload({ a: () => first.response, b: () => second.response }, {
      sizes: { a: 100, b: 400 },
    });
    const progress: number[] = [];
    const download = downloadLibraryItem('user-1', book, itemId, (percent) => progress.push(percent));

    try {
      first.enqueue(50);
      await vi.waitFor(() => expect(progress).toContain(10));
      first.enqueue(50);
      first.finish();
      second.enqueue(100);
      await vi.waitFor(() => expect(progress).toContain(40));
    } finally {
      if (!progress.includes(10)) {
        first.enqueue(50);
        first.finish();
      }
      second.enqueue(progress.includes(10) ? 300 : 400);
      second.finish();
      await download;
    }

    expect((await download).totalBytes).toBe(500);
  });

  it('retains completed tracks for retry if a later HTTP request fails', async () => {
    const entries = stubDownload({
      a: () => new Response('first'),
      b: () => new Response(null, { status: 503 }),
    });

    await expect(downloadLibraryItem('user-1', book, itemId)).rejects.toThrow(/503/);
    expect(entries.get(trackUrl('a'))?.byteLength).toBe(5);
    expect(entries.has(trackUrl('b'))).toBe(false);
    expect(getOfflinePlaybackSession('user-1', itemId)).toBeNull();
  });
});
