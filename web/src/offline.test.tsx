import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  HomeFeed,
  PlaybackSession,
  PlayQueueState,
  SavedBook,
  SyncReconcileResponse,
  UserPreferences,
} from '@audiostream/shared';
import { App } from './App';
import { enqueueOfflineMutation, readOfflineMutations, readOfflineSnapshot, setLastKnownUser, writeOfflineSnapshot } from './offline/offlineStore';
import { createIndexedDb } from './test/indexedDb';

function makeHomeFeed(): HomeFeed {
  return {
    continueListening: [
      {
        id: 'item-1',
        title: 'Mistborn: The Final Empire',
        subtitle: null,
        authorName: 'Brandon Sanderson',
        narratorName: 'Michael Kramer',
        seriesName: 'Mistborn #1',
        duration: 3600,
        coverUrl: '/api/covers/item-1',
        progress: {
          currentTime: 900,
          duration: 3600,
          progress: 0.25,
          isFinished: false,
          lastUpdate: 1700000000,
        },
      },
    ],
    recommendationRows: [],
    discoverRows: [
      {
        id: 'row-1',
        title: 'Epic Fantasy',
        items: [
          {
            id: 'cat-1',
            title: 'The Way of Kings',
            subtitle: null,
            authors: ['Brandon Sanderson'],
            series: [{ title: 'The Stormlight Archive', seq: '1' }],
            summary: '<p>Roshar is a world of stone and storms.</p>',
            coverUrl: '/api/covers/item-99',
            inLibrary: true,
            libraryItemId: 'item-99',
            defaultEdition: {
              asins: ['B003ZWFO7E'],
              primaryAsin: 'B003ZWFO7E',
              title: 'The Way of Kings',
              narrators: ['Michael Kramer'],
              isGraphicAudio: false,
              isUnabridged: true,
              isUsaRegion: true,
              releaseDate: '2010-08-31',
              minutes: 2700,
              partCount: 1,
              coverUrl: '/api/covers/item-99',
              libraryItemId: 'item-99',
            },
            editions: [],
          },
        ],
      },
    ],
  };
}

function makeMockCacheStorage() {
  const store = new Map<string, Response>();
  const mockCache = {
    put: vi.fn(async (key: RequestInfo | URL, res: Response) => {
      store.set(String(key), res);
    }),
    match: vi.fn(async (key: RequestInfo | URL) => store.get(String(key))),
    delete: vi.fn(async (key: RequestInfo | URL) => store.delete(String(key))),
  };
  const cachesMock = {
    open: vi.fn(async () => mockCache),
  };
  Object.defineProperty(globalThis, 'caches', {
    configurable: true,
    value: cachesMock,
  });
  return { store, mockCache, cachesMock };
}

function setNavigatorOnline(online: boolean) {
  Object.defineProperty(navigator, 'onLine', {
    configurable: true,
    value: online,
  });
}

// A connected device can still be out of reach of its server. Complete
// these requests only when the caller's own timeout cancels them.
function stallUntilTimeout(path: string) {
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => {
    const controller = new AbortController();
    queueMicrotask(() => controller.abort(new DOMException('Timed out', 'TimeoutError')));
    return controller.signal;
  });
  const cancelled = vi.fn();
  vi.spyOn(globalThis, 'fetch').mockImplementation((url, init) => {
    if (url !== path) return Promise.resolve(new Response(null, { status: 502 }));
    return new Promise<Response>((_, reject) => {
      init?.signal?.addEventListener('abort', () => {
        cancelled();
        reject(init.signal?.reason);
      });
    });
  });
  return () => {
    expect(timeout).toHaveBeenCalledWith(2500);
    expect(cancelled).toHaveBeenCalledOnce();
  };
}

