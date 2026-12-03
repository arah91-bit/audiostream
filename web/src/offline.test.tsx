import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  HomeFeed,
  PlaybackSession,
  PlayQueueState,
  SavedBook,
  SyncReconcileResponse,
  UserPreferences,
} from '@audiostream/shared';
import { App } from './App';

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
      const blob = await res.blob();
      store.set(String(key), new Response(blob, { headers: res.headers, status: res.status }));
    }),
    match: vi.fn(async (key: RequestInfo | URL) => store.get(String(key))?.clone()),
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

describe('Offline Downloads, PWA Fallback & Automatic Reconnect Sync', () => {
  afterEach(() => {
    setNavigatorOnline(true);
  });

  it('cancels and retries from book details, shows the download in Saved, and removes it in Settings', async () => {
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

    const cancelStream = vi.fn();
    let downloadAttempts = 0;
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
        downloadAttempts += 1;
        if (downloadAttempts === 1) {
          return new Response(new ReadableStream<Uint8Array>({
            start(stream) {
              stream.enqueue(new Uint8Array(512));
            },
            cancel: cancelStream,
          }), { headers: { 'Content-Length': '2048' } });
        }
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
    await user.click(within(dialog).getByRole('button', { name: 'Download' }));
    const cancel = await within(dialog).findByRole('button', {
      name: 'Cancel offline download (25%)',
    });
    await user.click(cancel);
    expect(await screen.findByText('Offline download cancelled.')).toBeInTheDocument();
    expect(cancelStream).toHaveBeenCalled();

    await user.click(within(dialog).getByRole('button', { name: 'Download' }));
    await waitFor(() => {
      expect(mockCache.put).toHaveBeenCalledWith(
        '/api/player/stream/item-99/ino-99',
        expect.any(Response)
      );
    });

    // Close modal and navigate to Saved tab -> Offline Downloads shows the book
    await user.click(screen.getByRole('button', { name: /close/i }));
    await user.click(screen.getByRole('button', { name: 'Saved' }));

    expect(await screen.findByText(/Offline ready/i)).toBeInTheDocument();
    expect(screen.getByText('The Way of Kings')).toBeInTheDocument();

    // Navigate to Settings -> Offline Storage shows usage and one-tap Remove
    await user.click(screen.getByRole('button', { name: 'Settings' }));
    expect(await screen.findByText('Offline Storage')).toBeInTheDocument();
    expect(screen.getByText(/used across 1 book/i)).toBeInTheDocument();

    await user.click(
      screen.getByRole('button', { name: /Remove The Way of Kings download/i })
    );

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
    let reconnectWrites = 0;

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
        if (url === '/api/player/item-1/download-session') {
          return Response.json({ session: { ...liveSession, sessionId: 'offline-item-1' } });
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
          if (init?.method !== 'POST') return Response.json({ progress: null });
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
      within(mistbornDialog).getByRole('button', { name: /^Play$/i })
    );

    // Open Now Playing via bottom nav and download directly from Now Playing
    await waitFor(() =>
      expect(
        screen.getByRole('button', {
          name: /Now Playing: Mistborn: The Final Empire/i,
        })
      ).toBeInTheDocument()
    );
    await user.click(
      screen.getByRole('button', {
        name: /Now Playing: Mistborn: The Final Empire/i,
      })
    );

    const npDownloadBtn = await screen.findByRole('button', {
      name: /Download for offline/i,
    });
    await user.click(npDownloadBtn);

    await waitFor(() => {
      expect(
        screen.getByRole('button', { name: /^Downloaded$/i })
      ).toBeInTheDocument();
    });

    // Go offline, unmount and remount app to verify offline shell + snapshot + offline playback fallback
    unmount();
    setNavigatorOnline(false);
    fetchMock.mockImplementation(async () => {
      throw new TypeError('Failed to fetch');
    });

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

    // Play downloaded book offline from Saved -> falls back to cached PlaybackSession
    await user.click(screen.getByRole('button', { name: 'Saved' }));
    await user.click(
      await screen.findByRole('button', {
        name: /Play Mistborn: The Final Empire offline/i,
      })
    );
    await waitFor(() =>
      expect(
        screen.getByRole('button', {
          name: /Now Playing: Mistborn: The Final Empire/i,
        })
      ).toBeInTheDocument()
    );
    await user.click(
      screen.getByRole('button', {
        name: /Now Playing: Mistborn: The Final Empire/i,
      })
    );

    // Skip forward while offline -> queues playback_progress mutation
    await user.click(
      screen.getByRole('button', { name: /Forward 30 seconds/i })
    );

    // Reconnect: restore fetch and fire 'online' event
    fetchMock.mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === '/api/items/item-1/progress') {
        if (init?.method !== 'POST') return Response.json({ progress: null });
        reconnectWrites++;
        if (reconnectWrites === 1) return Response.json({}, { status: 502 });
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
      expect(syncPayload).not.toBeNull();
    });

    const synced = syncPayload as { preferences: UserPreferences };
    expect(synced.preferences.theme).toBe('light');
    expect(reconnectWrites).toBe(2);
  });

  it('does not flip into offline mode on a single transient failure when health confirmation succeeds, and flips offline only when confirmation fails', async () => {
    const user = userEvent.setup();
    setNavigatorOnline(true);

    const prefs: UserPreferences = {
      theme: 'dark',
      defaultSpeed: 1,
      skipForwardSeconds: 30,
      skipBackSeconds: 15,
      updatedAt: 1000,
    };

    let syncShouldFail = true;
    let healthShouldFail = false;
    let healthCalls = 0;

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
      if (url === '/api/auth/sessions') {
        return Response.json({ supported: true, sessions: [] });
      }
      if (url === '/api/health') {
        healthCalls += 1;
        if (healthShouldFail) {
          throw new TypeError('Failed to fetch');
        }
        return Response.json({ ok: true });
      }
      if (url === '/api/sync') {
        if (syncShouldFail) {
          throw new TypeError('Failed to fetch');
        }
        return Response.json({
          preferences: prefs,
          queue: { items: [], overridden: false, updatedAt: 0 },
          saved: [],
          syncedAt: Date.now(),
        } satisfies SyncReconcileResponse);
      }
      return Response.json({});
    });

    render(<App />);
    await screen.findByText('Mistborn: The Final Empire');

    await user.click(screen.getByRole('button', { name: 'Settings' }));
    expect(await screen.findByText('Profile Sync')).toBeInTheDocument();
    expect(screen.queryByText('Offline')).toBeNull();

    // 1. Single transient fetch failure (/api/sync fails) while /api/health succeeds -> stays online
    await user.click(screen.getByRole('button', { name: /Sync Now/i }));
    await waitFor(() => {
      expect(healthCalls).toBe(1);
    });
    expect(screen.queryByText('Offline')).toBeNull();

    // 2. Spurious browser 'offline' event while /api/health succeeds -> stays online
    await act(async () => {
      window.dispatchEvent(new Event('offline'));
    });
    await waitFor(() => {
      expect(healthCalls).toBe(2);
    });
    expect(screen.queryByText('Offline')).toBeNull();

    // 3. Confirmed failure (/api/sync AND /api/health both fail) -> flips to offline mode
    healthShouldFail = true;
    await user.click(screen.getByRole('button', { name: /Sync Now/i }));
    await waitFor(() => {
      expect(screen.getByText('Offline')).toBeInTheDocument();
    });

    // 4. Subsequent successful request recovers online state
    healthShouldFail = false;
    syncShouldFail = false;
    await user.click(screen.getByRole('button', { name: /Sync Now/i }));
    await waitFor(() => {
      expect(screen.queryByText('Offline')).toBeNull();
    });
  });
});

