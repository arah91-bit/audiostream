import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  BrowseCategoryResponse,
  BrowseFeed,
  CatalogBook,
  GrabJob,
  HomeFeed,
  PlaybackSession,
  PlayQueueState,
  SavedBook,
  UserPreferences,
} from '@audiostream/shared';
import { App } from './App';
import { enqueueOfflineMutation, readOfflineMutations, setLastKnownUser, writeOfflineSnapshot } from './offline/offlineStore';

afterEach(async () => {
  // Let the unmounted player's final sync and close use this test's fetch mock.
  await act(async () => cleanup());
  vi.unstubAllGlobals();
});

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
    listeningHistory: [{
      id: 'history-1', title: 'A Previous Listen', authorName: 'Jane Doe',
      subtitle: null, narratorName: null, seriesName: null, duration: 1200,
      coverUrl: '/api/covers/history-1', progress: null,
    }],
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
            coverUrl: '/api/covers/cat-1',
            inLibrary: true,
            libraryItemId: 'item-99',
            defaultEdition: {
              asins: ['B003ZWFO7E'],
              primaryAsin: 'B003ZWFO7E',
              title: 'The Way of Kings',
              narrators: ['Michael Kramer', 'Kate Reading'],
              isGraphicAudio: false,
              isUnabridged: true,
              isUsaRegion: true,
              releaseDate: '2010-08-31',
              minutes: 2700,
              partCount: 1,
              coverUrl: '/api/covers/cat-1',
              libraryItemId: 'item-99',
            },
            editions: [
              {
                asins: ['B003ZWFO7E'],
                primaryAsin: 'B003ZWFO7E',
                title: 'The Way of Kings',
                narrators: ['Michael Kramer', 'Kate Reading'],
                isGraphicAudio: false,
                isUnabridged: true,
                isUsaRegion: true,
                releaseDate: '2010-08-31',
                minutes: 2700,
                partCount: 1,
                coverUrl: '/api/covers/cat-1',
                libraryItemId: 'item-99',
              },
            ],
          },
        ],
      },
      {
        id: 'new-releases',
        title: 'New Releases',
        items: [
          {
            id: 'brandon sanderson::the well of ascension',
            title: 'The Well of Ascension',
            subtitle: null,
            authors: ['Brandon Sanderson'],
            series: [{ title: 'Mistborn', seq: '2' }],
            summary: '<p>Book two of Mistborn.</p>',
            coverUrl: null,
            inLibrary: false,
            libraryItemId: null,
            defaultEdition: {
              asins: ['B002V0Q002'],
              primaryAsin: 'B002V0Q002',
              title: 'The Well of Ascension',
              narrators: ['Michael Kramer'],
              isGraphicAudio: false,
              isUnabridged: true,
              isUsaRegion: true,
              releaseDate: '2007-08-21',
              minutes: 1500,
              partCount: 1,
              coverUrl: null,
              libraryItemId: null,
            },
            editions: [],
          },
        ],
      },
    ],
  };
}

function makePlaybackSession(): PlaybackSession {
  return {
    sessionId: 'sess-1',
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
        mimeType: 'audio/mpeg',
        streamUrl: '/api/player/stream/item-1/ino-1',
      },
    ],
  };
}

function stubApiFetch(initialPrefs?: Partial<UserPreferences>, userType = 'user') {
  let prefs: UserPreferences = {
    theme: 'dark',
    defaultSpeed: 1,
    skipForwardSeconds: 30,
    skipBackSeconds: 15,
    updatedAt: 0,
    ...initialPrefs,
  };
  let saved: SavedBook[] = [];

  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input.toString();

    if (url === '/api/auth/me') {
      return new Response(
        JSON.stringify({ user: { id: 'u1', username: 'alice', type: userType } }),
        { status: 200 }
      );
    }

    if (url === '/api/auth/sessions') return Response.json({ supported: false, sessions: [] });

    if (url === '/api/preferences' && (!init?.method || init.method === 'GET')) {
      return new Response(JSON.stringify({ preferences: prefs }), { status: 200 });
    }

    if (url === '/api/preferences' && init?.method === 'PUT') {
      const patch = JSON.parse(String(init.body ?? '{}')) as Partial<UserPreferences>;
      prefs = { ...prefs, ...patch, updatedAt: Date.now() };
      return new Response(JSON.stringify({ preferences: prefs }), { status: 200 });
    }

    if (url === '/api/home') {
      return new Response(JSON.stringify(makeHomeFeed()), { status: 200 });
    }
    if (url === '/api/browse') return Response.json({ categories: [], sections: makeHomeFeed().discoverRows });

    if (url === '/api/saved' && (!init?.method || init.method === 'GET')) {
      return new Response(JSON.stringify({ items: saved }), { status: 200 });
    }

    if (url === '/api/saved' && init?.method === 'POST') {
      const { book } = JSON.parse(String(init.body ?? '{}')) as { book: CatalogBook };
      const now = Date.now();
      const existing = saved.find((s) => s.id === book.id);
      const item: SavedBook = existing
        ? { ...existing, book, isBookmarked: true, updatedAt: now }
        : {
            id: book.id,
            book,
            isBookmarked: true,
            unstartedGrab: null,
            savedAt: now,
            updatedAt: now,
          };
      saved = [item, ...saved.filter((s) => s.id !== book.id)];
      return new Response(JSON.stringify({ item }), { status: 200 });
    }

    if (url.startsWith('/api/saved/') && init?.method === 'DELETE') {
      const bookId = decodeURIComponent(url.slice('/api/saved/'.length));
      const existing = saved.find((s) => s.id === bookId);
      if (existing?.unstartedGrab) {
        const updated: SavedBook = { ...existing, isBookmarked: false };
        saved = saved.map((s) => (s.id === bookId ? updated : s));
        return new Response(JSON.stringify({ ok: true, item: updated }), { status: 200 });
      }
      saved = saved.filter((s) => s.id !== bookId);
      return new Response(JSON.stringify({ ok: true, item: null }), { status: 200 });
    }

    if (url === '/api/jobs/grab' && init?.method === 'POST') {
      const { title, asins, book } = JSON.parse(String(init.body ?? '{}')) as {
        title: string;
        asins: string[];
        book?: CatalogBook;
      };
      const job: GrabJob = {
        id: 'job-1',
        title,
        asins,
        status: 'searching',
        progress: 0,
        message: 'Searching for audiobook…',
        libraryItemId: null,
      };
      if (book) {
        const now = Date.now();
        const existing = saved.find((s) => s.id === book.id);
        const item: SavedBook = existing
          ? { ...existing, unstartedGrab: job, updatedAt: now }
          : {
              id: book.id,
              book,
              isBookmarked: false,
              unstartedGrab: job,
              savedAt: now,
              updatedAt: now,
            };
        saved = [item, ...saved.filter((s) => s.id !== book.id)];
      }
      return new Response(JSON.stringify({ job }), { status: 200 });
    }

    if (url === '/api/series/The%20Stormlight%20Archive') {
      return new Response(
        JSON.stringify({
          series: 'The Stormlight Archive',
          items: [
            {
              ...makeHomeFeed().discoverRows[0].items[0],
              progress: {
                currentTime: 3600,
                duration: 3600,
                progress: 1,
                isFinished: true,
                lastUpdate: 1700000000,
              },
            },
            {
              id: 'brandonsanderson::wordsofradiance',
              title: 'Words of Radiance',
              subtitle: null,
              authors: ['Brandon Sanderson'],
              series: [{ title: 'The Stormlight Archive', seq: '2' }],
              summary: null,
              coverUrl: null,
              inLibrary: false,
              libraryItemId: null,
              defaultEdition: {
                asins: ['B00HWF0MHW'],
                primaryAsin: 'B00HWF0MHW',
                title: 'Words of Radiance',
                narrators: ['Michael Kramer', 'Kate Reading'],
                isGraphicAudio: false,
                isUnabridged: true,
                isUsaRegion: true,
                releaseDate: '2014-03-04',
                minutes: 2880,
                partCount: 1,
                coverUrl: null,
                libraryItemId: null,
              },
              editions: [],
              progress: null,
            },
          ],
        }),
        { status: 200 }
      );
    }

    if (url === '/api/authors/Brandon%20Sanderson') {
      return new Response(
        JSON.stringify({
          author: 'Brandon Sanderson',
          items: [
            {
              ...makeHomeFeed().discoverRows[0].items[0],
            },
            {
              id: 'brandonsanderson::elantris',
              title: 'Elantris',
              subtitle: null,
              authors: ['Brandon Sanderson'],
              series: [],
              summary: null,
              coverUrl: null,
              inLibrary: false,
              libraryItemId: null,
              defaultEdition: {
                asins: ['B002V8KYM0'],
                primaryAsin: 'B002V8KYM0',
                title: 'Elantris',
                narrators: ['Jack Garrett'],
                isGraphicAudio: false,
                isUnabridged: true,
                isUsaRegion: true,
                releaseDate: '2005-04-21',
                minutes: 1620,
                partCount: 1,
                coverUrl: null,
                libraryItemId: null,
              },
              editions: [],
              progress: null,
            },
          ],
        }),
        { status: 200 }
      );
    }

    if (url === '/api/player/item-1/play' && init?.method === 'POST') {
      return new Response(JSON.stringify({ session: makePlaybackSession() }), {
        status: 200,
      });
    }

    if (url === '/api/player/abs-item-77/play' && init?.method === 'POST') {
      saved = saved.filter((s) => s.unstartedGrab?.libraryItemId !== 'abs-item-77');
      return new Response(
        JSON.stringify({
          session: { ...makePlaybackSession(), libraryItemId: 'abs-item-77' },
        }),
        { status: 200 }
      );
    }

    return new Response(JSON.stringify({}), { status: 200 });
  });

  vi.stubGlobal('fetch', fetchMock);
  return { fetchMock, getPrefs: () => prefs };
}

describe('Live Audiobookshelf updates', () => {
  it('moves a paused player to newer progress from another session and leaves it paused', async () => {
    const stream = { close: vi.fn(), onmessage: null as ((event: MessageEvent) => void) | null };
    vi.stubGlobal('EventSource', function () { return stream; });
    stubApiFetch();
    const listener = userEvent.setup();
    const { container } = render(<App />);

    await listener.click(await screen.findByRole('button', { name: 'Mistborn: The Final Empire' }));
    const details = screen.getByRole('dialog', { name: /Mistborn: The Final Empire/i });
    await listener.click(within(details).getByRole('button', { name: /^play$/i }));
    const audio = await waitFor(() => {
      const element = container.querySelector('audio');
      expect(element).not.toBeNull();
      return element!;
    });
    fireEvent.loadedMetadata(audio);
    expect(audio.currentTime).toBe(900);
    const emit = (currentTime: number, lastUpdate: number, sessionId = 'other') => {
      act(() => stream.onmessage?.(new MessageEvent('message', {
        data: JSON.stringify({ type: 'progress', libraryItemId: 'item-1', currentTime, lastUpdate, isFinished: false, sessionId }),
      })));
    };

    emit(1020, 200, 'sess-1');
    expect(audio.currentTime).toBe(900);
    emit(970, 200);
    expect(audio.currentTime).toBe(970);
    expect(audio.paused).toBe(true);

    emit(1020, 100);
    emit(700, 300);
    expect(audio.currentTime).toBe(970);

    Object.defineProperty(audio, 'paused', { value: false });
    fireEvent.play(audio);
    emit(1020, 300);
    expect(audio.currentTime).toBe(970);
  });

  it('reopens a closed stream and refreshes changes missed while the BFF was unavailable', async () => {
    class Stream {
      static CLOSED = 2;
      readyState = 2;
      onmessage: ((event: MessageEvent) => void) | null = null;
      onerror: (() => void) | null = null;
      close = vi.fn();

      constructor() {
        streams.push(this);
      }
    }
    const streams: Stream[] = [];
    vi.stubGlobal('EventSource', Stream);
    const { fetchMock } = stubApiFetch();
    const otherRequests = fetchMock.getMockImplementation()!;
    const feed = makeHomeFeed();
    let home = feed;
    fetchMock.mockImplementation((input, init) => input === '/api/home'
      ? Promise.resolve(Response.json(home))
      : otherRequests(input, init));

    render(<App />);
    expect(await screen.findByRole('heading', { name: 'Continue Listening' })).toBeInTheDocument();
    act(() => streams[0].onerror?.());
    expect(streams[0].close).toHaveBeenCalledOnce();
    home = { ...feed, continueListening: [] };
    await waitFor(() => expect(streams).toHaveLength(2), { timeout: 3000 });
    act(() => streams[1].onmessage?.(new MessageEvent('message', { data: '{"type":"resync"}' })));
    await waitFor(() => expect(screen.queryByRole('heading', { name: 'Continue Listening' })).not.toBeInTheDocument());
  });

  it('refreshes Continue Listening after progress and library events and closes the stream on unmount', async () => {
    const stream = { close: vi.fn(), onmessage: null as ((event: MessageEvent) => void) | null };
    const eventSource = vi.fn(function () { return stream; });
    vi.stubGlobal('EventSource', eventSource);
    const { fetchMock } = stubApiFetch();
    const otherRequests = fetchMock.getMockImplementation()!;
    const home = makeHomeFeed();
    let latest: HomeFeed = home;
    fetchMock.mockImplementation((input, init) => input === '/api/home'
      ? Promise.resolve(Response.json(latest))
      : otherRequests(input, init));

    const { unmount } = render(<App />);
    const title = 'Mistborn: The Final Empire';
    await screen.findByRole('button', { name: title });
    expect(eventSource).toHaveBeenCalledWith('/api/events?userId=u1');

    latest = { ...home, continueListening: [] };
    act(() => stream.onmessage?.(new MessageEvent('message', {
      data: JSON.stringify({ type: 'progress', libraryItemId: 'item-1', currentTime: 3600, lastUpdate: 1700000000001, isFinished: true }),
    })));
    await waitFor(() => expect(screen.queryByRole('heading', { name: 'Continue Listening' })).not.toBeInTheDocument());

    latest = home;
    act(() => stream.onmessage?.(new MessageEvent('message', { data: '{"type":"library"}' })));
    expect(await screen.findByRole('button', { name: title })).toBeInTheDocument();

    unmount();
    expect(stream.close).toHaveBeenCalledOnce();
  });
});

describe('Finished audiobook playback', () => {
  async function playContinueListeningBook(user: ReturnType<typeof userEvent.setup>, container: HTMLElement) {
    await user.click(await screen.findByRole('button', { name: 'Mistborn: The Final Empire' }));
    const detail = await screen.findByRole('dialog', { name: /Mistborn: The Final Empire/i });
    await user.click(within(detail).getByRole('button', { name: /^play$/i }));
    const audio = await waitFor(() => {
      const element = container.querySelector('audio');
      expect(element).toBeInTheDocument();
      return element!;
    });
    fireEvent.loadedMetadata(audio);
    fireEvent.play(audio);
    fireEvent.playing(audio);
    return audio;
  }

  it.each([
    { title: 'Closing Credits', time: 3350, endpoint: 'sync' },
    { title: 'Chapter 20', time: 3560, endpoint: 'sync' },
    { title: 'Outro', time: 3450, endpoint: 'close' },
  ])('marks a LibraryItem finished when playback stops at $time in $title', async ({ title, time, endpoint }) => {
    const { fetchMock } = stubApiFetch();
    const handleOtherRequests = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) => {
      if (input === '/api/player/item-1/play') {
        return Response.json({
          session: {
            ...makePlaybackSession(),
            chapters: [
              { id: 0, start: 0, end: 3300, title: 'Chapter 1' },
              { id: 1, start: 3300, end: 3600, title },
            ],
          },
        });
      }
      return handleOtherRequests(input, init);
    });

    const user = userEvent.setup();
    const { container } = render(<App />);
    const audio = await playContinueListeningBook(user, container);
    audio.currentTime = time;
    fireEvent.timeUpdate(audio);
    if (endpoint === 'close') {
      fireEvent(window, new PageTransitionEvent('pagehide', { persisted: false }));
    } else {
      fireEvent.pause(audio);
    }

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        `/api/player/session/sess-1/${endpoint}`,
        expect.objectContaining({
          method: 'POST',
          body: expect.stringContaining('"finishedLibraryItemId":"item-1"'),
        })
      );
      expect(screen.queryByRole('heading', { name: 'Continue Listening' })).not.toBeInTheDocument();
    });
  });

  it.each(['pause', 'close'])('queues completion when the listener goes offline before a near-end %s', async (action) => {
    stubApiFetch();
    const user = userEvent.setup();
    const { container } = render(<App />);
    const audio = await playContinueListeningBook(user, container);
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    audio.currentTime = 3560;
    fireEvent.timeUpdate(audio);
    if (action === 'close') {
      fireEvent(window, new PageTransitionEvent('pagehide', { persisted: false }));
    } else {
      fireEvent.pause(audio);
    }

    const checkpoint = { currentTime: 3560, isFinished: true };
    expect(readOfflineMutations('u1')).toContainEqual(expect.objectContaining({
      libraryItemId: 'item-1',
      sessionId: 'sess-1',
      ...(action === 'close'
        ? { type: 'playback_close', checkpoint: expect.objectContaining(checkpoint) }
        : { type: 'playback_progress', ...checkpoint }),
    }));
    expect(screen.queryByRole('heading', { name: 'Continue Listening' })).not.toBeInTheDocument();
  });

  it('keeps paused near-end playback in Continue Listening when the listener turns off auto-finish', async () => {
    const { fetchMock, getPrefs } = stubApiFetch();
    const user = userEvent.setup();
    const { container } = render(<App />);
    await screen.findByRole('heading', { name: 'Continue Listening' });
    await user.click(screen.getByRole('button', { name: /^settings$/i }));

    const autoFinish = screen.getByRole('checkbox', { name: /auto-finish near the end/i });
    expect(autoFinish).toBeChecked();
    await user.click(autoFinish);
    expect(autoFinish).not.toBeChecked();
    expect(getPrefs().autoFinishNearEnd).toBe(false);

    await user.click(screen.getByRole('button', { name: /^home$/i }));
    const audio = await playContinueListeningBook(user, container);
    audio.currentTime = 3560;
    fireEvent.timeUpdate(audio);
    fireEvent.pause(audio);

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/player/session/sess-1/sync',
        expect.objectContaining({
          method: 'POST',
          body: expect.not.stringContaining('finishedLibraryItemId'),
        })
      );
    });
    expect(screen.getByRole('heading', { name: 'Continue Listening' })).toBeInTheDocument();
  });
});