describe('Offline Downloads, PWA Fallback & Automatic Reconnect Sync', () => {
  beforeEach(() => vi.stubGlobal('indexedDB', createIndexedDb()));
  afterEach(() => {
    vi.unstubAllGlobals();
    setNavigatorOnline(true);
  });

  it('browses All books and automatically saves the current and next audiobooks only after opt-in', async () => {
    const user = userEvent.setup();
    makeMockCacheStorage();
    const category = { id: 'library', label: 'All books', query: '' };
    const book = makeHomeFeed().discoverRows[0].items[0];
    const next = { ...book, id: 'book-2', title: 'Next book', libraryItemId: 'item-2',
      defaultEdition: { ...book.defaultEdition, libraryItemId: 'item-2' } };
    const listener = { id: 'alice', username: 'alice', type: 'user' };
    const transfers: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
      const url = String(input);
      if (url === '/api/status') return Response.json({ mode: 'standalone', spokarr: false, libraryReady: true });
      if (url.startsWith('/api/listener/stats')) return Response.json({
        seconds: 0, readingSeconds: 0, todaySeconds: 0, completed: 0, goalMinutes: 0,
      });
      if (url === '/api/auth/me') return Response.json({ user: listener });
      if (url === '/api/home') return Response.json(makeHomeFeed());
      if (url === '/api/browse') return Response.json({ sections: [], categories: [category] });
      if (url === '/api/browse/categories/library') return Response.json({ category, items: [book, next] });
      if (url === '/api/queue') return Response.json({ items: [{ book: next, edition: next.defaultEdition, addedAt: 10, source: 'series' }], overridden: true });
      if (url === '/api/preferences') return Response.json({ preferences: {
        theme: 'dark', defaultSpeed: 1, skipForwardSeconds: 30, skipBackSeconds: 15, updatedAt: 0,
      } });
      if (url.endsWith('/download-session') || url.endsWith('/play')) {
        const id = url.split('/')[3];
        return Response.json({ session: {
          libraryItemId: id, title: id === 'item-2' ? next.title : book.title,
          currentTime: 0, duration: 500, sessionId: id, authorName: 'Brandon Sanderson',
          narratorName: null, coverUrl: '/api/covers/' + id, chapters: [], tracks: [{
            index: 1, ino: id, duration: 500, startOffset: 0, mimeType: 'audio/mp4', sizeBytes: 100,
            streamUrl: '/api/player/stream/' + id + '/' + id,
          }],
        } satisfies PlaybackSession });
      }
      if (url.startsWith('/api/player/download/')) {
        transfers.push(url.split('/')[4]);
        return new Response(new Uint8Array(100), { headers: { 'Content-Length': '100' } });
      }
      return Response.json({});
    });
    render(<App />);
    await user.click(await screen.findByRole('button', { name: 'Settings' }));
    const limit = await screen.findByLabelText('Automatic downloads');
    expect(limit).toHaveValue('0');
    expect(screen.queryByText(/Request the next book/)).not.toBeInTheDocument();
    await user.selectOptions(limit, String(512 * 1024 * 1024));
    await user.click(screen.getByRole('button', { name: 'Browse' }));
    await user.click(await screen.findByRole('button', { name: 'Your library' }));
    expect(await screen.findByText('All books (2)')).toBeVisible();
    await user.click(screen.getByText('The Way of Kings'));
    await user.click(await screen.findByRole('button', { name: 'Play' }));
    await screen.findByRole('dialog', { name: 'Now Playing' });
    expect(transfers).toEqual([]);
    fireEvent.play(document.querySelector('audio')!);
    await waitFor(() => expect(readOfflineSnapshot(listener.id).downloads).toHaveLength(2));
    expect(transfers).toEqual(['item-99', 'item-2']);
  });

  it('retries pending changes on return to the app without an online event', async () => {
    const listener = { id: 'u1', username: 'alice', type: 'user' };
    await setLastKnownUser(listener);
    await writeOfflineSnapshot(listener.id, { home: makeHomeFeed() });
    enqueueOfflineMutation(listener.id, { id: 'p', type: 'reset_progress', libraryItemId: 'item-1', timestamp: 10 });
    let reachable = false;
    let attempts = 0;
    let startupFinished = false;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      if (url === '/api/auth/me') return Response.json({ user: listener });
      if (url === '/api/sync') {
        attempts++;
        if (!reachable) throw new TypeError('Failed to fetch');
        const state = JSON.parse(String(init?.body));
        return Response.json({ ...state, saved: state.saved.items });
      }
      // Home loads after the initial sync promise has settled.
      if (url === '/api/home') startupFinished = true;
      if (!reachable) throw new TypeError('Failed to fetch');
      if (url === '/api/home') return Response.json(makeHomeFeed());
      return Response.json({ ok: true });
    });
    render(<App />);
    await waitFor(() => expect(startupFinished).toBe(true));
    expect(attempts).toBe(1);
    expect(readOfflineMutations(listener.id)).toHaveLength(1);
    reachable = true;
    fireEvent(document, new Event('visibilitychange'));
    await waitFor(() => expect(readOfflineMutations(listener.id)).toHaveLength(0));
    expect(attempts).toBe(2);
  });

  it('shows Continue Listening on Android while the server check is still pending', async () => {
    const listener = { id: 'u1', username: 'alice', type: 'user' };
    await setLastKnownUser(listener);
    await writeOfflineSnapshot(listener.id, { home: makeHomeFeed() });
    vi.stubGlobal('AudioStreamAndroid', { serverConnected: vi.fn() });
    let finishCheck!: (response: Response) => void;
    const pending = new Promise<Response>((resolve) => { finishCheck = resolve; });
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) =>
      url === '/api/auth/me' ? pending : new Response('{}', { status: 503 }));
    render(<App />);
    expect(screen.getByText('Mistborn: The Final Empire')).toBeInTheDocument();
    expect(screen.getByText('Server connecting')).toBeInTheDocument();
    await act(async () => finishCheck(Response.json({ user: listener })));
    expect(screen.getByText('Server connected')).toBeInTheDocument();
    setNavigatorOnline(false);
    act(() => { window.dispatchEvent(new Event('offline')); });
    expect(screen.getByText('Server disconnected')).toBeInTheDocument();
    expect(screen.getByText('Mistborn: The Final Empire')).toBeInTheDocument();
  });

  it('opens the cached listener offline without waiting on a network identity check', async () => {
    const listener = { id: 'u1', username: 'alice', type: 'user' };
    await setLastKnownUser(listener);
    await writeOfflineSnapshot(listener.id, { home: makeHomeFeed(), standalone: true });
    setNavigatorOnline(false);
    const requests = vi.spyOn(globalThis, 'fetch').mockImplementation(() => new Promise(() => {}));
    render(<App />);
    expect(await screen.findByText('Mistborn: The Final Empire')).toBeInTheDocument();
    expect(requests.mock.calls.some(([url]) => url === '/api/auth/me')).toBe(false);
  });

  it('opens the cached home after a stalled identity check on a connected device', async () => {
    const listener = { id: 'u1', username: 'alice', type: 'user' };
    await setLastKnownUser(listener);
    await writeOfflineSnapshot(listener.id, { home: makeHomeFeed() });
    setNavigatorOnline(true);
    const checkTimeout = stallUntilTimeout('/api/auth/me');
    render(<App />);
    expect(await screen.findByText('Mistborn: The Final Empire')).toBeInTheDocument();
    checkTimeout();
  });

  it('stays signed out after a disconnected sign-out and cold relaunch', async () => {
    const user = userEvent.setup();
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      if (url === '/api/auth/me') {
        return Response.json({ user: { id: 'u1', username: 'alice', type: 'user' } });
      }
      if (url === '/api/preferences') {
        return Response.json({
          preferences: {
            theme: 'dark',
            defaultSpeed: 1,
            skipForwardSeconds: 30,
            skipBackSeconds: 15,
            updatedAt: 0,
          } satisfies UserPreferences,
        });
      }
      if (url === '/api/home') return Response.json(makeHomeFeed());
      return Response.json({});
    });

    const { unmount } = render(<App />);
    expect(await screen.findByText('Mistborn: The Final Empire')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Settings' }));
    fetchMock.mockImplementationOnce(async () => {
      throw new TypeError('Failed to fetch');
    });
    await user.click(screen.getByRole('button', { name: /Sign out/i }));
    expect(await screen.findByRole('button', { name: 'Sign In' })).toBeInTheDocument();

    unmount();
    // The server is reachable again and still carries the old cookie.
    render(<App />);

    expect(await screen.findByRole('button', { name: 'Sign In' })).toBeInTheDocument();
    expect(screen.queryByText('Mistborn: The Final Empire')).toBeNull();
    expect(fetchMock.mock.calls.filter(([url]) => url === '/api/auth/me')).toHaveLength(1);
  });

  it('restores only the newly signed-in listener and their history offline', async () => {
    const user = userEvent.setup();
    let currentListener = { id: 'u1', username: 'alice', type: 'user' };
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      if (url === '/api/auth/login') {
        currentListener = { id: 'u2', username: 'bob', type: 'user' };
      }
      if (url === '/api/auth/me' || url === '/api/auth/login') {
        return Response.json({ user: currentListener });
      }
      if (url === '/api/preferences') {
        return Response.json({
          preferences: {
            theme: 'dark',
            defaultSpeed: 1,
            skipForwardSeconds: 30,
            skipBackSeconds: 15,
            updatedAt: 0,
          } satisfies UserPreferences,
        });
      }
      if (url === '/api/home') {
        const feed = makeHomeFeed();
        if (currentListener.id === 'u2') {
          feed.continueListening[0] = {
            ...feed.continueListening[0],
            id: 'item-2',
            title: 'Words of Radiance',
          };
        }
        return Response.json(feed);
      }
      return Response.json({});
    });

    const { unmount } = render(<App />);
    expect(await screen.findByText('Mistborn: The Final Empire')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Settings' }));
    await user.click(screen.getByRole('button', { name: /Sign out/i }));
    await user.type(await screen.findByPlaceholderText('Username'), 'bob');
    await user.type(screen.getByPlaceholderText('Password'), 'password');
    await user.click(screen.getByRole('button', { name: 'Sign In' }));
    expect(await screen.findByText('Words of Radiance')).toBeInTheDocument();

    unmount();
    setNavigatorOnline(false);
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'));
    render(<App />);

    expect(await screen.findByText('Words of Radiance')).toBeInTheDocument();
    expect(screen.queryByText('Mistborn: The Final Empire')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Settings' }));
    expect(screen.getByText('bob')).toBeInTheDocument();
  });

  it.each(['remove', 'play timeout', 'forbidden'])('manages a downloaded book (%s)', async (outage) => {
    const user = userEvent.setup();
    const { mockCache } = makeMockCacheStorage();
    setNavigatorOnline(true);

    const prefs: UserPreferences = {
      theme: 'dark',
      defaultSpeed: 1,
      skipForwardSeconds: 30,
      skipBackSeconds: 15,
      updatedAt: 1000,
    };

    const downloadSession: PlaybackSession = {
      sessionId: 'sess-dl-99',
      libraryItemId: 'item-99',
      title: 'The Way of Kings',
      authorName: 'Brandon Sanderson',
      narratorName: 'Michael Kramer',
      coverUrl: '/api/covers/item-99',
      duration: 3600,
      currentTime: 0,
      chapters: [{ id: 0, start: 0, end: 3600, title: 'Prologue' }],
      tracks: [
        {
          index: 0,
          ino: 'ino-99',
          startOffset: 0,
          duration: 3600,
          mimeType: 'audio/mp4',
          streamUrl: '/api/player/stream/item-99/ino-99',
        },
      ],
    };

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === '/api/auth/me') {
        return Response.json({
          user: { id: 'u1', username: 'alice', type: 'user' },
        });
      }
      if (url === '/api/preferences') {
        return Response.json({ preferences: prefs });
      }
      if (url === '/api/saved') {
        return Response.json({ items: [] });
      }
      if (url === '/api/queue') {
        return Response.json({
          items: [],
          overridden: false,
          updatedAt: 0,
        } satisfies PlayQueueState);
      }
      if (url === '/api/home') {
        return Response.json(makeHomeFeed());
      }
      if (url === '/api/player/item-99/download-session') {
        return Response.json({ session: downloadSession });
      }
      if (url === '/api/player/download/item-99/ino-99') {
        return new Response(new Uint8Array(2048), {
          status: 200,
          headers: {
            'Content-Type': 'audio/mp4',
            'Content-Length': '2048',
          },
        });
      }
      if (url === '/api/covers/item-99') {
        return new Response(new Uint8Array([1, 2, 3]), { status: 200 });
      }
      return Response.json({});
    });

    render(<App />);

    await waitFor(() =>
      expect(screen.getByText('The Way of Kings')).toBeInTheDocument()
    );

    // Open BookDetailModal and click Download
    await user.click(screen.getByText('The Way of Kings'));
    const dialog = await screen.findByRole('dialog');
    const downloadBtn = Array.from(dialog.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Download')
    )!;
    await user.click(downloadBtn);

    await waitFor(() => {
      expect(mockCache.put).toHaveBeenCalledWith(
        '/api/player/stream/item-99/ino-99',
        expect.any(Response)
      );
    });

    if (outage === 'play timeout' || outage === 'forbidden') {
      await within(dialog).findByText(/Playback unverified/);
      const checkTimeout = outage === 'play timeout' ? stallUntilTimeout('/api/player/item-99/play') : null;
      if (!checkTimeout) vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 403 }));
      await user.click(within(dialog).getByRole('button', { name: 'Play' }));
      if (checkTimeout) {
        await screen.findByRole('dialog', { name: 'Now Playing' });
        expect(document.querySelector('audio')).toHaveAttribute('src', '/api/player/stream/item-99/ino-99');
        checkTimeout();
      } else {
        expect(document.querySelector('audio')).toBeNull();
        expect(dialog).toBeInTheDocument();
      }
      return;
    }

    // Close modal and navigate to Saved tab -> Offline Downloads shows the book
    await user.click(screen.getByRole('button', { name: /close/i }));
    await user.click(screen.getByRole('button', { name: 'Saved' }));
    await user.click(screen.getByRole('button', { name: /^Downloads/ }));

    expect(await screen.findByText(/Playback unverified ·/i)).toBeInTheDocument();
    expect(screen.queryByText(/Available offline/i)).not.toBeInTheDocument();
    expect(screen.getByText('The Way of Kings')).toBeInTheDocument();

    // Navigate to Settings -> Offline Storage shows usage and one-tap Remove
    await user.click(screen.getByRole('button', { name: 'Settings' }));
    expect(await screen.findByText('Offline Storage')).toBeInTheDocument();
    expect(screen.getByText(/used across 1 book/i)).toBeInTheDocument();

    await user.click(
      screen.getByRole('button', { name: /Remove The Way of Kings download/i })
    );
    await user.click(screen.getByRole('button', { name: 'Remove file' }));

    await waitFor(() => {
      expect(mockCache.delete).toHaveBeenCalledWith(
        '/api/player/stream/item-99/ino-99'
      );
      expect(screen.getByText(/0 B used across 0 books/i)).toBeInTheDocument();
    });
  });

  it('downloads from Now Playing, plays downloaded audio offline, and flushes queued edits + progress on reconnect', async () => {
    const user = userEvent.setup();
    makeMockCacheStorage();
    setNavigatorOnline(true);

    let syncPayload: unknown = null;
    let progressSynced = false;

    const prefs: UserPreferences = {
      theme: 'dark',
      defaultSpeed: 1,
      skipForwardSeconds: 30,
      skipBackSeconds: 15,
      updatedAt: 1000,
    };

    const liveSession: PlaybackSession = {
      sessionId: 'sess-live-1',
      libraryItemId: 'item-1',
      title: 'Mistborn: The Final Empire',
      authorName: 'Brandon Sanderson',
      narratorName: 'Michael Kramer',
      coverUrl: '/api/covers/item-1',
      duration: 3600,
      currentTime: 900,
      chapters: [{ id: 0, start: 0, end: 3600, title: 'Chapter 1' }],
      tracks: [
        {
          index: 0,
          ino: 'ino-1',
          startOffset: 0,
          duration: 3600,
          mimeType: 'audio/mp4',
          streamUrl: '/api/player/stream/item-1/ino-1',
        },
      ],
    };

    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (input, init) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url === '/api/auth/me') {
          return Response.json({
            user: { id: 'u1', username: 'alice', type: 'user' },
          });
        }
        if (url === '/api/preferences') {
          return Response.json({ preferences: prefs });
        }
        if (url === '/api/saved') {
          return Response.json({ items: [] as SavedBook[] });
        }
        if (url === '/api/queue') {
          return Response.json({
            items: [],
            overridden: false,
            updatedAt: 0,
          } satisfies PlayQueueState);
        }
        if (url === '/api/home') {
          return Response.json(makeHomeFeed());
        }
        if (url === '/api/player/item-1/play' && init?.method === 'POST') {
          return Response.json({ session: liveSession });
        }
        if (url === '/api/ebooks') {
          const book = { ...makeHomeFeed().discoverRows[0]!.items[0], libraryItemId: 'item-1', title: liveSession.title };
          return Response.json({ items: [{ book, status: 'ready', asset: { format: 'epub', revision: 'rev1' } }] });
        }
        if (url === '/api/ebooks/file?id=cat-1&revision=rev1') {
          return new Response('EPUB', { headers: { 'Content-Type': 'application/epub+zip' } });
        }
        if (url === '/api/ebooks/chapters?id=cat-1&revision=rev1') {
          return Response.json({ chapters: [
            { title: 'Prologue', paragraphs: ['Offline passage.'] },
            { title: 'The garden', paragraphs: ['Two words.'] },
          ] });
        }
        if (url === '/api/player/item-1/download-session') {
          return Response.json({ session: liveSession });
        }
        if (url === '/api/player/download/item-1/ino-1') {
          return new Response(new Uint8Array(1024), {
            status: 200,
            headers: {
              'Content-Type': 'audio/mp4',
              'Content-Length': '1024',
            },
          });
        }
        if (url === '/api/covers/item-1') {
          return new Response(new Uint8Array([1, 2]), { status: 200 });
        }
        if (url.startsWith('/api/series/')) {
          return Response.json({ series: 'Mistborn', items: [] });
        }
        if (url === '/api/items/item-1/progress') {
          progressSynced = true;
          return Response.json({ ok: true });
        }
        if (url === '/api/sync' && init?.method === 'POST') {
          syncPayload = JSON.parse(String(init.body));
          const parsed = syncPayload as {
            preferences: UserPreferences;
            queue: PlayQueueState;
            saved: { items: SavedBook[] };
          };
          return Response.json({
            preferences: parsed.preferences,
            queue: parsed.queue,
            saved: parsed.saved.items,
            syncedAt: Date.now(),
          } satisfies SyncReconcileResponse);
        }
        return Response.json({});
      });

    const { unmount } = render(<App />);

    // Start playing Mistborn while online (tapping Continue Listening card opens detail sheet)
    await waitFor(() =>
      expect(screen.getByText('Mistborn: The Final Empire')).toBeInTheDocument()
    );
    await user.click(screen.getByText('Mistborn: The Final Empire'));
    const mistbornDialog = await screen.findByRole('dialog', {
      name: 'Mistborn: The Final Empire',
    });
    await user.click(
      within(mistbornDialog).getByRole('button', { name: /^Resume$/i })
    );

    // A page can have Cache Storage before a service worker takes control.
    const release = vi.fn();
    vi.stubGlobal('URL', class extends URL {
      static createObjectURL = (blob: Blob) => 'blob:audio-' + blob.size;
      static revokeObjectURL = release;
    });
    const audio = document.querySelector('audio')!;
    fireEvent.loadedMetadata(audio);
    fireEvent.play(audio);
    audio.currentTime = 945;
    fireEvent.timeUpdate(audio);
    const resume = vi.spyOn(audio, 'play').mockResolvedValue(undefined);

    // Download directly from Now Playing
    const npDownloadBtn = await screen.findByRole('button', {
      name: /Download for offline/i,
    });
    await user.click(npDownloadBtn);

    await waitFor(() => {
      expect(
        screen.getByRole('button', { name: /^Playback unverified$/i })
      ).toBeInTheDocument();
    });

    await waitFor(() => expect(audio.src).toBe('blob:audio-1024'));
    audio.currentTime = 0;
    fireEvent.loadedMetadata(audio);
    expect(audio.currentTime).toBe(945);
    expect(resume).toHaveBeenCalledOnce();
    const pause = vi.spyOn(audio, 'pause');
    setNavigatorOnline(false);
    fetchMock.mockImplementation(async () => {
      throw new TypeError('Failed to fetch');
    });
    await act(async () => { window.dispatchEvent(new Event('offline')); });
    expect(document.querySelector('audio')).toBe(audio);
    expect(pause).not.toHaveBeenCalled();
    expect(audio.currentTime).toBe(945);

    // Remount to verify offline shell + snapshot + offline playback fallback.
    unmount();
    expect(release).toHaveBeenCalledWith('blob:audio-1024');
    render(<App />);

    // App shell & Continue Listening snapshot remain usable offline
    expect(
      await screen.findByText('Mistborn: The Final Empire')
    ).toBeInTheDocument();

    // Change theme preference while offline -> queued
    await user.click(screen.getByRole('button', { name: 'Settings' }));
    await user.click(screen.getByRole('button', { name: /Light/i }));
    await waitFor(() =>
      expect(screen.getByText(/pending change/i)).toBeInTheDocument()
    );

    await user.click(screen.getByRole('button', { name: 'Saved' }));
    await user.click(screen.getByRole('button', { name: /^Downloads/ }));
    await user.click(await screen.findByRole('button', { name: 'Read' }));
    expect(await screen.findByText(/Offline passage/)).toBeInTheDocument();
    expect(readOfflineMutations('u1').some((m) => m.type === 'reading_progress')).toBe(false);
    await user.click(screen.getByRole('button', { name: /, Contents$/ }));
    await user.click(screen.getByRole('button', { name: /2. The garden/ }));
    expect(readOfflineMutations('u1')).toContainEqual(expect.objectContaining({
      type: 'reading_progress', point: expect.objectContaining({ offset: 2, total: 4 }),
    }));
    await user.click(screen.getByRole('button', { name: 'Listen' }));
    await screen.findByRole('dialog', { name: 'Now Playing' });

    // Skip forward while offline -> queues playback_progress mutation
    await user.click(
      screen.getByRole('button', { name: /Forward 30 seconds/i })
    );

    expect(readOfflineMutations('u1')).toContainEqual(expect.objectContaining({
      type: 'playback_progress', currentTime: 1830,
    }));
    let uploadedOffset: number | undefined;
    // Reconnect: restore fetch and fire 'online' event
    fetchMock.mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.startsWith('/api/ebooks/progress?')) {
        const reading = JSON.parse(String(init?.body));
        uploadedOffset = reading.offset;
        return Response.json({ reading });
      }
      if (url === '/api/items/item-1/progress') {
        progressSynced = true;
        return Response.json({ ok: true });
      }
      if (url === '/api/sync' && init?.method === 'POST') {
        syncPayload = JSON.parse(String(init.body));
        const parsed = syncPayload as {
          preferences: UserPreferences;
          queue: PlayQueueState;
          saved: { items: SavedBook[] };
        };
        return Response.json({
          preferences: parsed.preferences,
          queue: parsed.queue,
          saved: parsed.saved.items,
          syncedAt: Date.now(),
        } satisfies SyncReconcileResponse);
      }
      return Response.json({});
    });

    await act(async () => {
      setNavigatorOnline(true);
      window.dispatchEvent(new Event('online'));
    });

    await waitFor(() => {
      expect(progressSynced).toBe(true);
      expect(uploadedOffset).toBe(2);
      expect(syncPayload).not.toBeNull();
    });

    const synced = syncPayload as { preferences: UserPreferences };
    expect(synced.preferences.theme).toBe('light');
  });
});