describe('Queue Auto-Download on Wi-Fi & Smart Finished Cleanup', () => {
  function setNavigatorConnection(connection: Record<string, unknown> | undefined) {
    const value = connection
      ? Object.assign(new EventTarget(), connection)
      : undefined;
    Object.defineProperty(navigator, 'connection', {
      configurable: true,
      value,
    });
  }

  afterEach(() => {
    setNavigatorOnline(true);
    setNavigatorConnection(undefined);
    localStorage.clear();
    vi.restoreAllMocks();
  });

  it('auto-downloads the next owned PlayQueueItem near end on Wi-Fi while avoiding cellular and updates Settings storage usage', async () => {
    const user = userEvent.setup();
    const { mockCache } = makeMockCacheStorage();
    setNavigatorOnline(true);
    setNavigatorConnection({ type: 'cellular', effectiveType: '4g' });
    localStorage.clear();

    let prefs: UserPreferences = {
      theme: 'dark',
      defaultSpeed: 1,
      skipForwardSeconds: 30,
      skipBackSeconds: 15,
      autoFinishNearEnd: true,
      autoDownloadNextOnWifi: false,
      autoRemoveFinishedDownload: false,
      updatedAt: 1000,
    };

    const nextBook = {
      id: 'brandonsanderson::wordsofradiance',
      title: 'Words of Radiance',
      subtitle: null,
      authors: ['Brandon Sanderson'],
      series: [{ title: 'Mistborn', seq: '2' }],
      summary: null,
      coverUrl: '/api/covers/item-2',
      inLibrary: true,
      libraryItemId: 'item-2',
      defaultEdition: {
        asins: ['B00HWF0MHW'],
        primaryAsin: 'B00HWF0MHW',
        title: 'Words of Radiance',
        narrators: ['Michael Kramer'],
        isGraphicAudio: false,
        isUnabridged: true,
        isUsaRegion: true,
        releaseDate: '2014-03-04',
        minutes: 2880,
        partCount: 1,
        coverUrl: '/api/covers/item-2',
        libraryItemId: 'item-2',
      },
      editions: [],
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

    const nextDownloadSession: PlaybackSession = {
      sessionId: 'sess-dl-2',
      libraryItemId: 'item-2',
      title: 'Words of Radiance',
      authorName: 'Brandon Sanderson',
      narratorName: 'Michael Kramer',
      coverUrl: '/api/covers/item-2',
      duration: 7200,
      currentTime: 0,
      chapters: [{ id: 0, start: 0, end: 7200, title: 'Chapter 1' }],
      tracks: [
        {
          index: 0,
          ino: 'ino-2',
          startOffset: 0,
          duration: 7200,
          mimeType: 'audio/mp4',
          streamUrl: '/api/player/stream/item-2/ino-2',
          sizeBytes: 2048,
        },
      ],
    };

    const downloadSessionCalls: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === '/api/auth/me') {
        return Response.json({ user: { id: 'u1', username: 'alice', type: 'user' } });
      }
      if (url === '/api/preferences') {
        if (init?.method === 'PUT') {
          const patch = JSON.parse(String(init.body ?? '{}')) as Partial<UserPreferences>;
          prefs = { ...prefs, ...patch, updatedAt: Date.now() };
        }
        return Response.json({ preferences: prefs });
      }
      if (url === '/api/saved') return Response.json({ items: [] });
      if (url === '/api/queue') {
        return Response.json({
          items: [
            {
              book: nextBook,
              edition: nextBook.defaultEdition,
              addedAt: 1000,
              source: 'manual',
            },
          ],
          overridden: true,
          updatedAt: 1000,
        } satisfies PlayQueueState);
      }
      if (url === '/api/home') return Response.json(makeHomeFeed());
      if (url === '/api/player/item-1/play' && init?.method === 'POST') {
        return Response.json({ session: liveSession });
      }
      if (url === '/api/player/item-2/download-session') {
        downloadSessionCalls.push(url);
        return Response.json({ session: nextDownloadSession });
      }
      if (url === '/api/player/download/item-2/ino-2') {
        return new Response(new Uint8Array(2048), {
          status: 200,
          headers: { 'Content-Type': 'audio/mp4', 'Content-Length': '2048' },
        });
      }
      if (url === '/api/covers/item-2') {
        return new Response(new Uint8Array([1, 2]), { status: 200 });
      }
      return Response.json({});
    });

    const { container } = render(<App />);

    await screen.findByText('Mistborn: The Final Empire');
    await user.click(screen.getByRole('button', { name: 'Settings' }));
    await user.click(
      screen.getByRole('checkbox', {
        name: /auto-download next queued book on wi-fi/i,
      })
    );

    await user.click(screen.getByRole('button', { name: 'Home' }));
    await user.click(screen.getByText('Mistborn: The Final Empire'));
    const dialog = await screen.findByRole('dialog', {
      name: 'Mistborn: The Final Empire',
    });
    await user.click(within(dialog).getByRole('button', { name: /^Play$/i }));

    const audio = await waitFor(() => {
      const el = container.querySelector('audio');
      expect(el).not.toBeNull();
      return el!;
    });

    fireEvent.loadedMetadata(audio);
    fireEvent.play(audio);
    fireEvent.playing(audio);

    // Near-end on cellular -> must NOT auto-download
    audio.currentTime = 3300;
    fireEvent.timeUpdate(audio);
    await new Promise((r) => setTimeout(r, 20));
    expect(downloadSessionCalls).toHaveLength(0);

    // Switch to Wi-Fi -> near-end auto-downloads next owned PlayQueueItem
    setNavigatorConnection({ type: 'wifi' });
    audio.currentTime = 3310;
    fireEvent.timeUpdate(audio);

    await waitFor(() => {
      expect(downloadSessionCalls).toEqual(['/api/player/item-2/download-session']);
      expect(mockCache.put).toHaveBeenCalledWith(
        '/api/player/stream/item-2/ino-2',
        expect.any(Response)
      );
    });

    // Settings reflects updated offline storage usage
    await user.click(screen.getByRole('button', { name: 'Minimize' }));
    await user.click(screen.getByRole('button', { name: 'Settings' }));
    expect(await screen.findByText(/2\.0 KB used across 1 book/i)).toBeInTheDocument();
    expect(screen.getByText('Words of Radiance')).toBeInTheDocument();
  });

  it('removes the OfflineDownloadRecord and frees Cache Storage when marking a LibraryItem finished in BookDetailModal if auto-cleanup is enabled', async () => {
    const user = userEvent.setup();
    const { mockCache, store } = makeMockCacheStorage();
    setNavigatorOnline(true);
    localStorage.clear();

    let prefs: UserPreferences = {
      theme: 'dark',
      defaultSpeed: 1,
      skipForwardSeconds: 30,
      skipBackSeconds: 15,
      autoFinishNearEnd: true,
      autoDownloadNextOnWifi: false,
      autoRemoveFinishedDownload: false,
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
          sizeBytes: 4096,
        },
      ],
    };

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === '/api/auth/me') {
        return Response.json({ user: { id: 'u1', username: 'alice', type: 'user' } });
      }
      if (url === '/api/preferences') {
        if (init?.method === 'PUT') {
          const patch = JSON.parse(String(init.body ?? '{}')) as Partial<UserPreferences>;
          prefs = { ...prefs, ...patch, updatedAt: Date.now() };
        }
        return Response.json({ preferences: prefs });
      }
      if (url === '/api/saved') return Response.json({ items: [] });
      if (url === '/api/queue') {
        return Response.json({ items: [], overridden: false, updatedAt: 0 } satisfies PlayQueueState);
      }
      if (url === '/api/home') return Response.json(makeHomeFeed());
      if (url === '/api/player/item-99/download-session') {
        return Response.json({ session: downloadSession });
      }
      if (url === '/api/player/download/item-99/ino-99') {
        return new Response(new Uint8Array(4096), {
          status: 200,
          headers: { 'Content-Type': 'audio/mp4', 'Content-Length': '4096' },
        });
      }
      if (url === '/api/covers/item-99') {
        return new Response(new Uint8Array([1, 2, 3]), { status: 200 });
      }
      if (url === '/api/items/item-99/progress/finish' && init?.method === 'POST') {
        return Response.json({ ok: true, isFinished: true });
      }
      return Response.json({});
    });

    render(<App />);

    // Download The Way of Kings first
    await user.click(await screen.findByText('The Way of Kings'));
    const dialog = await screen.findByRole('dialog', { name: 'The Way of Kings' });
    await user.click(within(dialog).getByRole('button', { name: 'Download' }));
    await waitFor(() => {
      expect(store.has('/api/player/stream/item-99/ino-99')).toBe(true);
    });

    // With auto-cleanup disabled, marking finished keeps the offline copy
    await user.click(within(dialog).getByRole('button', { name: /Mark Finished/i }));
    await waitFor(() => {
      expect(within(dialog).getByText('Marked as finished')).toBeInTheDocument();
    });
    expect(store.has('/api/player/stream/item-99/ino-99')).toBe(true);

    // Enable "Remove offline copy when finished" in Settings
    await user.click(within(dialog).getByRole('button', { name: /close/i }));
    await user.click(screen.getByRole('button', { name: 'Settings' }));
    expect(await screen.findByText(/4\.0 KB used across 1 book/i)).toBeInTheDocument();
    await user.click(
      screen.getByRole('checkbox', { name: /remove offline copy when finished/i })
    );

    // Mark finished again -> removes OfflineDownloadRecord, frees Cache Storage, updates Settings
    await user.click(screen.getByRole('button', { name: 'Home' }));
    await user.click(screen.getByText('The Way of Kings'));
    const reopened = await screen.findByRole('dialog', { name: 'The Way of Kings' });
    await user.click(within(reopened).getByRole('button', { name: /Mark Finished/i }));

    await waitFor(() => {
      expect(mockCache.delete).toHaveBeenCalledWith('/api/player/stream/item-99/ino-99');
      expect(mockCache.delete).toHaveBeenCalledWith('/api/covers/item-99');
      expect(store.size).toBe(0);
    });

    await user.click(within(reopened).getByRole('button', { name: /close/i }));
    await user.click(screen.getByRole('button', { name: 'Settings' }));
    expect(await screen.findByText(/0 B used across 0 books/i)).toBeInTheDocument();
    expect(screen.queryByText('The Way of Kings')).not.toBeInTheDocument();
  });

  it('automatically removes the OfflineDownloadRecord and refreshes Settings storage when playback finishes', async () => {
    const user = userEvent.setup();
    const { mockCache, store } = makeMockCacheStorage();
    setNavigatorOnline(true);
    localStorage.clear();

    const prefs: UserPreferences = {
      theme: 'dark',
      defaultSpeed: 1,
      skipForwardSeconds: 30,
      skipBackSeconds: 15,
      autoFinishNearEnd: true,
      autoDownloadNextOnWifi: false,
      autoRemoveFinishedDownload: true,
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

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === '/api/auth/me') {
        return Response.json({ user: { id: 'u1', username: 'alice', type: 'user' } });
      }
      if (url === '/api/preferences') return Response.json({ preferences: prefs });
      if (url === '/api/saved') return Response.json({ items: [] });
      if (url === '/api/queue') {
        return Response.json({ items: [], overridden: false, updatedAt: 0 } satisfies PlayQueueState);
      }
      if (url === '/api/home') return Response.json(makeHomeFeed());
      if (url === '/api/player/item-1/play' && init?.method === 'POST') {
        return Response.json({ session: liveSession });
      }
      if (url === '/api/player/item-1/download-session') {
        return Response.json({ session: { ...liveSession, sessionId: 'offline-item-1' } });
      }
      if (url === '/api/player/download/item-1/ino-1') {
        return new Response(new Uint8Array(1024), {
          status: 200,
          headers: { 'Content-Type': 'audio/mp4', 'Content-Length': '1024' },
        });
      }
      if (url === '/api/covers/item-1') {
        return new Response(new Uint8Array([1, 2]), { status: 200 });
      }
      return Response.json({});
    });

    const { container } = render(<App />);

    // Play and download Mistborn
    await user.click(await screen.findByText('Mistborn: The Final Empire'));
    const dialog = await screen.findByRole('dialog', { name: 'Mistborn: The Final Empire' });
    await user.click(within(dialog).getByRole('button', { name: 'Download' }));
    await waitFor(() => {
      expect(store.has('/api/player/stream/item-1/ino-1')).toBe(true);
    });
    await user.click(within(dialog).getByRole('button', { name: /^Play$/i }));

    const audio = await waitFor(() => {
      const el = container.querySelector('audio');
      expect(el).not.toBeNull();
      return el!;
    });
    fireEvent.loadedMetadata(audio);
    fireEvent.play(audio);
    fireEvent.playing(audio);
    fireEvent.ended(audio);

    await waitFor(() => {
      expect(mockCache.delete).toHaveBeenCalledWith('/api/player/stream/item-1/ino-1');
      expect(mockCache.delete).toHaveBeenCalledWith('/api/covers/item-1');
      expect(store.size).toBe(0);
    });

    await user.click(screen.getByRole('button', { name: 'Minimize' }));
    await user.click(screen.getByRole('button', { name: 'Settings' }));
    expect(await screen.findByText(/0 B used across 0 books/i)).toBeInTheDocument();
  });
});