describe('App phone-first shell, navigation, and themes', () => {
  it.each(['admin', 'root'])('links to the connection dashboard for an Audiobookshelf %s', async (type) => {
    stubApiFetch(undefined, type);
    render(<App />);
    expect(await screen.findByRole('link', { name: 'Dashboard' })).toHaveAttribute('href', '/setup');
  });

  it('opens Saved from primary navigation and shows the listener shelves on Home', async () => {
    stubApiFetch();
    const user = userEvent.setup();

    render(<App />);

    const nav = await screen.findByRole('navigation', { name: /primary/i });
    expect(nav).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Dashboard' })).not.toBeInTheDocument();

    expect(screen.getByRole('button', { name: /^home$/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^browse$/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /now playing/i })).toBeInTheDocument();
    expect(within(nav).getByRole('button', { name: /^saved$/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^settings$/i })).toBeInTheDocument();

    // Home shows Continue Listening
    await waitFor(() => {
      expect(screen.getByText('Continue Listening')).toBeInTheDocument();
    });

    expect(screen.getByRole('heading', { name: 'Bookmarked' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Offline Downloads' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Play Queue (0)' })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Epic Fantasy' })).not.toBeInTheDocument();

    // Switch to Browse -> shows search input
    await user.click(screen.getByRole('button', { name: /^browse$/i }));
    expect(screen.getByPlaceholderText(/search any audiobook/i)).toBeInTheDocument();

    // Switch to Saved -> shows Saved heading
    await user.click(screen.getByRole('button', { name: 'Settings' }));
    await user.click(screen.getByRole('button', { name: 'Saved' }));
    expect(screen.getByRole('heading', { name: /^saved$/i })).toBeInTheDocument();

    // Switch to Settings -> shows Appearance & Playback Defaults
    await user.click(screen.getByRole('button', { name: /^settings$/i }));
    expect(screen.getByRole('heading', { name: /^settings$/i })).toBeInTheDocument();
    expect(screen.getByText(/appearance/i)).toBeInTheDocument();
  });

  it('saves bedtime and quick durations from Settings', async () => {
    const { fetchMock } = stubApiFetch();
    const user = userEvent.setup();
    render(<App />);
    await screen.findByRole('heading', { name: 'Continue Listening' });
    await user.click(screen.getByRole('button', { name: /^settings$/i }));
    const presets = screen.getByLabelText('Quick durations (minutes)');
    await user.clear(presets);
    await user.type(presets, '8, 25, 50');
    await user.click(screen.getByLabelText('Automatic bedtime timer'));
    fireEvent.change(screen.getByLabelText('Timer duration (minutes)'), { target: { value: '25' } });
    fireEvent.change(screen.getByLabelText('Rewind when the timer ends'), { target: { value: '30' } });
    await user.click(screen.getByRole('button', { name: 'Save sleep timer settings' }));
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith('/api/preferences', expect.objectContaining({
        method: 'PUT',
        body: JSON.stringify({ sleepTimer: {
          presetsMinutes: [8, 25, 50],
          rewindSeconds: 30,
          shakeToReset: false,
          bedtime: { start: '22:00', end: '06:00', durationMinutes: 25 },
        } }),
      }));
    });
  });

  it('configures and saves smart auto-rewind settings from Settings', async () => {
    const { fetchMock, getPrefs } = stubApiFetch();
    const user = userEvent.setup();
    render(<App />);
    await screen.findByRole('heading', { name: 'Continue Listening' });
    await user.click(screen.getByRole('button', { name: /^settings$/i }));

    const minInput = screen.getByLabelText('Minimum rewind (seconds)');
    const maxInput = screen.getByLabelText('Maximum rewind (seconds)');
    const delayInput = screen.getByLabelText('Activation delay (seconds)');
    const barrierToggle = screen.getByRole('checkbox', { name: /stay within current chapter/i });

    expect(screen.getByRole('checkbox', { name: /auto-rewind on resume/i })).toBeChecked();
    expect(barrierToggle).toBeChecked();

    fireEvent.change(minInput, { target: { value: '4' } });
    fireEvent.change(maxInput, { target: { value: '45' } });
    fireEvent.change(delayInput, { target: { value: '12' } });
    await user.click(barrierToggle);
    await user.click(screen.getByRole('button', { name: 'Save auto-rewind settings' }));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/preferences',
        expect.objectContaining({
          method: 'PUT',
          body: JSON.stringify({
            autoRewind: {
              enabled: true,
              minRewindSeconds: 4,
              maxRewindSeconds: 45,
              activationDelaySeconds: 12,
              chapterBarrier: false,
            },
          }),
        })
      );
    });
    expect(getPrefs().autoRewind).toEqual({
      enabled: true,
      minRewindSeconds: 4,
      maxRewindSeconds: 45,
      activationDelaySeconds: 12,
      chapterBarrier: false,
    });
  });

  it('follows live system appearance changes until a manual theme is selected', async () => {
    const media = Object.assign(new EventTarget(), { matches: false });
    vi.stubGlobal('matchMedia', () => media);
    const { getPrefs } = stubApiFetch({ theme: 'dark' });
    const user = userEvent.setup();

    render(<App />);
    await user.click(await screen.findByRole('button', { name: /^settings$/i }));
    const systemButton = screen.getByRole('button', { name: /^system$/i });
    await user.click(systemButton);
    await waitFor(() => expect(getPrefs().theme).toBe('system'));
    expect(systemButton).toHaveAttribute('aria-pressed', 'true');
    expect(document.documentElement.dataset.theme).toBe('dark');

    act(() => {
      media.matches = true;
      media.dispatchEvent(new Event('change'));
    });
    expect(document.documentElement.dataset.theme).toBe('light');
    expect(getPrefs().theme).toBe('system');

    await user.click(screen.getByRole('button', { name: /^light$/i }));
    act(() => {
      media.matches = false;
      media.dispatchEvent(new Event('change'));
    });
    expect(document.documentElement.dataset.theme).toBe('light');
    expect(getPrefs().theme).toBe('light');
  });

  it('loads user theme on session start and switches themes and playback defaults without reload', async () => {
    const { fetchMock, getPrefs } = stubApiFetch({ theme: 'light', defaultSpeed: 1.25 });
    const user = userEvent.setup();

    render(<App />);

    await waitFor(() => {
      expect(document.documentElement.dataset.theme).toBe('light');
      expect(document.documentElement.classList.contains('light')).toBe(true);
    });

    await user.click(screen.getByRole('button', { name: /^settings$/i }));
    await user.click(screen.getByRole('button', { name: /^dark$/i }));

    expect(document.documentElement.dataset.theme).toBe('dark');
    expect(document.documentElement.classList.contains('dark')).toBe(true);

    await waitFor(() => {
      expect(getPrefs().theme).toBe('dark');
    });

    // Update playback defaults
    await user.click(screen.getByRole('button', { name: '1.5x' }));
    const skipBackGroup = screen.getByRole('group', { name: /skip back interval/i });
    await user.click(within(skipBackGroup).getByRole('button', { name: '10s' }));
    const skipFwdGroup = screen.getByRole('group', { name: /skip forward interval/i });
    await user.click(within(skipFwdGroup).getByRole('button', { name: '45s' }));

    await waitFor(() => {
      expect(getPrefs()).toMatchObject({
        theme: 'dark',
        defaultSpeed: 1.5,
        skipBackSeconds: 10,
        skipForwardSeconds: 45,
      });
    });
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/preferences',
      expect.objectContaining({ method: 'PUT' })
    );
  });

  it('reports browser audio capabilities and plays the HLS source selected by Audiobookshelf', async () => {
    vi.spyOn(HTMLMediaElement.prototype, 'canPlayType').mockImplementation((type) =>
      ['audio/mpeg', 'application/vnd.apple.mpegurl'].includes(type) ? 'probably' : ''
    );
    vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
    vi.spyOn(HTMLMediaElement.prototype, 'readyState', 'get').mockReturnValue(HTMLMediaElement.HAVE_METADATA);
    const { fetchMock } = stubApiFetch();
    const defaultFetch = fetchMock.getMockImplementation()!;
    const opened = makePlaybackSession();
    const playlist = '/api/player/hls/session-1/access/output.m3u8';
    fetchMock.mockImplementation(async (input, init) => {
      if (input === '/api/player/item-1/play') {
        expect(JSON.parse(String(init?.body))).toEqual({ supportedMimeTypes: ['audio/mpeg'] });
        return Response.json({ session: {
          ...opened, playbackMethod: 'hls',
          tracks: [{ ...opened.tracks[0], streamUrl: playlist }],
        } });
      }
      return defaultFetch(input, init);
    });

    const user = userEvent.setup();
    const { container } = render(<App />);
    await user.click(await screen.findByRole('button', { name: 'Resume Mistborn: The Final Empire' }));
    await screen.findByRole('dialog', { name: /now playing/i });
    const audio = container.querySelector('audio')!;
    await waitFor(() => expect(audio).toHaveAttribute('src', playlist));
    fireEvent.loadedMetadata(audio);
    expect(audio.currentTime).toBe(opened.currentTime);
    fireEvent.change(screen.getByRole('slider', { name: 'Book progress' }), { target: { value: '1400' } });
    expect(audio.currentTime).toBe(1400);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
      expect.stringMatching(/\/api\/player\/session\/.*\/sync$/),
      expect.objectContaining({ body: expect.stringContaining('"currentTime":1400') }),
    ));
  });

  it('resumes from Home and keeps playback controls available in the mini-player', async () => {
    const { fetchMock } = stubApiFetch({ skipBackSeconds: 10, skipForwardSeconds: 45, defaultSpeed: 1.5 });
    const user = userEvent.setup();

    render(<App />);

    await user.click(
      await screen.findByRole('button', { name: 'Resume Mistborn: The Final Empire' })
    );

    const dialog = await screen.findByRole('dialog', { name: /now playing/i });
    expect(dialog).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /back 10 seconds/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /forward 45 seconds/i })).toBeInTheDocument();
    expect(screen.getByText('1.5x Speed')).toBeInTheDocument();

    await user.click(within(dialog).getByRole('button', { name: /minimize/i }));
    const miniPlayer = screen.getByRole('region', { name: 'Mini-player' });
    const nowPlayingBtn = within(miniPlayer).getByRole('button', {
      name: /now playing: mistborn: the final empire/i,
    });
    const thumb = nowPlayingBtn.querySelector('img');
    expect(thumb).toHaveAttribute('src', '/api/covers/item-1');
    expect(within(miniPlayer).getByRole('button', { name: 'Play' })).toBeInTheDocument();
    await user.click(within(miniPlayer).getByRole('button', { name: 'Back 10 seconds' }));
    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringMatching(/\/api\/player\/session\/.*\/sync$/),
      expect.objectContaining({ method: 'POST' })
    );
    await user.click(nowPlayingBtn);
    expect(await screen.findByRole('dialog', { name: /now playing/i })).toBeInTheDocument();
  });

  it('Home resumes the last book played even when the feed still has an older book', async () => {
    const { fetchMock } = stubApiFetch();
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) => {
      if (input === '/api/queue') return Response.json({ items: [], overridden: true, updatedAt: 1 });
      if (input === '/api/player/item-99/play') {
        return Response.json({ session: {
          ...makePlaybackSession(), libraryItemId: 'item-99', title: 'The Way of Kings', currentTime: 400,
        } });
      }
      return base(input, init);
    });

    const user = userEvent.setup();
    const { container } = render(<App />);
    await user.click(await screen.findByRole('button', { name: 'Browse' }));
    await user.click(await screen.findByRole('button', { name: /The Way of Kings/ }));
    const details = await screen.findByRole('dialog', { name: 'The Way of Kings' });
    await user.click(within(details).getByRole('button', { name: 'Play' }));
    await screen.findByRole('dialog', { name: 'Now Playing' });
    const audio = container.querySelector('audio')!;
    fireEvent.loadedMetadata(audio);
    fireEvent.play(audio);
    audio.currentTime = 411;
    fireEvent.timeUpdate(audio);
    fireEvent.pause(audio);
    await user.click(screen.getByRole('button', { name: 'Minimize' }));
    await user.click(screen.getByRole('button', { name: 'Home' }));
    const resume = screen.getByRole('button', { name: /^Resume / });
    expect(resume).toHaveAccessibleName('Resume The Way of Kings');
    await user.click(resume);
    expect(screen.getByRole('slider', { name: 'Book progress' })).toHaveValue('411');
  });

  it('Home resumes the latest play on another device when tapped during a refresh', async () => {
    const { fetchMock } = stubApiFetch();
    const base = fetchMock.getMockImplementation()!;
    let respond!: (response: Response) => void;
    const refresh = new Promise<Response>(resolve => { respond = resolve; });
    const user = userEvent.setup();
    const { container } = render(<App />);
    await screen.findByRole('button', { name: 'Resume Mistborn: The Final Empire' });
    await user.click(screen.getByRole('button', { name: 'Settings' }));
    fetchMock.mockImplementation(async (input, init) => {
      if (input === '/api/home') return refresh;
      if (input === '/api/player/item-2/play') {
        return Response.json({ session: {
          ...makePlaybackSession(), libraryItemId: 'item-2', title: 'Second Book', currentTime: 123,
        } });
      }
      return base(input, init);
    });
    await user.click(screen.getByRole('button', { name: 'Home' }));
    await user.click(screen.getByRole('button', { name: /^Resume / }));
    const feed = makeHomeFeed();
    const previous = feed.continueListening[0];
    feed.continueListening.push({
      ...previous, id: 'item-2', title: 'Second Book',
      progress: { ...previous.progress!, currentTime: 123, lastUpdate: Date.now() },
    });
    await act(async () => respond(Response.json(feed)));

    const player = await screen.findByRole('dialog', { name: 'Now Playing' });
    expect(within(player).getByText('Second Book')).toBeInTheDocument();
    const audio = container.querySelector('audio')!;
    fireEvent.loadedMetadata(audio);
    expect(audio.currentTime).toBe(123);
    expect(fetchMock).not.toHaveBeenCalledWith('/api/player/item-1/play', expect.anything());
  });

  it('Home resumes an unsynced rewind after the player closes', async () => {
    const { fetchMock } = stubApiFetch();
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) => {
      if (input === '/api/player/session/sess-1/sync') throw new TypeError('Failed to fetch');
      return base(input, init);
    });
    const user = userEvent.setup();
    const { container } = render(<App />);
    const resume = () => screen.findByRole('button', { name: 'Resume Mistborn: The Final Empire' });
    await user.click(await resume());
    await screen.findByRole('dialog', { name: 'Now Playing' });
    fireEvent.loadedMetadata(container.querySelector('audio')!);
    fireEvent.change(screen.getByRole('slider', { name: 'Book progress' }), { target: { value: '210' } });
    await user.click(screen.getByRole('button', { name: 'Close player' }));
    await user.click(await resume());
    await screen.findByRole('dialog', { name: 'Now Playing' });
    const audio = container.querySelector('audio')!;
    fireEvent.loadedMetadata(audio);
    expect(audio.currentTime).toBe(210);
  });

  it('switches audio files before resuming a newer position in a paused book', async () => {
    const { fetchMock } = stubApiFetch();
    const base = fetchMock.getMockImplementation()!;
    const feed = makeHomeFeed();
    const session = makePlaybackSession();
    const first = { ...session.tracks[0], duration: 1800 };
    const second = { ...first, index: 1, ino: 'ino-2', startOffset: 1800, streamUrl: '/api/player/stream/item-1/ino-2' };
    fetchMock.mockImplementation(async (input, init) => {
      if (input === '/api/home') return Response.json(feed);
      if (input === '/api/player/item-1/play') return Response.json({ session: { ...session, tracks: [first, second] } });
      return base(input, init);
    });
    let played: string | null = null;
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(async function(this: HTMLMediaElement) {
      played = this.getAttribute('src');
    });
    const user = userEvent.setup();
    const { container } = render(<App />);
    const resume = () => screen.findByRole('button', { name: 'Resume Mistborn: The Final Empire' });
    await user.click(await resume());
    await screen.findByRole('dialog', { name: 'Now Playing' });
    const audio = container.querySelector('audio')!;
    fireEvent.loadedMetadata(audio);
    fireEvent.play(audio);
    fireEvent.pause(audio);
    await user.click(screen.getByRole('button', { name: 'Minimize' }));
    Object.assign(feed.continueListening[0].progress!, { currentTime: 1821, lastUpdate: Date.now() });
    await user.click(await resume());
    await screen.findByRole('dialog', { name: 'Now Playing' });
    expect(played).toBe(second.streamUrl);
    fireEvent.loadedMetadata(audio);
    expect(audio.currentTime).toBe(21);
  });

  it.each(['none', 'closing', 'starting'])('saves the final position when switching books (overlapping Play during: %s)', async (overlap) => {
    const { fetchMock } = stubApiFetch();
    const defaultFetch = fetchMock.getMockImplementation()!;
    const positions = new Map([['item-1', 900], ['item-2', 400]]);
    const open = new Map<string, string>();
    const closed: string[] = [];
    const truncated: string[] = [];
    let releaseFirstClose!: () => void;
    const delayFirstClose = new Promise<void>((resolve) => { releaseFirstClose = resolve; });
    let releaseSecondPlay!: () => void;
    const delaySecondPlay = new Promise<void>((resolve) => { releaseSecondPlay = resolve; });
    let sessionCount = 0;
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      if (url === '/api/home') {
        const feed = makeHomeFeed();
        feed.continueListening.push({ ...feed.continueListening[0], id: 'item-2', title: 'Second Book' });
        return Response.json(feed);
      }
      const play = /^\/api\/player\/(item-[12])\/play$/.exec(url);
      if (play) {
        // Audiobookshelf closes the device's existing session on play.
        truncated.push(...open.keys());
        open.clear();
        const libraryItemId = play[1];
        const sessionId = `session-${++sessionCount}`;
        open.set(sessionId, libraryItemId);
        if (overlap === 'starting' && sessionId === 'session-2') await delaySecondPlay;
        return Response.json({ session: {
          ...makePlaybackSession(), sessionId, libraryItemId, currentTime: positions.get(libraryItemId),
          title: libraryItemId === 'item-2' ? 'Second Book' : 'Mistborn: The Final Empire',
        } });
      }
      const sync = /^\/api\/player\/session\/([^/]+)\/sync$/.exec(url);
      if (sync) {
        const libraryItemId = open.get(sync[1]);
        if (!libraryItemId) return new Response(null, { status: 404 });
        const { currentTime } = JSON.parse(String(init?.body));
        positions.set(libraryItemId, currentTime);
        return Response.json({ ok: true });
      }
      const close = /^\/api\/player\/session\/([^/]+)\/close$/.exec(url);
      if (close) {
        const key = close[1];
        closed.push(key);
        if (key === 'session-1') await delayFirstClose;
        const libraryItemId = open.get(key);
        if (!libraryItemId) return new Response(null, { status: 404 });
        const payload = JSON.parse(String(init?.body));
        if (payload.currentTime !== undefined) positions.set(libraryItemId, payload.currentTime);
        open.delete(key);
        return Response.json({ ok: true });
      }
      return defaultFetch(input, init);
    });

    const user = userEvent.setup();
    const { container } = render(<App />);
    await user.click(await screen.findByRole('button', { name: 'Resume Mistborn: The Final Empire' }));
    await screen.findByRole('dialog', { name: 'Now Playing' });
    const first = container.querySelector('audio')!;
    fireEvent.loadedMetadata(first);
    fireEvent.play(first);
    first.currentTime = 915;
    await user.click(screen.getByRole('button', { name: 'Minimize' }));
    await user.click(screen.getByRole('button', { name: 'Second Book' }));

    const details = await screen.findByRole('dialog', { name: 'Second Book' });
    const playSecond = within(details).getByRole('button', { name: /^Play$/i });
    await user.click(playSecond);
    if (overlap === 'closing') await user.click(playSecond);
    try {
      expect(closed).toEqual(['session-1']);
      expect(sessionCount).toBe(1);
    } finally {
      releaseFirstClose();
    }
    if (overlap === 'starting') {
      try {
        await waitFor(() => expect(sessionCount).toBe(2));
        await user.click(playSecond);
        expect(sessionCount).toBe(2);
      } finally {
        releaseSecondPlay();
      }
    }
    await screen.findByRole('dialog', { name: 'Now Playing' });
    const second = container.querySelector('audio')!;
    fireEvent.loadedMetadata(second);
    fireEvent.play(second);
    second.currentTime = 411;
    await user.click(screen.getByRole('button', { name: 'Close player' }));
    expect(await screen.findByRole('button', { name: 'Resume Second Book' })).toBeInTheDocument();
    const earlier = screen.getByRole('region', { name: 'In Progress' });
    await user.click(within(earlier).getByRole('button', { name: /Mistborn: The Final Empire/ }));
    const firstDetails = await screen.findByRole('dialog', { name: 'Mistborn: The Final Empire' });
    await user.click(within(firstDetails).getByRole('button', { name: 'Play' }));
    await screen.findByRole('dialog', { name: 'Now Playing' });
    const returned = container.querySelector('audio')!;
    fireEvent.loadedMetadata(returned);

    expect(returned.currentTime).toBe(915);
    expect(positions.get('item-2')).toBe(411);
    expect(closed).toEqual(overlap === 'starting'
      ? ['session-1', 'session-2', 'session-3']
      : ['session-1', 'session-2']);
    expect(truncated).toEqual([]);
  });

  it('navigates to dedicated Series and Author views from CatalogCard and BookDetailModal', async () => {
    const { fetchMock } = stubApiFetch();
    const user = userEvent.setup();

    render(<App />);
    await user.click(await screen.findByRole('button', { name: 'Browse' }));

    // Tapping Series link on CatalogCard opens dedicated Series view without opening detail sheet
    const seriesLink = await screen.findByRole('button', {
      name: /The Stormlight Archive #1/i,
    });
    await user.click(seriesLink);

    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(
      await screen.findByRole('heading', { name: 'The Stormlight Archive' })
    ).toBeInTheDocument();
    expect(await screen.findByText('Words of Radiance')).toBeInTheDocument();
    const finishedCard = screen.getByRole('button', { name: /The Way of Kings/i });
    expect(within(finishedCard).getByText('Finished')).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/series/The%20Stormlight%20Archive',
      expect.any(Object)
    );

    // Navigate back to Browse and tap the CatalogBook card to open the detail sheet
    await user.click(screen.getByRole('button', { name: /^Back$/i }));
    const bookTrigger = await screen.findByRole('button', {
      name: /The Way of Kings/i,
    });
    await user.click(bookTrigger);

    const dialog = await screen.findByRole('dialog', {
      name: /The Way of Kings/i,
    });
    expect(dialog).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: /^Play$/i })).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: /Mark Finished/i })).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: /Reset Progress/i })).toBeInTheDocument();

    // Tapping Author name inside BookDetailModal closes modal and opens dedicated Author view
    await user.click(
      within(dialog).getByRole('button', { name: 'Brandon Sanderson' })
    );
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(
      await screen.findByRole('heading', { name: 'Brandon Sanderson' })
    ).toBeInTheDocument();
    expect(await screen.findByText('Elantris')).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/authors/Brandon%20Sanderson',
      expect.any(Object)
    );
  });

  it('starts only the ebook request for an owned audiobook', async () => {
    const { fetchMock } = stubApiFetch();
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) => {
      if (input === '/api/ebooks' && init?.method === 'POST') {
        const { book } = JSON.parse(String(init.body));
        return Response.json({ item: { book, status: 'searching' } }, { status: 202 });
      }
      return base(input, init);
    });
    const user = userEvent.setup();

    render(<App />);
    await user.click(await screen.findByRole('button', { name: 'Browse' }));

    const bookTrigger = await screen.findByRole('button', {
      name: /The Way of Kings/i,
    });
    await user.click(bookTrigger);

    const dialog = await screen.findByRole('dialog', { name: /The Way of Kings/i });
    await user.click(within(dialog).getByRole('button', { name: /Import & Read/i }));
    expect(fetchMock).toHaveBeenCalledWith('/api/ebooks', expect.objectContaining({ method: 'POST' }));
    expect(await within(dialog).findByText(/Searching for ebook/i)).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalledWith('/api/jobs/grab', expect.anything());
  });

  it('routes playback and reading to the matching volume and keeps checkpoints out of gaps', async () => {
    const { fetchMock } = stubApiFetch();
    const base = fetchMock.getMockImplementation()!;
    const volume = (number: number, start: number, end: number) => ({
      status: 'ready',
      book: { ...makeHomeFeed().discoverRows[0].items[0], id: 'book-' + number,
        title: 'Volume title ' + number, subtitle: 'Collection', libraryItemId: 'item-1' },
      volume: { parentId: 'book-1', number, total: 4, start, end },
      asset: { format: 'epub', revision: 'asset-' + number, source: 'test' },
    });
    const items = [volume(1, 0, 750), volume(3, 900, 2500), volume(4, 2500, 3600)];
    fetchMock.mockImplementation(async (input, init) => {
      if (input === '/api/ebooks') return Response.json({ items, enabled: true });
      if (input === '/api/passages/resolve') {
        const { target, id } = JSON.parse(String(init?.body));
        // A previous volume's projection must not rewind this session.
        if (target === 'audio') return Response.json({ time: 50 });
        return Response.json({ time: id === 'book-4' ? 2500 : 10, word: id === 'book-4' ? 1 : 2 });
      }
      if (String(input).startsWith('/api/ebooks/chapters?')) return Response.json({ chapters: [
        { title: 'Opening', paragraphs: ['Where the river bends'] }, { title: 'Ending', paragraphs: ['A quiet place'] },
      ] });
      return base(input, init);
    });
    const bodies = (action: string) => fetchMock.mock.calls.filter(([url]) => url === '/api/passages/' + action)
      .map(([, init]) => JSON.parse(String(init?.body)));
    const user = userEvent.setup();
    const { container } = render(<App />);
    await user.click(await screen.findByRole('button', { name: 'Resume Mistborn: The Final Empire' }));
    const progress = await screen.findByRole('slider', { name: 'Book progress' });
    fireEvent.loadedMetadata(container.querySelector('audio')!);
    expect(bodies('resolve')).toEqual([expect.objectContaining({ id: 'book-3', target: 'audio' })]);
    expect(progress).toHaveValue('900');
    fireEvent.change(progress, { target: { value: '800' } });
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Read ebook' })).not.toBeInTheDocument());
    expect(bodies('checkpoint')).toEqual([]);

    fireEvent.change(progress, { target: { value: '2500' } });
    await user.click(await screen.findByRole('button', { name: 'Read ebook' }));
    expect(bodies('checkpoint')).toContainEqual(expect.objectContaining({
      id: 'book-4', revision: 'asset-4', position: expect.objectContaining({ kind: 'audio', value: 2500 }),
    }));
    expect(bodies('resolve').at(-1)).toMatchObject({ target: 'text', id: 'book-4', position: { value: 2500 } });
    await screen.findByText(/Where the river bends/);
    expect(screen.getByLabelText('Book text')).toHaveAttribute('data-word-position', '1');
    await user.click(screen.getByRole('button', { name: 'Listen' }));
    expect(await screen.findByText('No matching audio position for this passage.')).toBeVisible();
    expect(fetchMock.mock.calls.filter(([url]) => url === '/api/player/item-1/play')).toHaveLength(1);
    await user.click(screen.getByRole('button', { name: 'Next chapter' }));
    await user.selectOptions(screen.getByRole('combobox', { name: 'Volume' }), '1');
    await waitFor(() => expect(screen.getByLabelText('Book text')).toHaveAttribute('data-word-position', '2'));
    expect(bodies('checkpoint')).toContainEqual(expect.objectContaining({
      id: 'book-4', revision: 'asset-4', mirror: true, position: expect.objectContaining({ kind: 'text', value: 4 }),
    }));
    expect(bodies('resolve').at(-1)).toMatchObject({ target: 'text', id: 'book-1', revision: 'asset-1' });
    expect(bodies('resolve').at(-1)).not.toHaveProperty('position');
  });

  it('keeps the reader open when a standalone excerpt has no matching audio at this word', async () => {
    const { fetchMock } = stubApiFetch();
    const base = fetchMock.getMockImplementation()!;
    const item = {
      status: 'ready',
      book: { ...makeHomeFeed().discoverRows[0].items[0], id: 'one', libraryItemId: 'item-1' },
      asset: { format: 'epub', revision: 'excerpt', source: 'test' },
    };
    fetchMock.mockImplementation(async (input, init) => {
      if (input === '/api/ebooks') return Response.json({ items: [item], enabled: true });
      if (input === '/api/passages/resolve') return Response.json({
        position: { kind: 'text', value: 2, changedAt: 100 }, time: null, word: 2,
      });
      if (String(input).startsWith('/api/ebooks/chapters?')) return Response.json({ chapters: [
        { title: 'Opening', paragraphs: ['Where the river bends'] },
      ] });
      return base(input, init);
    });
    const user = userEvent.setup();
    const { container } = render(<App />);
    await user.click(await screen.findByRole('button', { name: 'Resume Mistborn: The Final Empire' }));
    await screen.findByRole('slider', { name: 'Book progress' });
    fireEvent.loadedMetadata(container.querySelector('audio')!);
    await user.click(await screen.findByRole('button', { name: 'Read ebook' }));
    await screen.findByText(/Where the river bends/);
    await user.click(screen.getByRole('button', { name: 'Listen' }));
    expect(await screen.findByText('No matching audio position for this passage.')).toBeVisible();
    expect(fetchMock.mock.calls.filter(([url]) => url === '/api/player/item-1/play')).toHaveLength(1);
  });

  it('bookmarks and unsaves a CatalogBook from BookDetailModal and displays it in the Saved tab', async () => {
    const { fetchMock } = stubApiFetch();
    const user = userEvent.setup();

    render(<App />);
    await user.click(await screen.findByRole('button', { name: 'Browse' }));

    const bookTrigger = await screen.findByRole('button', {
      name: /The Way of Kings/i,
    });
    await user.click(bookTrigger);

    const dialog = await screen.findByRole('dialog', { name: /The Way of Kings/i });
    await user.click(within(dialog).getByRole('button', { name: /^Save$/i }));

    await waitFor(() => {
      expect(
        within(dialog).getByRole('button', { name: /^Saved$/i })
      ).toBeInTheDocument();
    });
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/saved',
      expect.objectContaining({ method: 'POST' })
    );

    await user.click(within(dialog).getByRole('button', { name: /^Close$/i }));
    await user.click(screen.getByRole('button', { name: 'Home' }));
    expect(within(await screen.findByRole('region', { name: 'Bookmarked' }))
      .getByRole('button', { name: /The Way of Kings/i })).toBeInTheDocument();
    await user.click(await screen.findByRole('button', { name: 'Settings' }));
    await user.click(screen.getByRole('button', { name: 'Saved' }));

    expect(await screen.findByText('The Way of Kings')).toBeInTheDocument();
    expect(
      screen.getByRole('heading', { name: /Offline Downloads/i })
    ).toBeInTheDocument();

    // Re-open from Saved and unsave
    await user.click(
      screen.getByRole('button', { name: /The Way of Kings.*Brandon Sanderson/i })
    );
    const savedDialog = await screen.findByRole('dialog', {
      name: /The Way of Kings/i,
    });
    await user.click(within(savedDialog).getByRole('button', { name: /^Saved$/i }));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/saved/cat-1',
        expect.objectContaining({ method: 'DELETE' })
      );
    });
  });

  it('surfaces triggered GrabJob in Saved with live SSE progress, Ready state, and clears it on Play', async () => {
    const instances: Array<{
      onmessage: ((ev: MessageEvent) => void) | null;
      onerror: (() => void) | null;
      close: () => void;
    }> = [];
    class MockEventSource {
      onmessage: ((ev: MessageEvent) => void) | null = null;
      onerror: (() => void) | null = null;
      close = vi.fn();
      constructor(url: string) {
        if (url.startsWith('/api/jobs/')) instances.push(this);
      }
    }
    vi.stubGlobal('EventSource', MockEventSource);

    const unownedHome = makeHomeFeed();
    unownedHome.discoverRows[0].items[0] = {
      ...unownedHome.discoverRows[0].items[0],
      inLibrary: false,
      libraryItemId: null,
      defaultEdition: {
        ...unownedHome.discoverRows[0].items[0].defaultEdition,
        libraryItemId: null,
      },
      editions: [
        {
          ...unownedHome.discoverRows[0].items[0].editions[0],
          libraryItemId: null,
        },
      ],
    };

    const { fetchMock } = stubApiFetch();
    const baseImpl = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === '/api/saved/cat-1/imports/job-1/ready-notice') {
        return new Response(JSON.stringify({ claimed: true }), { status: 200 });
      }
      if (url === '/api/browse') {
        return Response.json({ categories: [], sections: unownedHome.discoverRows });
      }
      return baseImpl(input, init);
    });

    const user = userEvent.setup();
    render(<App />);

    await user.click(await screen.findByRole('button', { name: 'Browse' }));
    const bookTrigger = await screen.findByRole('button', {
      name: /The Way of Kings/i,
    });
    await user.click(bookTrigger);

    const dialog = await screen.findByRole('dialog', { name: /The Way of Kings/i });
    await user.click(within(dialog).getByRole('button', { name: /Import & Play/i }));

    // Close modal and switch to Saved tab
    await user.click(within(dialog).getByRole('button', { name: /^Close$/i }));
    await user.click(await screen.findByRole('button', { name: 'Settings' }));
    await user.click(screen.getByRole('button', { name: 'Saved' }));

    const main = screen.getByRole('main');
    expect(
      await within(main).findByText('The Way of Kings')
    ).toBeInTheDocument();
    expect(within(main).getByText(/Searching/i)).toBeInTheDocument();

    // Emit SSE downloading 45%
    act(() => {
      instances[0]?.onmessage?.(
        new MessageEvent('message', {
          data: JSON.stringify({
            id: 'job-1',
            title: 'The Way of Kings',
            asins: ['B003ZWFO7E'],
            status: 'downloading',
            progress: 45,
            message: 'Downloading (45%)…',
            libraryItemId: null,
          }),
        })
      );
    });

    expect(await screen.findByText(/Downloading 45%/i)).toBeInTheDocument();

    // Emit SSE ready
    act(() => {
      instances[0]?.onmessage?.(
        new MessageEvent('message', {
          data: JSON.stringify({
            id: 'job-1',
            title: 'The Way of Kings',
            asins: ['B003ZWFO7E'],
            status: 'ready',
            progress: 100,
            message: 'Ready to play!',
            libraryItemId: 'abs-item-77',
          }),
        })
      );
    });

    expect(await screen.findByText(/^Ready$/i)).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalledWith('/api/player/abs-item-77/play', expect.anything());
    const notice = await screen.findByRole('button', { name: /The Way of Kings is ready. Play/i });
    await user.click(notice);

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/player/abs-item-77/play',
        expect.objectContaining({ method: 'POST' })
      );
    });
    await waitFor(() => {
      expect(screen.queryByText(/^Ready$/i)).not.toBeInTheDocument();
    });
  });

  it.each(['foreground', 'hidden then returned', 'another book is playing'])('recovers a ready job after an SSE disconnect (%s)', async (visibility) => {
    const instances: Array<{
      onmessage: ((ev: MessageEvent) => void) | null;
      onerror: (() => void) | null;
      close: () => void;
    }> = [];
    class MockEventSource {
      onmessage: ((ev: MessageEvent) => void) | null = null;
      onerror: (() => void) | null = null;
      close = vi.fn();
      constructor(url: string) {
        if (url.startsWith('/api/jobs/')) instances.push(this);
      }
    }
    vi.stubGlobal('EventSource', MockEventSource);

    const unownedHome = makeHomeFeed();
    unownedHome.discoverRows[0].items[0] = {
      ...unownedHome.discoverRows[0].items[0],
      inLibrary: false,
      libraryItemId: null,
      defaultEdition: {
        ...unownedHome.discoverRows[0].items[0].defaultEdition,
        libraryItemId: null,
      },
      editions: [
        {
          ...unownedHome.discoverRows[0].items[0].editions[0],
          libraryItemId: null,
        },
      ],
    };

    const { fetchMock } = stubApiFetch();
    const baseImpl = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === '/api/browse') {
        return Response.json({ categories: [], sections: unownedHome.discoverRows });
      }
      if (url === '/api/saved/cat-1/imports/job-1/ready-notice') {
        return new Response(JSON.stringify({ claimed: true }), { status: 200 });
      }
      if (url === '/api/jobs/job-1') {
        return new Response(
          JSON.stringify({
            job: {
              id: 'job-1',
              title: 'The Way of Kings',
              asins: ['B003ZWFO7E'],
              status: 'ready',
              progress: 100,
              message: 'Ready to play!',
              libraryItemId: 'abs-item-77',
            },
          }),
          { status: 200 }
        );
      }
      return baseImpl(input, init);
    });

    const user = userEvent.setup();
    const { container } = render(<App />);
    let existingAudio: HTMLAudioElement | null = null;
    if (visibility === 'another book is playing') {
      await user.click(await screen.findByRole('button', { name: 'Resume Mistborn: The Final Empire' }));
      await screen.findByRole('dialog', { name: 'Now Playing' });
      existingAudio = container.querySelector('audio');
      expect(existingAudio).not.toBeNull();
      fireEvent.play(existingAudio!);
      await user.click(screen.getByRole('button', { name: 'Minimize' }));
    }

    await user.click(await screen.findByRole('button', { name: 'Browse' }));
    await user.click(
      await screen.findByRole('button', { name: /The Way of Kings/i })
    );
    const dialog = await screen.findByRole('dialog', {
      name: /The Way of Kings/i,
    });
    await user.click(
      within(dialog).getByRole('button', { name: /Import & Play/i })
    );

    // Job enters processing ("Importing into your library…"), then SSE errors/disconnects
    act(() => {
      instances[0]?.onmessage?.(
        new MessageEvent('message', {
          data: JSON.stringify({
            id: 'job-1',
            title: 'The Way of Kings',
            asins: ['B003ZWFO7E'],
            status: 'processing',
            progress: 100,
            message: 'Importing into your library…',
            libraryItemId: null,
          }),
        })
      );
    });
    expect(
      await within(dialog).findByText(/Importing into your library/i)
    ).toBeInTheDocument();

    if (visibility === 'hidden then returned') {
      const visibilityState = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
      fireEvent(document, new Event('visibilitychange'));
      visibilityState.mockRestore();
      fireEvent(document, new Event('visibilitychange'));
    }
    act(() => {
      instances[0]?.onerror?.();
    });

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith('/api/jobs/job-1', expect.anything());
    });
    if (visibility !== 'foreground') {
      expect(await within(dialog).findByRole('button', { name: /The Way of Kings is ready. Play/i })).toBeInTheDocument();
      expect(fetchMock).not.toHaveBeenCalledWith('/api/player/abs-item-77/play', expect.anything());
      expect(container.querySelector('audio')).toBe(existingAudio);
    } else {
      await screen.findByRole('dialog', { name: 'Now Playing' });
      expect(fetchMock).toHaveBeenCalledWith('/api/player/abs-item-77/play', expect.objectContaining({
        body: expect.stringContaining('"deferReadyAcknowledgement":true'),
      }));
      const readyNoticeUrl = '/api/saved/cat-1/imports/job-1/ready-notice';
      expect(fetchMock).not.toHaveBeenCalledWith(readyNoticeUrl, expect.anything());
      const audio = container.querySelector('audio');
      expect(audio).not.toBeNull();
      fireEvent.playing(audio!);
      await waitFor(() => {
        expect(fetchMock).toHaveBeenCalledWith(readyNoticeUrl, expect.objectContaining({
          body: JSON.stringify({ started: true }),
        }));
      });
      expect(screen.queryByRole('button', { name: /The Way of Kings is ready/ })).not.toBeInTheDocument();
    }
  });

  it('renders Continue Listening above listening history and shows ownership in Browse', async () => {
    stubApiFetch();
    const user = userEvent.setup();

    render(<App />);

    const continueHeading = await screen.findByRole('heading', {
      name: /Continue Listening/i,
    });
    const history = await screen.findByRole('region', { name: 'Listening History' });
    expect(continueHeading.compareDocumentPosition(history) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    const historicalBook = within(history).getByRole('button', { name: /A Previous Listen/ });
    await user.click(historicalBook);
    const historyDialog = await screen.findByRole('dialog', { name: /A Previous Listen/ });
    await user.click(within(historyDialog).getByRole('button', { name: /^Close$/ }));
    expect(screen.queryByRole('heading', { name: /Next in Mistborn/ })).not.toBeInTheDocument();

    // Recently Added is not rendered as a primary shelf
    expect(
      screen.queryByRole('heading', { name: /Recently Added/i })
    ).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Browse' }));
    await screen.findByRole('button', { name: /The Way of Kings/i });
    // inLibrary: true card shows subtle green checkmark; inLibrary: false card does not
    const inLibCard = screen
      .getByRole('button', { name: /The Way of Kings/i })
      .closest('div');
    expect(inLibCard).not.toBeNull();
    expect(
      within(inLibCard!).getByLabelText(/In Library/i)
    ).toBeInTheDocument();

    const notInLibBtn = screen.getByRole('button', {
      name: /The Well of Ascension/i,
    });
    expect(
      within(notInLibBtn).queryByLabelText(/In Library/i)
    ).not.toBeInTheDocument();

    // Tapping a discovery CatalogBook card opens its detail sheet
    await user.click(notInLibBtn);
    const dialog = await screen.findByRole('dialog', {
      name: /The Well of Ascension/i,
    });
    expect(dialog).toBeInTheDocument();
  });
});

