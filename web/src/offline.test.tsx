import { readOfflineMutations, setLastKnownUser, writeOfflineSnapshot } from './offline/offlineStore';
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
    listeningHistory: [],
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
    // Some WebViews leave a request pending indefinitely after losing the network.
    fetchMock.mockClear().mockImplementation(() => new Promise(() => {}));
    render(<App />);

    expect(await screen.findByText('Words of Radiance')).toBeInTheDocument();
    expect(screen.queryByText('Mistborn: The Final Empire')).toBeNull();
    expect(fetchMock.mock.calls.some(([url]) => url === '/api/auth/me')).toBe(false);
    await user.click(screen.getByRole('button', { name: 'Settings' }));
    expect(screen.getByText('bob')).toBeInTheDocument();
  });

  it.each(['gateway outage', 'offline relaunch', 'play timeout', 'forbidden'])('opens downloaded tracks during %s', async (outage) => {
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
      sessionId: 'offline-item-99',
      libraryItemId: 'item-99',
      title: 'The Way of Kings',
      authorName: 'Brandon Sanderson',
      narratorName: 'Michael Kramer',
      coverUrl: '/api/covers/item-99',
      duration: 3600,
      currentTime: 0,
      chapters: [
        { id: 0, start: 0, end: 1830, title: 'Prologue' },
        { id: 1, start: 1830, end: 3600, title: 'Stormlight' },
      ],
      tracks: [
        {
          index: 1,
          ino: 'ino-99',
          startOffset: 0,
          duration: 1800,
          mimeType: 'audio/mp4',
          streamUrl: '/api/player/stream/item-99/ino-99',
        },
        {
          index: 2,
          ino: 'ino-100',
          startOffset: 1800,
          duration: 1800,
          mimeType: 'audio/mp4',
          streamUrl: '/api/player/stream/item-99/ino-100',
        },
      ],
    };

    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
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
      if (url === '/api/browse') return Response.json({ categories: [], sections: makeHomeFeed().discoverRows });
      if (url === '/api/player/item-99/download-session') {
        return Response.json({ session: downloadSession });
      }
      if (url === '/api/player/download/item-99/ino-99' || url === '/api/player/download/item-99/ino-100') {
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

    const { unmount } = render(<App />);

    await user.click(await screen.findByRole('button', { name: 'Browse' }));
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

    if (outage === 'gateway outage') {
      await within(dialog).findByText('Available offline');
      fetchMock.mockImplementation(async () => new Response(null, { status: 502 }));
      await user.click(within(dialog).getByRole('button', { name: 'Play' }));
      await screen.findByRole('dialog', { name: 'Now Playing' });
      expect(fetchMock.mock.calls.some(([url]) => url === '/api/player/item-99/play')).toBe(true);
      expect(document.querySelector('audio')).toHaveAttribute('src', '/api/player/stream/item-99/ino-99');
      return;
    }

    if (outage === 'play timeout' || outage === 'forbidden') {
      await within(dialog).findByText('Available offline');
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
    await user.click(await screen.findByRole('button', { name: 'Settings' }));
    await user.click(screen.getByRole('button', { name: 'Saved' }));

    expect(await screen.findByText(/Downloaded ·/i)).toBeInTheDocument();
    expect(screen.queryByText(/Offline ready/i)).not.toBeInTheDocument();
    expect(screen.getByText('The Way of Kings')).toBeInTheDocument();

    expect(fetchMock.mock.calls.some(([url]) => url === '/api/player/item-99/play')).toBe(false);

    unmount();
    setNavigatorOnline(false);
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'));
    const playAudio = vi.spyOn(HTMLMediaElement.prototype, 'play');
    const { container } = render(<App />);
    await user.click(await screen.findByRole('button', { name: 'Settings' }));
    await user.click(screen.getByRole('button', { name: 'Saved' }));
    await user.click(await screen.findByRole('button', { name: 'Play The Way of Kings' }));
    const player = await screen.findByRole('dialog', { name: 'Now Playing' });
    const audio = container.querySelector('audio')!;
    expect(audio).toHaveAttribute('src', '/api/player/stream/item-99/ino-99');
    expect(playAudio).toHaveBeenCalled();
    fireEvent.loadedMetadata(audio);
    fireEvent.play(audio);
    playAudio.mockClear();

    await user.click(within(player).getByRole('button', { name: /^chapters$/i }));
    const chapters = within(screen.getByRole('dialog', { name: 'Chapters' }));
    await user.click(chapters.getByRole('button', { name: /Stormlight/i }));
    expect(audio).toHaveAttribute('src', '/api/player/stream/item-99/ino-100');
    fireEvent.loadedMetadata(audio);
    expect(audio.currentTime).toBe(30);
    expect(playAudio).toHaveBeenCalledOnce();
    playAudio.mockRestore();
    expect(await mockCache.match('/api/player/stream/item-99/ino-100')).toBeInstanceOf(Response);

    await user.click(within(player).getByRole('button', { name: 'Minimize' }));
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

  it.each(['direct', 'hls'])('downloads from Now Playing during %s playback and syncs queued edits on reconnect', async (method) => {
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
          if (method === 'hls') return Response.json({ session: {
            ...liveSession, playbackMethod: 'hls',
            tracks: [{ ...liveSession.tracks[0], ino: 'transcode', streamUrl: '/api/player/hls/live/token/output.m3u8' }],
          } });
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
        if (url === '/api/passages/resolve') return Response.json({
          itemId: 'item-1', duration: 3600, tracks: [['ino-1', 0, 3600]], position: null,
          anchors: [{ time: 0, word: 0 }, { time: 1800, word: 2 }, { time: 3600, word: 3 }],
        });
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

    vi.spyOn(HTMLMediaElement.prototype, 'canPlayType').mockReturnValue('probably');
    vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
    // Start playing Mistborn while online (tapping Continue Listening card opens detail sheet)
    await waitFor(() =>
      expect(screen.getByText('Mistborn: The Final Empire')).toBeInTheDocument()
    );
    await user.click(screen.getByText('Mistborn: The Final Empire'));
    const mistbornDialog = await screen.findByRole('dialog', {
      name: 'Mistborn: The Final Empire',
    });
    await user.click(
      within(mistbornDialog).getByRole('button', { name: /^Play$/i })
    );

    // A page can have Cache Storage before a service worker takes control.
    const release = vi.fn();
    vi.stubGlobal('URL', class extends URL {
      static createObjectURL = (blob: Blob) => 'blob:audio-' + blob.size;
      static revokeObjectURL = release;
    });
    let audio = document.querySelector('audio')!;
    if (method === 'hls') await waitFor(() => expect(audio.src).toContain('/api/player/hls/'));
    fireEvent.loadedMetadata(audio);
    fireEvent.play(audio);
    audio.currentTime = 945;
    fireEvent.timeUpdate(audio);
    const resume = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);

    // Download directly from Now Playing
    const npDownloadBtn = await screen.findByRole('button', {
      name: /Download for offline/i,
    });
    await user.click(npDownloadBtn);

    await waitFor(() => {
      expect(
        screen.getByRole('button', { name: /^Available offline$/i })
      ).toBeInTheDocument();
    });

    await waitFor(() => expect(document.querySelector('audio')?.src).toBe('blob:audio-1024'));
    audio = document.querySelector('audio')!;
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

    // The HLS element is replaced when the download takes over. Page lifecycle
    // checkpoints must read from the element playing the local file.
    fireEvent.play(audio);
    audio.currentTime = 965;
    fireEvent(window, new Event('pagehide'));
    expect(readOfflineMutations('u1')).toContainEqual(expect.objectContaining({
      type: 'playback_progress', currentTime: 965,
    }));

    // Remount to verify offline shell + snapshot + offline playback fallback.
    unmount();
    expect(release).toHaveBeenCalledWith('blob:audio-1024');
    render(<App />);

    // App shell & Continue Listening snapshot remain usable offline
    expect(
      await screen.findByRole('button', { name: 'Resume Mistborn: The Final Empire' })
    ).toBeInTheDocument();

    // Change theme preference while offline -> queued
    await user.click(screen.getByRole('button', { name: 'Settings' }));
    await user.click(screen.getByRole('button', { name: /Light/i }));
    await waitFor(() =>
      expect(screen.getByText(/pending change/i)).toBeInTheDocument()
    );

    // Play downloaded book offline from Saved -> falls back to cached PlaybackSession
    await user.click(await screen.findByRole('button', { name: 'Settings' }));
    await user.click(screen.getByRole('button', { name: 'Saved' }));
    await user.click(await screen.findByRole('button', { name: 'Read' }));
    expect(await screen.findByText(/Offline passage/)).toBeInTheDocument();
    expect(readOfflineMutations('u1').some((m) => m.type === 'reading_progress')).toBe(false);
    await user.click(screen.getByRole('button', { name: /, Contents$/ }));
    await user.click(screen.getByRole('button', { name: /2. The garden/ }));
    expect(readOfflineMutations('u1')).toContainEqual(expect.objectContaining({
      type: 'reading_progress', point: expect.objectContaining({ value: 2 }),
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
      if (url === '/api/passages/checkpoint') {
        const { position } = JSON.parse(String(init?.body));
        uploadedOffset = position.value;
        return Response.json({ position });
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