function makeCatalogBook(overrides: Partial<CatalogBook> & { id: string; title: string }): CatalogBook {
  const { id, title, ...rest } = overrides;
  return {
    id,
    title,
    subtitle: null,
    authors: ['Andy Weir'],
    series: [],
    summary: '<p>A lone astronaut must save Earth.</p>',
    coverUrl: 'https://example.com/cover.jpg',
    inLibrary: false,
    libraryItemId: null,
    defaultEdition: {
      asins: ['B08G9PRS1K'],
      primaryAsin: 'B08G9PRS1K',
      title,
      narrators: ['Ray Porter'],
      isGraphicAudio: false,
      isUnabridged: true,
      isUsaRegion: true,
      releaseDate: '2021-05-04',
      minutes: 970,
      partCount: 1,
      coverUrl: 'https://example.com/cover.jpg',
      libraryItemId: null,
    },
    editions: [],
    ...rest,
  };
}

function stubBrowseFetch() {
  const ownedBook = makeHomeFeed().discoverRows[0].items[0];
  const unownedBook = makeCatalogBook({
    id: 'andy weir::project hail mary',
    title: 'Project Hail Mary',
    authors: ['Andy Weir'],
    inLibrary: false,
    libraryItemId: null,
  });
  const fantasyUnowned = makeCatalogBook({
    id: 'patrick rothfuss::the name of the wind',
    title: 'The Name of the Wind',
    authors: ['Patrick Rothfuss'],
    inLibrary: false,
    libraryItemId: null,
  });

  const browseFeed: BrowseFeed = {
    categories: [
      { id: 'fantasy', label: 'Fantasy', query: 'fantasy' },
      { id: 'sci-fi', label: 'Sci-Fi', query: 'science fiction' },
    ],
    sections: [
      {
        id: 'top-picks',
        kind: 'discovery',
        title: 'Top Picks',
        items: [ownedBook, unownedBook],
      },
    ],
  };

  const fantasyResponse: BrowseCategoryResponse = {
    category: { id: 'fantasy', label: 'Fantasy', query: 'fantasy' },
    items: [ownedBook, fantasyUnowned],
  };

  const fetchMock = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input.toString();

    if (url === '/api/auth/me') {
      return new Response(
        JSON.stringify({ user: { id: 'u1', username: 'alice', type: 'user' } }),
        { status: 200 }
      );
    }
    if (url === '/api/preferences') {
      return new Response(
        JSON.stringify({
          preferences: {
            theme: 'dark',
            defaultSpeed: 1,
            skipForwardSeconds: 30,
            skipBackSeconds: 15,
            updatedAt: 0,
          },
        }),
        { status: 200 }
      );
    }
    if (url === '/api/home') {
      return new Response(JSON.stringify(makeHomeFeed()), { status: 200 });
    }
    if (url === '/api/browse') {
      return new Response(JSON.stringify(browseFeed), { status: 200 });
    }
    if (url === '/api/browse/categories/fantasy') {
      return new Response(JSON.stringify(fantasyResponse), { status: 200 });
    }
    if (url.startsWith('/api/search?q=')) {
      return new Response(JSON.stringify({ items: [unownedBook] }), {
        status: 200,
      });
    }
    return new Response(JSON.stringify({}), { status: 200 });
  });

  vi.stubGlobal('fetch', fetchMock);
  return { fetchMock };
}

describe('Catalog-First Browse tab', () => {
  it('preserves failed queries for retry and keeps the clear action focused on search', async () => {
    const { fetchMock } = stubBrowseFetch();
    const original = fetchMock.getMockImplementation()!;
    let failed = true;
    fetchMock.mockImplementation(async (...args) => {
      if (String(args[0]).startsWith('/api/search?')) {
        return failed ? new Response(null, { status: 503 }) : Response.json({ items: [] });
      }
      return original(...args);
    });
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole('button', { name: 'Browse' }));
    const input = screen.getByRole('searchbox');
    await user.type(input, 'Ferry');
    const retry = await screen.findByRole('button', { name: 'Retry search' });
    expect(screen.queryByText(/No audiobooks found/)).toBeNull();
    expect(screen.queryByText('Request a recording')).toBeNull();
    expect(screen.getByRole('status')).toHaveTextContent('Search is unavailable');
    failed = false;
    await user.click(retry);
    expect(input).toHaveValue('Ferry');
    expect(await screen.findByText('No audiobooks found for "Ferry".')).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('0 results');
    await user.click(screen.getByRole('button', { name: 'Clear search' }));
    expect(input).toHaveValue('');
    expect(input).toHaveFocus();
  });

  it('keeps partial results and gives each card a single spoken title', async () => {
    const { fetchMock } = stubBrowseFetch();
    const original = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (...args) => {
      if (String(args[0]).startsWith('/api/search?')) {
        return Response.json({ items: [makeCatalogBook({ id: 'ferry', title: 'The Night Ferry' })], unavailable: ['catalog'] });
      }
      return original(...args);
    });
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole('button', { name: 'Browse' }));
    await user.type(screen.getByRole('searchbox'), 'Ferry');
    expect(await screen.findByRole('button', { name: 'Retry search' })).toBeInTheDocument();
    const card = screen.getByRole('button', { name: /The Night Ferry/ });
    expect(within(card).queryByRole('img')).toBeNull();
    expect(card).not.toHaveAccessibleName(/The Night Ferry.*The Night Ferry/);
    expect(screen.getByRole('status')).toHaveTextContent('1 result');
    expect(screen.queryByText('Request a recording')).toBeNull();
  });

  it('renders search bar, genre chips, discover sections, and subtle green inLibrary checkmarks', async () => {
    stubBrowseFetch();
    const user = userEvent.setup();

    render(<App />);

    await user.click(await screen.findByRole('button', { name: /^browse$/i }));

    expect(
      screen.getByPlaceholderText(/search any audiobook/i)
    ).toBeInTheDocument();

    expect(screen.getByRole('heading', { name: 'For You' })).toBeInTheDocument();
    expect(await screen.findByRole('heading', { name: 'Genres' })).toBeInTheDocument();
    expect(screen.getByText('Discovery picks')).toBeInTheDocument();

    // Genre chips & discover section load from /api/browse
    expect(
      await screen.findByRole('button', { name: 'Fantasy' })
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Sci-Fi' })).toBeInTheDocument();
    expect(screen.getByText('Top Picks')).toBeInTheDocument();

    // Both owned and unowned books are shown without a local-library-only wall
    expect(screen.getByText('The Way of Kings')).toBeInTheDocument();
    expect(screen.getByText('Project Hail Mary')).toBeInTheDocument();

    // Only owned book has the subtle green inLibrary checkmark
    const checks = screen.getAllByLabelText('In library');
    expect(checks).toHaveLength(1);
  });

  it('returns to For You when Browse is reopened after visiting a genre', async () => {
    stubBrowseFetch();
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole('button', { name: 'Browse' }));
    await user.click(await screen.findByRole('button', { name: 'Fantasy' }));
    await screen.findByText('The Name of the Wind');
    await user.click(screen.getByRole('button', { name: 'Home' }));
    await user.click(screen.getByRole('button', { name: 'Browse' }));
    expect(await screen.findByRole('heading', { name: 'For You' })).toBeInTheDocument();
    expect(screen.getByText('Project Hail Mary')).toBeInTheDocument();
  });

  it('keeps cached picks while refreshing Browse and ignores a late response from a previous visit', async () => {
    const { fetchMock } = stubBrowseFetch();
    const upstream = fetchMock.getMockImplementation()!;
    let visit = 0;
    let finish!: () => void;
    fetchMock.mockImplementation(async (input, init) => {
      const response = await upstream(input, init);
      if (input !== '/api/browse' || ++visit === 1) return response;
      const feed: BrowseFeed = await response.json();
      feed.sections[0].title = visit === 2 ? 'Obsolete picks' : 'Current picks';
      if (visit === 2) await new Promise<void>(resolve => { finish = resolve; });
      return Response.json(feed);
    });
    const user = userEvent.setup();
    render(<App />);
    const browse = await screen.findByRole('button', { name: 'Browse' });
    const home = screen.getByRole('button', { name: 'Home' });
    await user.click(browse);
    await screen.findByText('Top Picks');
    await user.click(home);
    await user.click(browse);
    expect(screen.getByText('Top Picks')).toBeInTheDocument();
    await user.click(home);
    await user.click(browse);
    await screen.findByText('Current picks');
    await act(async () => finish());
    expect(screen.queryByText('Obsolete picks')).toBeNull();
    expect(screen.getByText('Current picks')).toBeInTheDocument();
  });

  it('plays a For You LibraryItem immediately', async () => {
    const { fetchMock } = stubBrowseFetch();
    const upstream = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) => {
      if (input === '/api/player/item-99/play' && init?.method === 'POST') {
        return Response.json({ session: { ...makePlaybackSession(), libraryItemId: 'item-99', title: 'The Way of Kings' } });
      }
      return upstream(input, init);
    });
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole('button', { name: 'Browse' }));
    await user.click(await screen.findByRole('button', { name: /The Way of Kings/i }));
    const details = await screen.findByRole('dialog', { name: /The Way of Kings/i });
    await user.click(within(details).getByRole('button', { name: 'Play' }));
    const player = await screen.findByRole('dialog', { name: /now playing/i });
    expect(within(player).getByText('The Way of Kings')).toBeInTheDocument();
  });

  it('filters catalog by genre chip and opens CatalogBook detail sheet on tap', async () => {
    const { fetchMock } = stubBrowseFetch();
    const user = userEvent.setup();

    render(<App />);

    await user.click(await screen.findByRole('button', { name: /^browse$/i }));
    const fantasyChip = await screen.findByRole('button', { name: 'Fantasy' });
    await user.click(fantasyChip);

    expect(
      await screen.findByText('The Name of the Wind')
    ).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/browse/categories/fantasy',
      expect.anything()
    );

    // Tap unowned CatalogBook card -> opens detail sheet with Import & Play
    await user.click(
      screen.getByRole('button', { name: /The Name of the Wind/i })
    );
    const dialog = await screen.findByRole('dialog', {
      name: /The Name of the Wind/i,
    });
    expect(dialog).toBeInTheDocument();
    expect(
      within(dialog).getByRole('button', { name: /Import & Play/i })
    ).toBeInTheDocument();
  });

  it('searches full catalog and opens CatalogBook detail sheet on result tap', async () => {
    const { fetchMock } = stubBrowseFetch();
    const user = userEvent.setup();

    render(<App />);

    await user.click(await screen.findByRole('button', { name: /^browse$/i }));
    const searchInput = screen.getByPlaceholderText(/search any audiobook/i);
    await user.type(searchInput, 'Project');

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/search?q=Project',
        expect.anything()
      );
    });

    expect(fetchMock.mock.calls.map(([url]) => String(url))).not.toContain('/api/debug/telemetry');

    const resultBtn = await screen.findByRole('button', {
      name: /Project Hail Mary/i,
    });
    await user.click(resultBtn);

    const dialog = await screen.findByRole('dialog', {
      name: /Project Hail Mary/i,
    });
    expect(dialog).toBeInTheDocument();
  });

  it('prefills an editable request and lets an ordinary search finish quietly', async () => {
    const { fetchMock } = stubBrowseFetch();
    const original = fetchMock.getMockImplementation()!;
    const user = userEvent.setup();
    fetchMock.mockImplementation(async (...args) => {
      if (String(args[0]).startsWith('/api/search?')) return Response.json({ items: [] });
      if (args[0] === '/api/recording-requests') {
        const input = JSON.parse(String(args[1]?.body));
        return Response.json({
          request: { ...input, id: 'request-1', deliveryStatus: 'unavailable' },
          item: {
            id: 'request::request-1',
            book: makeCatalogBook({ id: 'request::request-1', title: input.title, authors: [input.author] }),
            unstartedGrab: null,
            isBookmarked: false,
            recordingRequest: { id: 'request-1', deliveryStatus: 'unavailable', performance: input.performance },
          },
        });
      }
      return original(...args);
    });
    render(<App />);
    await user.click(await screen.findByRole('button', { name: /^browse$/i }));
    await user.type(screen.getByRole('searchbox'), 'Sheepfarmers daughter');
    const launch = await screen.findByRole('button', { name: 'Request a recording' });
    expect(fetchMock.mock.calls.some(([url]) => url === '/api/recording-requests')).toBe(false);
    await user.click(launch);
    const title = screen.getByRole('textbox', { name: 'Title' });
    expect(title).toHaveValue('Sheepfarmers daughter');
    await user.clear(title);
    await user.type(title, "Sheepfarmer's Daughter");
    await user.type(screen.getByRole('textbox', { name: 'Author' }), 'Elizabeth Moon');
    await user.type(screen.getByRole('textbox', { name: /narrator or production/i }), 'GraphicAudio');
    await user.click(screen.getByRole('button', { name: 'Save request' }));
    expect(await screen.findByText('Added to the automatic download queue.')).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledWith('/api/recording-requests', expect.objectContaining({
      body: JSON.stringify({
        query: 'Sheepfarmers daughter',
        title: "Sheepfarmer's Daughter",
        author: 'Elizabeth Moon',
        performance: 'GraphicAudio',
      }),
    }));
    await user.click(screen.getByRole('button', { name: 'Settings' }));
    await user.click(screen.getByRole('button', { name: 'Saved' }));
    expect(await screen.findByText("Sheepfarmer's Daughter")).toBeInTheDocument();
  });

  it.each(['abs::river', 'corrected::river'])(
    'keeps the library Play action while late catalog editions arrive on card %s',
    async (fullCardId) => {
      const { fetchMock } = stubBrowseFetch();
      const baseImpl = fetchMock.getMockImplementation()!;
      const book = makeCatalogBook({ id: 'abs::river', title: 'The River’s Edge' });
      const libraryEdition = {
        ...book.defaultEdition, asins: [], primaryAsin: 'river', libraryItemId: 'river',
      };
      const libraryBook = {
        ...book, inLibrary: true, libraryItemId: 'river', defaultEdition: libraryEdition,
      };
      let finishCatalog!: (response: Response) => void;
      const catalog = new Promise<Response>((resolve) => { finishCatalog = resolve; });
      fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url === '/api/search?q=River&scope=library') return Response.json({ items: [libraryBook] });
        if (url === '/api/search?q=River') return catalog;
        return baseImpl(input);
      });

      const user = userEvent.setup();
      render(<App />);
      await user.click(await screen.findByRole('button', { name: /^browse$/i }));
      await user.type(screen.getByPlaceholderText(/search any audiobook/i), 'River');
      await user.click(await screen.findByRole('button', { name: /The River’s Edge/i }));
      const dialog = await screen.findByRole('dialog', { name: /The River’s Edge/i });
      expect(within(dialog).getByRole('button', { name: /^play$/i })).toBeEnabled();

      await act(async () => finishCatalog(Response.json({
        items: [{
          ...libraryBook,
          id: fullCardId,
          editions: [libraryEdition, { ...book.defaultEdition, narrators: ['Pat Reader'] }],
        }],
      })));
      const catalogEdition = within(dialog).getByRole('button', { name: /Pat Reader/i });
      expect(within(dialog).getByRole('button', { name: /^play$/i })).toBeEnabled();
      await user.click(catalogEdition);
      expect(within(dialog).getByRole('button', { name: /^import & play$/i })).toBeEnabled();
    },
  );

  it('removes the previous search results while looking up a new query', async () => {
    stubBrowseFetch();
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole('button', { name: /^browse$/i }));
    const input = screen.getByRole('searchbox');
    await user.type(input, 'Project');
    expect(await screen.findByRole('heading', { name: 'Results (1)' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Project Hail Mary/i })).toBeInTheDocument();

    fireEvent.change(input, { target: { value: 'Dune' } });
    expect(screen.queryByRole('button', { name: /Project Hail Mary/i })).toBeNull();
    expect(screen.getByRole('heading', { name: 'Searching…' })).toBeInTheDocument();
  });

  it('ignores stale out-of-order search responses that resolve after a newer query', async () => {
    const { fetchMock } = stubBrowseFetch();
    const baseImpl = fetchMock.getMockImplementation()!;
    let resolveSlowPrefix!: (res: Response) => void;

    fetchMock.mockImplementation((input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === '/api/search?q=H') {
        return new Promise<Response>((resolve) => {
          resolveSlowPrefix = resolve;
        });
      }
      return baseImpl(input);
    });

    const user = userEvent.setup();
    render(<App />);

    await user.click(await screen.findByRole('button', { name: /^browse$/i }));
    const searchInput = screen.getByPlaceholderText(/search any audiobook/i);

    // Type 'H' and wait for the 300ms debounce to fire /api/search?q=H
    await user.type(searchInput, 'H');
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/search?q=H',
        expect.anything()
      );
    });

    // Now type 'olly' -> newer /api/search?q=Holly resolves immediately with Project Hail Mary
    await user.type(searchInput, 'olly');
    expect(
      await screen.findByRole('button', { name: /Project Hail Mary/i })
    ).toBeInTheDocument();

    // Stale /api/search?q=H finishes late with empty items; it must NOT wipe out 'Holly' results
    await act(async () => {
      resolveSlowPrefix(
        new Response(JSON.stringify({ items: [] }), { status: 200 })
      );
    });

    expect(
      screen.getByRole('button', { name: /Project Hail Mary/i })
    ).toBeInTheDocument();
  });

  it('loads additional category pages automatically when scrolling to the bottom', async () => {
    const { fetchMock } = stubBrowseFetch();
    const baseImpl = fetchMock.getMockImplementation()!;

    const sciFiBook1 = makeCatalogBook({
      id: 'author::scifi-1',
      title: 'Dune',
      authors: ['Frank Herbert'],
    });
    const sciFiBook2 = makeCatalogBook({
      id: 'author::scifi-2',
      title: 'Hyperion',
      authors: ['Dan Simmons'],
    });

    fetchMock.mockImplementation((input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === '/api/browse/categories/sci-fi') {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              category: { id: 'sci-fi', label: 'Sci-Fi', query: 'science fiction' },
              items: [sciFiBook1],
              total: 2,
              hasMore: true,
              nextOffset: 1,
            }),
            { status: 200 }
          )
        );
      }
      if (url === '/api/browse/categories/sci-fi?offset=1') {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              category: { id: 'sci-fi', label: 'Sci-Fi', query: 'science fiction' },
              items: [sciFiBook2],
              total: 2,
              hasMore: false,
              nextOffset: 2,
            }),
            { status: 200 }
          )
        );
      }
      return baseImpl(input);
    });

    let triggerIntersect: (() => void) | null = null;
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        private cb: IntersectionObserverCallback;
        constructor(cb: IntersectionObserverCallback) {
          this.cb = cb;
        }
        observe() {
          triggerIntersect = () =>
            this.cb(
              [{ isIntersecting: true } as IntersectionObserverEntry],
              this as unknown as IntersectionObserver
            );
        }
        disconnect() {}
        unobserve() {}
      }
    );

    const user = userEvent.setup();
    render(<App />);

    await user.click(await screen.findByRole('button', { name: /^browse$/i }));
    await user.click(await screen.findByRole('button', { name: 'Sci-Fi' }));

    expect(await screen.findByText('Dune')).toBeInTheDocument();
    expect(screen.queryByText('Hyperion')).not.toBeInTheDocument();

    await act(async () => {
      triggerIntersect?.();
    });

    expect(await screen.findByText('Hyperion')).toBeInTheDocument();
    expect(screen.getByText('Dune')).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/browse/categories/sci-fi?offset=1',
      expect.anything()
    );
    vi.unstubAllGlobals();
  });

  it('loads additional search result pages automatically when scrolling to the bottom', async () => {
    const { fetchMock } = stubBrowseFetch();
    const baseImpl = fetchMock.getMockImplementation()!;

    const searchBook1 = makeCatalogBook({
      id: 'author::search-1',
      title: 'Dune Messiah',
      authors: ['Frank Herbert'],
    });
    const searchBook2 = makeCatalogBook({
      id: 'author::search-2',
      title: 'Children of Dune',
      authors: ['Frank Herbert'],
    });

    fetchMock.mockImplementation((input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === '/api/search?q=Dune') {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              items: [searchBook1],
              total: 2,
              hasMore: true,
              nextOffset: 1,
            }),
            { status: 200 }
          )
        );
      }
      if (url === '/api/search?q=Dune&offset=1') {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              items: [searchBook2],
              total: 2,
              hasMore: false,
              nextOffset: 2,
            }),
            { status: 200 }
          )
        );
      }
      return baseImpl(input);
    });

    let triggerIntersect: (() => void) | null = null;
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        private cb: IntersectionObserverCallback;
        constructor(cb: IntersectionObserverCallback) {
          this.cb = cb;
        }
        observe() {
          triggerIntersect = () =>
            this.cb(
              [{ isIntersecting: true } as IntersectionObserverEntry],
              this as unknown as IntersectionObserver
            );
        }
        disconnect() {}
        unobserve() {}
      }
    );

    const user = userEvent.setup();
    render(<App />);

    await user.click(await screen.findByRole('button', { name: /^browse$/i }));
    const searchInput = screen.getByPlaceholderText(/search any audiobook/i);
    await user.type(searchInput, 'Dune');

    expect(await screen.findByText('Dune Messiah')).toBeInTheDocument();
    expect(screen.queryByText('Children of Dune')).not.toBeInTheDocument();

    await act(async () => {
      triggerIntersect?.();
    });

    expect(await screen.findByText('Children of Dune')).toBeInTheDocument();
    expect(screen.getByText('Dune Messiah')).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/search?q=Dune&offset=1',
      expect.anything()
    );
    vi.unstubAllGlobals();
  });
});

describe('Listener actions and per-book preferences', () => {
  it('removes a book from Home Continue Listening when clicking Remove from Continue Listening in BookDetailModal', async () => {
    const { fetchMock } = stubApiFetch();
    const baseImpl = fetchMock.getMockImplementation()!;
    let removed = false;
    fetchMock.mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === '/api/items/item-1/progress/remove-from-continue-listening' && init?.method === 'POST') {
        removed = true;
        return Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: 200 }));
      }
      if (url === '/api/home') {
        const feed = makeHomeFeed();
        if (removed) feed.continueListening = [];
        return Promise.resolve(new Response(JSON.stringify(feed), { status: 200 }));
      }
      return baseImpl(input, init);
    });

    const user = userEvent.setup();
    render(<App />);

    await screen.findByRole('heading', { name: 'Continue Listening' });
    await user.click(screen.getByRole('button', { name: 'Mistborn: The Final Empire' }));

    const dialog = await screen.findByRole('dialog', { name: /Mistborn: The Final Empire/i });
    await user.click(
      within(dialog).getByRole('button', { name: /Remove from Continue Listening/i })
    );

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/items/item-1/progress/remove-from-continue-listening',
        expect.objectContaining({ method: 'POST' })
      );
    });
    await waitFor(() => {
      expect(screen.queryByRole('heading', { name: 'Continue Listening' })).not.toBeInTheDocument();
    });
  });

  it('pins and unpins SavedBooks in the Saved tab via PATCH /api/saved/:id/pin and keeps favorites at the top', async () => {
    const { fetchMock } = stubApiFetch();
    const baseImpl = fetchMock.getMockImplementation()!;
    const alphaBook: CatalogBook = {
      ...makeHomeFeed().discoverRows[0].items[0],
      id: 'alpha',
      title: 'Alpha Saved',
      authors: ['Author A'],
    };
    const zebraBook: CatalogBook = {
      ...makeHomeFeed().discoverRows[0].items[0],
      id: 'zebra',
      title: 'Zebra Saved',
      authors: ['Author Z'],
    };
    let savedList: SavedBook[] = [
      {
        id: 'alpha',
        book: alphaBook,
        isBookmarked: true,
        isPinned: false,
        pinnedAt: null,
        unstartedGrab: null,
        savedAt: 2000,
        updatedAt: 2000,
      },
      {
        id: 'zebra',
        book: zebraBook,
        isBookmarked: true,
        isPinned: false,
        pinnedAt: null,
        unstartedGrab: null,
        savedAt: 1000,
        updatedAt: 1000,
      },
    ];

    fetchMock.mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === '/api/saved' && (!init?.method || init.method === 'GET')) {
        return Promise.resolve(new Response(JSON.stringify({ items: savedList }), { status: 200 }));
      }
      if (url.startsWith('/api/saved/') && url.endsWith('/pin') && init?.method === 'PATCH') {
        const bookId = decodeURIComponent(
          url.slice('/api/saved/'.length, -'/pin'.length)
        );
        const { pinned } = JSON.parse(String(init.body ?? '{}')) as { pinned: boolean };
        const now = Date.now();
        savedList = savedList.map((s) =>
          s.id === bookId
            ? { ...s, isPinned: pinned, pinnedAt: pinned ? now : null, updatedAt: now }
            : s
        );
        const updated = savedList.find((s) => s.id === bookId)!;
        return Promise.resolve(new Response(JSON.stringify({ item: updated }), { status: 200 }));
      }
      return baseImpl(input, init);
    });

    const user = userEvent.setup();
    render(<App />);

    await screen.findByRole('button', { name: 'Mistborn: The Final Empire' });
    await user.click(screen.getByRole('button', { name: /^Saved$/i }));

    const bookmarkedRegion = await screen.findByRole('region', { name: /Bookmarked/i });
    expect(
      within(bookmarkedRegion)
        .getAllByText(/^(Alpha Saved|Zebra Saved)$/)
        .map((el) => el.textContent)
    ).toEqual(['Alpha Saved', 'Zebra Saved']);

    await user.click(
      within(bookmarkedRegion).getByRole('button', { name: 'Pin Zebra Saved' })
    );

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/saved/zebra/pin',
        expect.objectContaining({ method: 'PATCH' })
      );
    });
    expect(
      within(bookmarkedRegion)
        .getAllByText(/^(Alpha Saved|Zebra Saved)$/)
        .map((el) => el.textContent)
    ).toEqual(['Zebra Saved', 'Alpha Saved']);

    await user.click(within(bookmarkedRegion).getByRole('button', { name: 'Unpin Zebra Saved' }));
    await waitFor(() => {
      expect(savedList.find(({ id }) => id === 'zebra')?.isPinned).toBe(false);
      expect(
        within(bookmarkedRegion)
          .getAllByText(/^(Alpha Saved|Zebra Saved)$/)
          .map((el) => el.textContent)
      ).toEqual(['Alpha Saved', 'Zebra Saved']);
    });
  });

  it('persists per-LibraryItem speed memory to /api/book-settings and offline snapshot across playback sessions', async () => {
    const { fetchMock } = stubApiFetch({ defaultSpeed: 1 });
    let serverBookSpeeds: Record<string, number> = {};
    const baseImpl = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === '/api/book-settings' && (!init?.method || init.method === 'GET')) {
        return Response.json({ bookSpeeds: serverBookSpeeds });
      }
      if (url.startsWith('/api/book-settings/') && init?.method === 'PUT') {
        const itemId = decodeURIComponent(url.slice('/api/book-settings/'.length));
        const { speed } = JSON.parse(String(init.body ?? '{}')) as { speed: number | null };
        if (speed === null) {
          delete serverBookSpeeds[itemId];
        } else {
          serverBookSpeeds = { ...serverBookSpeeds, [itemId]: speed };
        }
        return Response.json({
          libraryItemId: itemId,
          speed,
          updatedAt: Date.now(),
          bookSpeeds: serverBookSpeeds,
        });
      }
      return baseImpl(input, init);
    });

    const user = userEvent.setup();
    const { unmount } = render(<App />);

    await user.click(await screen.findByRole('button', { name: 'Mistborn: The Final Empire' }));
    const detail = await screen.findByRole('dialog', {
      name: 'Mistborn: The Final Empire',
    });
    await user.click(within(detail).getByRole('button', { name: /^Play$/i }));

    await screen.findByRole('dialog', { name: /now playing/i });
    await user.click(screen.getByRole('button', { name: /1x speed/i }));
    await user.click(screen.getByRole('button', { name: 'Increase speed' }));
    await user.click(screen.getByRole('button', { name: 'Increase speed' }));
    await user.click(
      screen.getByRole('checkbox', { name: /remember speed for this book/i })
    );

    await waitFor(() => {
      expect(serverBookSpeeds['item-1']).toBe(1.1);
    });
    expect(
      JSON.parse(localStorage.getItem('audiostream:offline:snapshot:u1') ?? '{}').bookSpeeds
    ).toEqual({ 'item-1': 1.1 });

    // Re-mount App (new session/device) and open item-1 -> restores 1.1x speed
    unmount();
    render(<App />);

    await user.click(await screen.findByRole('button', { name: 'Mistborn: The Final Empire' }));
    const detail2 = await screen.findByRole('dialog', {
      name: 'Mistborn: The Final Empire',
    });
    await user.click(within(detail2).getByRole('button', { name: /^Play$/i }));

    expect(
      await screen.findByRole('button', { name: /1\.1x speed/i })
    ).toBeInTheDocument();
  });
});

describe('Play Queue, Auto-Series Enqueue & Pre-Grab', () => {
  function makeSeriesBook(
    id: string,
    title: string,
    seq: string,
    libraryItemId: string | null,
    asin = `ASIN-${id}`,
  ): CatalogBook {
    const edition = {
      asins: [asin],
      primaryAsin: asin,
      title,
      narrators: ['Michael Kramer'],
      isGraphicAudio: false,
      isUnabridged: true,
      isUsaRegion: true,
      releaseDate: '2014-03-04',
      minutes: 2400,
      partCount: 1,
      coverUrl: null,
      libraryItemId,
    };
    return {
      id,
      title,
      subtitle: null,
      authors: ['Brandon Sanderson'],
      series: [{ title: 'The Stormlight Archive', seq }],
      summary: `<p>${title}</p>`,
      coverUrl: null,
      inLibrary: libraryItemId !== null,
      libraryItemId,
      defaultEdition: edition,
      editions: [edition],
    };
  }

  it('supports multi-selecting missing books and Grab All Missing with per-book progress in Series view', async () => {
    const sourcesByUrl = new Map<
      string,
      {
        onmessage: ((ev: MessageEvent) => void) | null;
        onerror: (() => void) | null;
        close: () => void;
      }
    >();
    class MockEventSource {
      onmessage: ((ev: MessageEvent) => void) | null = null;
      onerror: (() => void) | null = null;
      close = vi.fn();
      constructor(url: string) {
        if (url.startsWith('/api/jobs/')) {
          sourcesByUrl.set(url, this);
        }
      }
    }
    vi.stubGlobal('EventSource', MockEventSource);

    const ownedBook = makeSeriesBook('cat-1', 'The Way of Kings', '1', 'item-99', 'B00KNG0001');
    const missingBook2 = makeSeriesBook('cat-2', 'Words of Radiance', '2', null, 'B00WOR0002');
    const missingBook3 = makeSeriesBook('cat-3', 'Oathbringer', '3', null, 'B00OATH003');
    const upcomingBook = makeSeriesBook('cat-4', 'Stormlight Six', '6', null, 'B00FUTR006');
    upcomingBook.defaultEdition.releaseDate = '2099-05-01';
    const grabSeriesCalls: Array<{ series: string; bookIds?: string[] }> = [];

    const { fetchMock } = stubApiFetch();
    const baseImpl = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === '/api/series/The%20Stormlight%20Archive') {
        return Response.json({
          series: 'The Stormlight Archive',
          items: [ownedBook, missingBook2, missingBook3, upcomingBook],
        });
      }
      if (url === '/api/jobs/grab-series' && init?.method === 'POST') {
        const payload = JSON.parse(String(init.body ?? '{}')) as {
          series: string;
          bookIds?: string[];
        };
        grabSeriesCalls.push(payload);
        const targets = payload.bookIds
          ? [missingBook2, missingBook3].filter((b) =>
              payload.bookIds!.includes(b.id)
            )
          : [missingBook2, missingBook3];
        return Response.json({
          jobs: targets.map((book, idx) => ({
            book,
            job: {
              id: `grab-${book.defaultEdition.primaryAsin}`,
              title: book.title,
              asins: book.defaultEdition.asins,
              status: 'queued',
              progress: 0,
              message: 'Queued',
              libraryItemId: null,
              seriesGrabOrder: idx + 1,
            } satisfies GrabJob,
          })),
        });
      }
      return baseImpl(input, init);
    });

    const user = userEvent.setup();
    render(<App />);

    await user.click(await screen.findByRole('button', { name: 'Browse' }));
    await user.click(
      await screen.findByRole('button', { name: /The Stormlight Archive #1/i })
    );
    expect(
      await screen.findByRole('heading', { name: 'The Stormlight Archive' })
    ).toBeInTheDocument();

    // Only unowned released books get checkboxes (not owned or upcoming)
    expect(
      await screen.findByRole('checkbox', { name: 'Select Words of Radiance' })
    ).toBeInTheDocument();
    expect(
      screen.getByRole('checkbox', { name: 'Select Oathbringer' })
    ).toBeInTheDocument();
    expect(
      screen.queryByRole('checkbox', { name: 'Select The Way of Kings' })
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole('checkbox', { name: 'Select Stormlight Six' })
    ).not.toBeInTheDocument();
    expect(screen.getByText(/Upcoming · 2099-05-01/i)).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: /Grab All Missing \(2\)/i })
    ).toBeInTheDocument();

    // Multi-select one book and trigger Grab Selected (1)
    await user.click(
      screen.getByRole('checkbox', { name: 'Select Words of Radiance' })
    );
    await user.click(
      screen.getByRole('button', { name: /Grab Selected \(1\)/i })
    );

    await waitFor(() => {
      expect(grabSeriesCalls).toEqual([
        { series: 'The Stormlight Archive', bookIds: ['cat-2'] },
      ]);
    });
    expect(await screen.findByText('Queued')).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: /Grab All Missing \(1\)/i })
    ).toBeInTheDocument();

    // Live SSE progress for Words of Radiance
    act(() => {
      sourcesByUrl
        .get('/api/jobs/grab-B00WOR0002/events')
        ?.onmessage?.(
          new MessageEvent('message', {
            data: JSON.stringify({
              id: 'grab-B00WOR0002',
              title: 'Words of Radiance',
              asins: ['B00WOR0002'],
              status: 'downloading',
              progress: 45,
              message: 'Downloading (45%)…',
              libraryItemId: null,
              seriesGrabOrder: 1,
            }),
          })
        );
    });
    expect(await screen.findByText('Downloading 45%')).toBeInTheDocument();

    // Click Grab All Missing (1) for remaining missing book (Oathbringer)
    await user.click(
      screen.getByRole('button', { name: /Grab All Missing \(1\)/i })
    );
    await waitFor(() => {
      expect(grabSeriesCalls).toHaveLength(2);
    });
    expect(grabSeriesCalls[1]).toEqual({ series: 'The Stormlight Archive' });

    // Ready event flips Words of Radiance to Ready with Play button
    act(() => {
      sourcesByUrl
        .get('/api/jobs/grab-B00WOR0002/events')
        ?.onmessage?.(
          new MessageEvent('message', {
            data: JSON.stringify({
              id: 'grab-B00WOR0002',
              title: 'Words of Radiance',
              asins: ['B00WOR0002'],
              status: 'ready',
              progress: 100,
              message: 'Ready to play!',
              libraryItemId: 'abs-item-77',
              seriesGrabOrder: 1,
            }),
          })
        );
    });

    expect(await screen.findByText('Ready')).toBeInTheDocument();
    await user.click(
      screen.getByRole('button', { name: 'Play Words of Radiance' })
    );
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/player/abs-item-77/play',
        expect.objectContaining({ method: 'POST' })
      );
    });
  });

  function stubQueueFetch(initialQueueState?: PlayQueueState) {
    let queueState: PlayQueueState = initialQueueState ?? {
      items: [],
      overridden: false,
      updatedAt: 0,
    };
    const book1 = makeSeriesBook('cat-1', 'The Way of Kings', '1', 'item-99');
    const book2 = makeSeriesBook('cat-2', 'Words of Radiance', '2', null);
    const book3 = makeSeriesBook('cat-3', 'Oathbringer', '3', 'item-103');

    const grabCalls: { title: string; asins: string[] }[] = [];

    class MockEventSource {
      onmessage: ((ev: MessageEvent) => void) | null = null;
      onerror: (() => void) | null = null;
      close = vi.fn();
      constructor(public url: string) {}
    }
    vi.stubGlobal('EventSource', MockEventSource as unknown as typeof EventSource);

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();

      if (url === '/api/auth/me') {
        return new Response(
          JSON.stringify({ user: { id: 'u1', username: 'alice', type: 'user' } }),
          { status: 200 }
        );
      }
      if (url === '/api/preferences') {
        return new Response(
          JSON.stringify({
            preferences: {
              theme: 'dark',
              defaultSpeed: 1,
              skipForwardSeconds: 30,
              skipBackSeconds: 15,
              updatedAt: 0,
            },
          }),
          { status: 200 }
        );
      }
      if (url === '/api/home') {
        return new Response(JSON.stringify(makeHomeFeed()), { status: 200 });
      }
      if (url === '/api/browse') return Response.json({ categories: [], sections: makeHomeFeed().discoverRows });
      if (url === '/api/saved') {
        return new Response(JSON.stringify({ items: [] }), { status: 200 });
      }
      if (url === '/api/queue' && (!init?.method || init.method === 'GET')) {
        return new Response(JSON.stringify(queueState), { status: 200 });
      }
      if (url === '/api/queue' && init?.method === 'POST') {
        const body = JSON.parse(String(init.body ?? '{}')) as {
          book: CatalogBook;
          edition?: CatalogBook['defaultEdition'];
          source?: 'manual' | 'series';
        };
        if (!queueState.items.some((i) => i.book.id === body.book.id)) {
          queueState = {
            items: [
              ...queueState.items,
              {
                book: body.book,
                edition: body.edition ?? body.book.defaultEdition,
                addedAt: Date.now(),
                source: body.source ?? 'manual',
              },
            ],
            overridden: true,
            updatedAt: Date.now(),
          };
        }
        return new Response(JSON.stringify(queueState), { status: 200 });
      }
      if (url === '/api/queue' && init?.method === 'PUT') {
        const body = JSON.parse(String(init.body ?? '{}')) as {
          items: PlayQueueState['items'];
          overridden?: boolean;
        };
        queueState = {
          items: body.items,
          overridden: body.overridden ?? true,
          updatedAt: Date.now(),
        };
        return new Response(JSON.stringify(queueState), { status: 200 });
      }
      if (url === '/api/queue' && init?.method === 'DELETE') {
        queueState = { items: [], overridden: true, updatedAt: Date.now() };
        return new Response(JSON.stringify({ ok: true, ...queueState }), {
          status: 200,
        });
      }
      if (url.startsWith('/api/queue/') && init?.method === 'DELETE') {
        const pathOnly = url.split('?')[0];
        const bookId = decodeURIComponent(pathOnly.slice('/api/queue/'.length));
        queueState = {
          items: queueState.items.filter((i) => i.book.id !== bookId),
          overridden: url.includes('advance=true') ? queueState.overridden : true,
          updatedAt: Date.now(),
        };
        return new Response(JSON.stringify({ ok: true, ...queueState }), {
          status: 200,
        });
      }
      if (url === `/api/series/${encodeURIComponent('The Stormlight Archive')}`) {
        return new Response(
          JSON.stringify({
            series: 'The Stormlight Archive',
            items: [book1, book2, book3],
          }),
          { status: 200 }
        );
      }
      if (url === '/api/player/item-99/play' && init?.method === 'POST') {
        return new Response(
          JSON.stringify({
            session: {
              ...makePlaybackSession(),
              sessionId: 'sess-99',
              libraryItemId: 'item-99',
              title: 'The Way of Kings',
              currentTime: 0,
              duration: 3600,
            },
          }),
          { status: 200 }
        );
      }
      if (url.startsWith('/api/player/session/')) {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (url === '/api/jobs/grab' && init?.method === 'POST') {
        const body = JSON.parse(String(init.body ?? '{}')) as {
          title: string;
          asins: string[];
        };
        grabCalls.push({ title: body.title, asins: body.asins });
        const job: GrabJob = {
          id: `job-${grabCalls.length}`,
          title: body.title,
          asins: body.asins,
          status: 'searching',
          progress: 0,
          message: 'Searching',
          libraryItemId: null,
        };
        return new Response(JSON.stringify({ job }), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    });

    vi.stubGlobal('fetch', fetchMock);
    return { fetchMock, grabCalls, getQueueState: () => queueState };
  }

  it('auto-enqueues remaining series books on play, respects clear/override, and waits for playback before acquiring the next book', async () => {
    const { grabCalls } = stubQueueFetch();
    const user = userEvent.setup();

    const { container } = render(<App />);
    await user.click(await screen.findByRole('button', { name: 'Browse' }));

    // Open The Way of Kings (#1 in The Stormlight Archive) and click Play
    const wayOfKingsCard = await screen.findByRole('button', {
      name: /The Way of Kings/i,
    });
    await user.click(wayOfKingsCard);

    const bookDialog = await screen.findByRole('dialog', {
      name: /The Way of Kings/i,
    });
    await user.click(within(bookDialog).getByRole('button', { name: /^Play$/i }));

    const nowPlaying = await screen.findByRole('dialog', { name: 'Now Playing' });
    const queueBtn = within(nowPlaying).getByRole('button', { name: /^queue/i });
    await user.click(queueBtn);

    // Remaining series books (#2 Words of Radiance, #3 Oathbringer) are auto-enqueued in order
    expect(await screen.findByText('Words of Radiance')).toBeInTheDocument();
    expect(screen.getByText('Oathbringer')).toBeInTheDocument();

    // Near-end playback leaves the queue pending.
    const audio = container.querySelector('audio') as HTMLAudioElement;
    expect(audio).not.toBeNull();

    await act(async () => {
      audio.currentTime = 2700;
      fireEvent.timeUpdate(audio);
      audio.currentTime = 3300;
      fireEvent.timeUpdate(audio);
    });

    expect(grabCalls).toHaveLength(0);

    // Clear queue -> marks overridden, so re-playing The Way of Kings does NOT re-populate
    await user.click(screen.getByRole('button', { name: /clear queue/i }));
    await user.click(screen.getByRole('button', { name: 'Clear all' }));
    await waitFor(() => {
      expect(screen.queryByText('Words of Radiance')).not.toBeInTheDocument();
    });

    // Minimize player and replay The Way of Kings -> queue stays empty
    await user.click(screen.getByRole('button', { name: 'Close Play Queue' }));
    await user.click(screen.getByRole('button', { name: /minimize/i }));
    await user.click(
      screen.getAllByRole('button', { name: /The Way of Kings/i })[0]
    );
    const replayDialog = await screen.findByRole('dialog', {
      name: /The Way of Kings/i,
    });
    await user.click(within(replayDialog).getByRole('button', { name: /^Play$/i }));

    const replayPlayer = await screen.findByRole('dialog', { name: 'Now Playing' });
    await user.click(within(replayPlayer).getByRole('button', { name: /^queue/i }));
    expect(
      screen.getByText(/Play queue is empty/i)
    ).toBeInTheDocument();
  });

  it('adds an unowned book without acquisition and starts its grab when the current book ends', async () => {
    const { fetchMock, grabCalls } = stubQueueFetch();
    const user = userEvent.setup();

    const { container } = render(<App />);
    await user.click(await screen.findByRole('button', { name: 'Browse' }));

    // First, add The Well of Ascension from the New Releases shelf via + Queue
    const wellCard = await screen.findByRole('button', {
      name: /The Well of Ascension/i,
    });
    await user.click(wellCard);
    const wellDialog = await screen.findByRole('dialog', {
      name: /The Well of Ascension/i,
    });
    await user.click(within(wellDialog).getByRole('button', { name: /\+ Queue/i }));

    expect(fetchMock).toHaveBeenCalledWith(
      '/api/queue',
      expect.objectContaining({ method: 'POST' })
    );

    expect(grabCalls).toHaveLength(0);

    // Close modal and play The Way of Kings (owned)
    await user.click(within(wellDialog).getByRole('button', { name: /^Close$/i }));

    await user.click(
      screen.getAllByRole('button', { name: /The Way of Kings/i })[0]
    );
    const kingsDialog = await screen.findByRole('dialog', {
      name: /The Way of Kings/i,
    });

    // Adding an already-owned book to the queue does NOT trigger a grab
    await user.click(within(kingsDialog).getByRole('button', { name: /\+ Queue/i }));
    expect(grabCalls).toHaveLength(0);

    await user.click(within(kingsDialog).getByRole('button', { name: /^Play$/i }));

    const audio = await waitFor(() => {
      const el = container.querySelector('audio');
      if (!el) throw new Error('no audio');
      return el;
    });

    await act(async () => {
      fireEvent.ended(audio);
    });

    await waitFor(() => expect(grabCalls).toEqual([{
      title: 'The Well of Ascension',
      asins: ['B002V0Q002'],
    }]));
  });

  it('acquires the queued edition when playback advances', async () => {
    const customBook = makeSeriesBook('cat-2', 'Words of Radiance', '2', null);
    const chosenEdition = {
      ...customBook.defaultEdition,
      asins: ['ASIN-GA-CUSTOM'],
      primaryAsin: 'ASIN-GA-CUSTOM',
      isGraphicAudio: true,
    };
    const { grabCalls } = stubQueueFetch({
      items: [
        {
          book: customBook,
          edition: chosenEdition,
          addedAt: 1000,
          source: 'manual',
        },
      ],
      overridden: true,
      updatedAt: 1000,
    });
    const user = userEvent.setup();

    const { container } = render(<App />);
    await user.click(await screen.findByRole('button', { name: 'Browse' }));

    // Play The Way of Kings (owned)
    await user.click(
      await screen.findByRole('button', { name: /The Way of Kings/i })
    );
    const kingsDialog = await screen.findByRole('dialog', {
      name: /The Way of Kings/i,
    });
    await user.click(within(kingsDialog).getByRole('button', { name: /^Play$/i }));

    const audio = await waitFor(() => {
      const el = container.querySelector('audio');
      if (!el) throw new Error('no audio');
      return el;
    });

    await act(async () => {
      audio.currentTime = 2700;
      fireEvent.timeUpdate(audio);
    });
    expect(grabCalls).toHaveLength(0);

    await act(async () => {
      fireEvent.ended(audio);
    });
    await waitFor(() => expect(grabCalls).toEqual([{
      title: 'Words of Radiance',
      asins: ['ASIN-GA-CUSTOM'],
    }]));
  });

  it('renders series and clickable author/series links on Continue Listening cards', async () => {
    const user = userEvent.setup();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url === '/api/auth/me') {
          return Response.json({
            user: { id: 'u-1', username: 'alice', type: 'user' },
          });
        }
        if (url === '/api/preferences') {
          return Response.json({
            preferences: {
              theme: 'dark',
              defaultSpeed: 1,
              skipForwardSeconds: 30,
              skipBackSeconds: 15,
              updatedAt: 0,
            },
          });
        }
        if (url === '/api/saved') return Response.json({ items: [] });
        if (url === '/api/queue') {
          return Response.json({ items: [], overridden: false, updatedAt: 0 });
        }
        if (url === '/api/home') {
          return Response.json(makeHomeFeed());
        }
        if (url === '/api/series/Mistborn') {
          return Response.json({
            series: 'Mistborn',
            items: makeHomeFeed().discoverRows[1].items,
          });
        }
        if (url === '/api/authors/Brandon%20Sanderson') {
          return Response.json({
            author: 'Brandon Sanderson',
            items: makeHomeFeed().discoverRows[1].items,
          });
        }
        return Response.json({ error: 'Not found' }, { status: 404 });
      })
    );

    render(<App />);

    // Continue Listening card displays seriesName ("Mistborn #1") and clickable author
    const seriesBtn = await screen.findByRole('button', {
      name: 'Mistborn #1',
    });
    expect(seriesBtn).toBeInTheDocument();

    await user.click(seriesBtn);
    expect(
      await screen.findByRole('heading', { name: 'Mistborn' })
    ).toBeInTheDocument();
  });

  it('keeps keyboard focus in book details and restores it after Escape or popstate', async () => {
    const user = userEvent.setup();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url === '/api/auth/me') {
          return Response.json({
            user: { id: 'u-1', username: 'alice', type: 'user' },
          });
        }
        if (url === '/api/preferences') {
          return Response.json({
            preferences: {
              theme: 'dark',
              defaultSpeed: 1,
              skipForwardSeconds: 30,
              skipBackSeconds: 15,
              updatedAt: 0,
            },
          });
        }
        if (url === '/api/saved') return Response.json({ items: [] });
        if (url === '/api/queue') {
          return Response.json({ items: [], overridden: false, updatedAt: 0 });
        }
        if (url === '/api/home') {
          return Response.json(makeHomeFeed());
        }
        if (url === '/api/player/item-1/play') {
          return Response.json({
            session: {
              sessionId: 'sess-1',
              libraryItemId: 'item-1',
              title: 'Mistborn: The Final Empire',
              authorName: 'Brandon Sanderson',
              authors: ['Brandon Sanderson'],
              narratorName: 'Michael Kramer',
              seriesName: 'Mistborn #1',
              series: [{ title: 'Mistborn', seq: '1' }],
              coverUrl: '/api/covers/item-1',
              duration: 3600,
              currentTime: 900,
              chapters: [],
              tracks: [],
            } satisfies PlaybackSession,
          });
        }
        if (url === '/api/series/Mistborn') {
          return Response.json({
            series: 'Mistborn',
            items: makeHomeFeed().discoverRows[1].items,
          });
        }
        return Response.json({ error: 'Not found' }, { status: 404 });
      })
    );

    const pushStateSpy = vi.spyOn(window.history, 'pushState');

    render(<App />);

    // 1. Switch to Browse tab (pushes history state)
    await screen.findByText('Mistborn: The Final Empire');
    await user.click(screen.getByRole('button', { name: 'Browse' }));
    expect(screen.getByRole('heading', { name: 'Browse' })).toBeInTheDocument();
    expect(pushStateSpy).toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: 'Home' }));
    const card = screen.getByRole('button', { name: 'Mistborn: The Final Empire' });
    card.focus();
    await user.keyboard('{Enter}');

    const dialog = await screen.findByRole('dialog', {
      name: 'Mistborn: The Final Empire',
    });
    expect(
      within(dialog).getByRole('button', { name: 'Brandon Sanderson' })
    ).toBeInTheDocument();
    expect(
      within(dialog).getByRole('button', { name: 'Mistborn #1' })
    ).toBeInTheDocument();

    const close = within(dialog).getByRole('button', { name: 'Close' });
    expect(close).toHaveFocus();
    await user.tab();
    expect(within(dialog).getByRole('button', { name: 'Brandon Sanderson' })).toHaveFocus();
    await user.tab({ shift: true });
    expect(close).toHaveFocus();
    await user.tab({ shift: true });
    expect(within(dialog).getByRole('button', { name: 'Report a problem' })).toHaveFocus();
    await user.tab();
    expect(close).toHaveFocus();

    await user.keyboard('{Escape}');
    expect(dialog).not.toBeInTheDocument();
    expect(card).toHaveFocus();

    await user.keyboard('{Enter}');
    expect(await screen.findByRole('dialog', { name: 'Mistborn: The Final Empire' })).toBeInTheDocument();

    // Hardware Back (popstate) also closes book details before navigating away.
    await act(async () => {
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    expect(
      screen.queryByRole('dialog', { name: 'Mistborn: The Final Empire' })
    ).not.toBeInTheDocument();

    expect(card).toHaveFocus();

    // Play opens Now Playing immediately, then Back minimizes it.
    await user.click(screen.getByText('Mistborn: The Final Empire'));
    const reopenDialog = await screen.findByRole('dialog', {
      name: 'Mistborn: The Final Empire',
    });
    await user.click(
      within(reopenDialog).getByRole('button', { name: /^Play$/i })
    );
    expect(
      await screen.findByRole('dialog', { name: /Now Playing/i })
    ).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Sleep timer' }));
    expect(await screen.findByRole('dialog', { name: 'Sleep timer' })).toBeInTheDocument();
    await act(async () => {
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    expect(screen.queryByRole('dialog', { name: 'Sleep timer' })).toBeNull();
    expect(screen.getByRole('dialog', { name: 'Now Playing' })).toBeInTheDocument();

    await act(async () => {
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    expect(
      screen.queryByRole('dialog', { name: /Now Playing/i })
    ).not.toBeInTheDocument();

    pushStateSpy.mockRestore();
  });

  it('does not announce a rejected queue addition', async () => {
    const { fetchMock, getQueueState } = stubQueueFetch();
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole('button', { name: 'Browse' }));
    await user.click(await screen.findByRole('button', { name: /The Way of Kings/i }));
    const dialog = await screen.findByRole('dialog', { name: 'The Way of Kings' });
    let reject!: () => void;
    fetchMock.mockImplementationOnce(() => new Promise<Response>(resolve => {
      reject = () => resolve(Response.json({}, { status: 400 }));
    }));
    await user.click(within(dialog).getByRole('button', { name: /\+ Queue/i }));
    expect(screen.queryByText('Added to Play Queue.')).toBeNull();
    await act(async () => { reject(); });
    expect(screen.queryByText('Added to Play Queue.')).toBeNull();
    expect(within(dialog).getByRole('button', { name: /\+ Queue/i })).toBeEnabled();
    expect(getQueueState().items).toHaveLength(0);
  });

  it.each([true, false])('preserves the queue across server outages during playback (play fails = %s)', async (playFails) => {
    const book = makeSeriesBook('cat-1', 'The Way of Kings', '1', 'item-99');
    const { fetchMock, getQueueState } = stubQueueFetch({
      items: [{ book, edition: book.defaultEdition, addedAt: 1000, source: 'manual' }],
      overridden: true,
      updatedAt: 1000,
    });
    const user = userEvent.setup();
    const request = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url, init) => {
      if (url === '/api/player/item-99/play' && playFails) return Response.json({}, { status: 503 });
      if (String(url).startsWith('/api/queue/') && init?.method === 'DELETE') return Response.json({}, { status: 502 });
      return request(url, init);
    });
    render(<App />);

    await screen.findByText('Mistborn: The Final Empire');
    await user.click(await screen.findByRole('button', { name: 'Settings' }));
    await user.click(screen.getByRole('button', { name: 'Saved' }));
    const queueSection = await screen.findByRole('region', { name: /Play Queue/i });
    await user.click(within(queueSection).getByRole('button', { name: /The Way of Kings.*In Library/i }));

    expect(fetchMock).not.toHaveBeenCalledWith('/api/player/item-99/play', expect.anything());
    expect(getQueueState().items).toHaveLength(1);
    const details = screen.getByRole('dialog', { name: book.title });
    expect(within(details).getByRole('heading', { name: 'Synopsis' })).toBeInTheDocument();

    await user.click(within(details).getByRole('button', { name: 'Play' }));
    if (playFails) {
      expect(fetchMock).toHaveBeenCalledWith('/api/player/item-99/play', expect.anything());
      expect(fetchMock).not.toHaveBeenCalledWith('/api/queue/cat-1?advance=true', expect.anything());
      expect(within(queueSection).getByText('Play Queue (1)')).toBeInTheDocument();
    } else {
      await screen.findByRole('dialog', { name: 'Now Playing' });
      await waitFor(() => expect(readOfflineMutations('u1')).toContainEqual(expect.objectContaining({
        type: 'queue_replace', items: [], overridden: true,
      })));
    }
  });

  it('opens a queued book’s details in Saved and waits for Play before advancing the queue', async () => {
    const book = makeSeriesBook('cat-1', 'The Way of Kings', '1', 'item-99');
    const { fetchMock, getQueueState } = stubQueueFetch({
      items: [{ book, edition: book.defaultEdition, addedAt: 1000, source: 'manual' }],
      overridden: true,
      updatedAt: 1000,
    });
    const user = userEvent.setup();
    render(<App />);

    await screen.findByText('Mistborn: The Final Empire');
    await user.click(await screen.findByRole('button', { name: 'Settings' }));
    await user.click(screen.getByRole('button', { name: 'Saved' }));
    const queueSection = await screen.findByRole('region', { name: /Play Queue/i });
    await user.click(within(queueSection).getByRole('button', { name: /The Way of Kings.*In Library/i }));

    expect(fetchMock).not.toHaveBeenCalledWith('/api/player/item-99/play', expect.anything());
    expect(getQueueState().items).toHaveLength(1);
    const details = screen.getByRole('dialog', { name: book.title });
    expect(within(details).getByRole('heading', { name: 'Synopsis' })).toBeInTheDocument();

    await user.click(within(details).getByRole('button', { name: 'Play' }));
    await screen.findByRole('dialog', { name: 'Now Playing' });
    expect(getQueueState().items).toHaveLength(0);
  });

  it('opens the queued edition from Now Playing without interrupting the current book', async () => {
    const book = makeSeriesBook('cat-2', 'Words of Radiance', '2', null);
    const edition = {
      ...book.defaultEdition,
      primaryAsin: 'ASIN-QUEUED-EDITION',
      asins: ['ASIN-QUEUED-EDITION'],
      isGraphicAudio: true,
    };
    book.editions.push(edition);
    const { grabCalls, getQueueState } = stubQueueFetch({
      items: [{ book, edition, addedAt: 1000, source: 'manual' }],
      overridden: true,
      updatedAt: 1000,
    });
    const user = userEvent.setup();
    const { container } = render(<App />);
    await user.click(await screen.findByRole('button', { name: 'Browse' }));

    await user.click(await screen.findByRole('button', { name: /The Way of Kings/i }));
    const currentBook = screen.getByRole('dialog', { name: 'The Way of Kings' });
    await user.click(within(currentBook).getByRole('button', { name: 'Play' }));
    const player = await screen.findByRole('dialog', { name: 'Now Playing' });
    const audio = container.querySelector('audio');
    expect(audio).toBeInTheDocument();

    await user.click(within(player).getByRole('button', { name: /^queue/i }));
    const queueSheet = screen.getByRole('dialog', { name: 'Play Queue' });
    const queuedCard = within(queueSheet).getByRole('button', { name: /Words of Radiance.*On Demand/i });
    await user.click(queuedCard);
    expect(within(screen.getByRole('dialog', { name: book.title })).getByRole('button', { name: 'Close' })).toHaveFocus();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog', { name: book.title })).not.toBeInTheDocument();
    expect(queuedCard).toHaveFocus();
    await user.keyboard('{Enter}');

    expect(grabCalls).toHaveLength(0);
    expect(getQueueState().items).toHaveLength(1);
    expect(container.querySelector('audio')).toBe(audio);
    const details = screen.getByRole('dialog', { name: book.title });
    expect(within(details).getByText('ASIN-QUEUED-EDITION')).toBeInTheDocument();

    await user.click(within(details).getByRole('button', { name: 'Import & Play' }));
    expect(grabCalls).toEqual([{ title: book.title, asins: edition.asins }]);
    expect(getQueueState().items).toHaveLength(0);
  });

  it.each([true, false])('preserves removal and clearing in Saved with a delayed reorder (delayed = %s)', async (delayed) => {
    const wayOfKings = makeSeriesBook('cat-1', 'The Way of Kings', '1', 'item-99');
    const wordsOfRadiance = makeSeriesBook('cat-2', 'Words of Radiance', '2', null);
    const { fetchMock, getQueueState } = stubQueueFetch({
      items: [
        {
          book: wayOfKings,
          edition: wayOfKings.defaultEdition,
          addedAt: 1000,
          source: 'manual',
        },
        {
          book: wordsOfRadiance,
          edition: wordsOfRadiance.defaultEdition,
          addedAt: 2000,
          source: 'manual',
        },
      ],
      overridden: true,
      updatedAt: 2000,
    });

    const user = userEvent.setup();
    render(<App />);

    await screen.findByText('Mistborn: The Final Empire');
    await user.click(await screen.findByRole('button', { name: 'Settings' }));
    await user.click(screen.getByRole('button', { name: 'Saved' }));

    const queueSection = await screen.findByRole('region', {
      name: /Play Queue/i,
    });
    expect(within(queueSection).getByText('Play Queue (2)')).toBeInTheDocument();
    expect(within(queueSection).getByText('The Way of Kings')).toBeInTheDocument();
    expect(within(queueSection).getByText('Words of Radiance')).toBeInTheDocument();

    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    if (delayed) {
      const request = fetchMock.getMockImplementation()!;
      fetchMock.mockImplementationOnce(async (url, init) => {
        await pending;
        return request(url, init);
      });
    }
    // Reorder
    await user.click(
      within(queueSection).getByRole('button', {
        name: 'Move Words of Radiance up',
      })
    );
    // Remove one
    await user.click(
      within(queueSection).getByRole('button', {
        name: 'Remove The Way of Kings from queue',
      })
    );
    expect(within(queueSection).getByText('Play Queue (1)')).toBeInTheDocument();
    expect(
      within(queueSection).queryByText('The Way of Kings')
    ).not.toBeInTheDocument();

    // Clear queue
    await user.click(
      within(queueSection).getByRole('button', { name: 'Clear queue' })
    );
    await user.click(screen.getByRole('button', { name: 'Clear all' }));
    expect(within(queueSection).getByText('Play Queue (0)')).toBeInTheDocument();
    expect(
      within(queueSection).getByText(/Play queue is empty/i)
    ).toBeInTheDocument();
    await act(async () => { release(); });
    await waitFor(() => expect(getQueueState().items).toHaveLength(0));
    expect(within(queueSection).getByText('Play Queue (0)')).toBeInTheDocument();
  });

  it('opens the last-played audiobook in listening mode paused when clicking the headphones launcher', async () => {
    stubApiFetch();
    const playSpy = vi.spyOn(HTMLMediaElement.prototype, 'play');
    const user = userEvent.setup();

    render(<App />);

    // Wait for home feed (which includes Mistborn in continueListening)
    await screen.findByText('Mistborn: The Final Empire');

    // No active session yet -> center button is "Now Playing" (headphones)
    const headphonesBtn = screen.getByRole('button', { name: /^Now Playing$/i });
    await user.click(headphonesBtn);

    // Opens full-screen Now Playing for the last-played book, paused
    const dialog = await screen.findByRole('dialog', { name: /Now Playing/i });
    expect(dialog).toBeInTheDocument();
    expect(
      within(dialog).getByText('Mistborn: The Final Empire')
    ).toBeInTheDocument();
    expect(playSpy).not.toHaveBeenCalled();
    expect(
      within(dialog).getByRole('button', { name: 'Play' })
    ).toBeInTheDocument();
  });

  it('sorts Browse category results when clicking Sci-Fi and changing sort options (rating, length, etc.)', async () => {
    const { fetchMock } = stubBrowseFetch();
    const baseImpl = fetchMock.getMockImplementation()!;

    const shortHighRated = makeCatalogBook({
      id: 'author::all-systems-red',
      title: 'All Systems Red',
      authors: ['Martha Wells'],
      rating: 4.9,
      defaultEdition: {
        ...makeCatalogBook({ id: 'base-1', title: 'All Systems Red' })
          .defaultEdition,
        minutes: 200,
      },
    });
    const longLowerRated = makeCatalogBook({
      id: 'author::seveneves',
      title: 'Seveneves',
      authors: ['Neal Stephenson'],
      rating: 4.4,
      defaultEdition: {
        ...makeCatalogBook({ id: 'base-2', title: 'Seveneves' }).defaultEdition,
        minutes: 1920,
      },
    });

    fetchMock.mockImplementation((input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === '/api/browse/categories/sci-fi') {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              category: { id: 'sci-fi', label: 'Sci-Fi', query: 'science fiction' },
              items: [shortHighRated, longLowerRated],
              total: 2,
              hasMore: false,
              nextOffset: 2,
            }),
            { status: 200 }
          )
        );
      }
      if (url === '/api/browse/categories/sci-fi?sort=length-desc') {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              category: { id: 'sci-fi', label: 'Sci-Fi', query: 'science fiction' },
              items: [longLowerRated, shortHighRated],
              total: 2,
              hasMore: false,
              nextOffset: 2,
            }),
            { status: 200 }
          )
        );
      }
      if (url === '/api/browse/categories/sci-fi?sort=rating-desc') {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              category: { id: 'sci-fi', label: 'Sci-Fi', query: 'science fiction' },
              items: [shortHighRated, longLowerRated],
              total: 2,
              hasMore: false,
              nextOffset: 2,
            }),
            { status: 200 }
          )
        );
      }
      return baseImpl(input);
    });

    const user = userEvent.setup();
    render(<App />);

    await user.click(await screen.findByRole('button', { name: /^browse$/i }));
    await user.click(await screen.findByRole('button', { name: 'Sci-Fi' }));

    expect(await screen.findByText('All Systems Red')).toBeInTheDocument();
    expect(screen.getByText('Seveneves')).toBeInTheDocument();

    const sortSelect = screen.getByLabelText('Sort');
    await user.selectOptions(sortSelect, 'length-desc');

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/browse/categories/sci-fi?sort=length-desc',
        expect.anything()
      );
    });
    await screen.findByText('Seveneves');
    const titlesByLength = screen
      .getAllByText(/^(Seveneves|All Systems Red)$/)
      .map((el) => el.textContent);
    expect(titlesByLength).toEqual(['Seveneves', 'All Systems Red']);

    await user.selectOptions(screen.getByLabelText('Sort'), 'rating-desc');
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/browse/categories/sci-fi?sort=rating-desc',
        expect.anything()
      );
    });
    await screen.findByText('All Systems Red');
    const titlesByRating = screen
      .getAllByText(/^(Seveneves|All Systems Red)$/)
      .map((el) => el.textContent);
    expect(titlesByRating).toEqual(['All Systems Red', 'Seveneves']);
  });

  it('opens Narrator, Genre, and Publisher catalog views when clicking metadata links under Synopsis', async () => {
    const { fetchMock } = stubBrowseFetch();
    const baseImpl = fetchMock.getMockImplementation()!;

    const richBook = makeCatalogBook({
      id: 'brandon sanderson::the way of kings',
      title: 'The Way of Kings',
      authors: ['Brandon Sanderson'],
      series: [{ title: 'The Stormlight Archive', seq: '1' }],
      genres: ['Science Fiction & Fantasy > Fantasy > Epic'],
      publisher: 'Macmillan Audio',
      rating: 4.9,
      defaultEdition: {
        ...makeCatalogBook({ id: 'base-wok', title: 'The Way of Kings' })
          .defaultEdition,
        narrators: ['Michael Kramer', 'Kate Reading'],
        publisher: 'Macmillan Audio',
      },
    });

    fetchMock.mockImplementation((input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === '/api/browse') {
        const feed = makeHomeFeed();
        feed.discoverRows[0].items = [richBook];
        return Promise.resolve(Response.json({ categories: [], sections: feed.discoverRows }));
      }
      if (url === '/api/narrators/Michael%20Kramer') {
        return Promise.resolve(
          new Response(
            JSON.stringify({ narrator: 'Michael Kramer', items: [richBook] }),
            { status: 200 }
          )
        );
      }
      if (url === '/api/genres/Epic') {
        return Promise.resolve(
          new Response(
            JSON.stringify({ genre: 'Epic', items: [richBook] }),
            { status: 200 }
          )
        );
      }
      if (url === '/api/publishers/Macmillan%20Audio') {
        return Promise.resolve(
          new Response(
            JSON.stringify({ publisher: 'Macmillan Audio', items: [richBook] }),
            { status: 200 }
          )
        );
      }
      return baseImpl(input);
    });

    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole('button', { name: 'Browse' }));

    // Open book detail sheet -> click Narrator
    await user.click(
      await screen.findByRole('button', { name: /The Way of Kings/i })
    );
    const dialog1 = await screen.findByRole('dialog', {
      name: /The Way of Kings/i,
    });
    await user.click(
      within(dialog1).getByRole('button', { name: 'Narrated by Michael Kramer' })
    );
    expect(
      await screen.findByRole('heading', { name: 'Michael Kramer' })
    ).toBeInTheDocument();
    expect(screen.getByText('Narrator Catalog')).toBeInTheDocument();

    // Open book detail sheet from Narrator view -> click individual Genre segment "Epic"
    await user.click(screen.getByRole('button', { name: /The Way of Kings/i }));
    const dialog2 = await screen.findByRole('dialog', {
      name: /The Way of Kings/i,
    });
    await user.click(
      within(dialog2).getByRole('button', { name: 'Genre: Epic' })
    );
    expect(
      await screen.findByRole('heading', { name: 'Epic' })
    ).toBeInTheDocument();
    expect(screen.getByText('Genre Catalog')).toBeInTheDocument();

    // Open book detail sheet from Genre view -> click Publisher
    await user.click(screen.getByRole('button', { name: /The Way of Kings/i }));
    const dialog3 = await screen.findByRole('dialog', {
      name: /The Way of Kings/i,
    });
    await user.click(
      within(dialog3).getByRole('button', {
        name: 'Publisher: Macmillan Audio',
      })
    );
    expect(
      await screen.findByRole('heading', { name: 'Macmillan Audio' })
    ).toBeInTheDocument();
    expect(screen.getByText('Publisher Catalog')).toBeInTheDocument();
  });
});


it('keeps the last listener’s downloads available during expiry and uploads pending progress after sign-in', async () => {
  const listener = { id: 'u1', username: 'alice', type: 'user' };
  const book = makeHomeFeed().discoverRows[0].items[0];
  await setLastKnownUser(listener);
  await writeOfflineSnapshot(listener.id, {
    downloads: [{
      libraryItemId: 'item-1',
      book: { ...book, title: 'Offline audiobook' },
      session: makePlaybackSession(),
      trackUrls: [],
      totalBytes: 123,
      downloadedAt: 1,
    }],
  });
  enqueueOfflineMutation(listener.id, {
    id: 'offline-position', type: 'playback_progress', libraryItemId: 'item-1',
    sessionId: 'offline-item-1', currentTime: 1200,
    timeListened: 60, duration: 3600, timestamp: 1000,
  });
  const { fetchMock } = stubApiFetch();
  const base = fetchMock.getMockImplementation()!;
  let signedIn = false;
  fetchMock.mockImplementation(async (url, init) => {
    if (url === '/api/auth/me' && !signedIn) return Response.json({}, { status: 401 });
    if (url === '/api/auth/login') {
      signedIn = true;
      return Response.json({ user: listener });
    }
    if (url === '/api/items/item-1/progress' && signedIn) return Response.json({ ok: true });
    if (url === '/api/sync' && signedIn) {
      const { preferences, queue } = JSON.parse(String(init?.body));
      return Response.json({ preferences, queue, saved: [], syncedAt: 2000 });
    }
    return base(url, init);
  });

  const user = userEvent.setup();
  render(<App />);
  await user.click(await screen.findByRole('button', { name: 'Settings' }));
  expect(await screen.findByText('Offline audiobook')).toBeInTheDocument();
  await user.click(await screen.findByRole('button', { name: 'Settings' }));
  await user.click(screen.getByRole('button', { name: 'Saved' }));
  await user.click(await screen.findByRole('button', { name: 'Play Offline audiobook' }));
  expect(await screen.findByRole('dialog', { name: 'Now Playing' })).toBeInTheDocument();
  expect(fetchMock.mock.calls.some(([url]) => url === '/api/player/item-1/play')).toBe(false);
  expect(fetchMock.mock.calls.some(([url]) => url === '/api/items/item-1/progress')).toBe(false);
  await user.click(screen.getByRole('button', { name: 'Minimize' }));
  await user.click(screen.getByRole('button', { name: 'Sign in to reconnect' }));
  await user.type(screen.getByPlaceholderText('Username'), 'alice');
  await user.type(screen.getByPlaceholderText('Password'), 'example');
  await user.click(screen.getByRole('button', { name: 'Sign In' }));

  await waitFor(() => {
    const upload = fetchMock.mock.calls.find(([url]) => url === '/api/items/item-1/progress');
    expect(upload).toBeDefined();
    expect(JSON.parse(String(upload?.[1]?.body))).toMatchObject({ changedAt: 1000, currentTime: 1200 });
  });
});
