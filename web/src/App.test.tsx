import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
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
    recommendationRows: [
      {
        id: 'rec-series-mistborn',
        title: 'Next in Mistborn',
        items: [
          {
            id: 'brandon sanderson::the well of ascension',
            title: 'The Well of Ascension',
            genres: ['Space Opera & Adventure'],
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

function stubApiFetch(initialPrefs?: Partial<UserPreferences>) {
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
        JSON.stringify({ user: { id: 'u1', username: 'alice', type: 'user' } }),
        { status: 200 }
      );
    }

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

    if (url === '/api/browse/categories/genre%3ASpace%20Opera%20%26%20Adventure') {
      return Response.json({
        category: { id: 'genre:Space Opera & Adventure', label: 'Space Opera & Adventure', query: 'Space Opera & Adventure' },
        items: [makeHomeFeed().discoverRows[0].items[0]],
      });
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

it('opens Browse with an exact genre filter when a book genre is clicked', async () => {
  const user = userEvent.setup();
  stubApiFetch();
  render(<App />);

  await user.click(await screen.findByText('The Well of Ascension'));
  await user.click(screen.getByRole('button', { name: 'Genre: Space Opera & Adventure' }));

  expect(await screen.findByRole('heading', { name: 'Space Opera & Adventure (1)' })).toBeInTheDocument();
  expect(screen.getByRole('searchbox')).toHaveValue('');
  expect(screen.getByText('The Way of Kings')).toBeInTheDocument();
});

describe('Live Audiobookshelf updates', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('moves a paused player to newer progress from another session and leaves it paused', async () => {
    const stream = { close: vi.fn(), onmessage: null as ((event: MessageEvent) => void) | null };
    vi.stubGlobal('EventSource', function () { return stream; });
    stubApiFetch();
    const listener = userEvent.setup();
    const { container } = render(<App />);

    await listener.click(await screen.findByRole('button', { name: /Mistborn: The Final Empire/i }));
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

  it('refreshes Continue Listening and updates availability after a LibraryItem is scanned', async () => {
    const stream = { close: vi.fn(), onmessage: null as ((event: MessageEvent) => void) | null };
    const eventSource = vi.fn(function () { return stream; });
    vi.stubGlobal('EventSource', eventSource);
    const { fetchMock } = stubApiFetch();
    const otherRequests = fetchMock.getMockImplementation()!;
    const home = makeHomeFeed();
    const book = home.discoverRows[0].items[0];
    home.discoverRows[0].items = [{ ...book, inLibrary: false, libraryItemId: null }];
    let latest: HomeFeed = home;
    fetchMock.mockImplementation((input, init) => input === '/api/home'
      ? Promise.resolve(Response.json(latest))
      : otherRequests(input, init));

    const { unmount } = render(<App />);
    const title = 'Mistborn: The Final Empire';
    await screen.findByRole('button', { name: new RegExp(title) });
    expect(eventSource).toHaveBeenCalledWith('/api/events?userId=u1');

    latest = { ...home, continueListening: [] };
    act(() => stream.onmessage?.(new MessageEvent('message', {
      data: JSON.stringify({ type: 'progress', libraryItemId: 'item-1', currentTime: 3600, lastUpdate: 1700000000001, isFinished: true }),
    })));
    await waitFor(() => expect(screen.queryByRole('heading', { name: 'Continue Listening' })).not.toBeInTheDocument());

    latest = {
      ...latest,
      discoverRows: [{ ...home.discoverRows[0], items: [book] }],
    };
    act(() => stream.onmessage?.(new MessageEvent('message', { data: '{"type":"library"}' })));
    const card = screen.getByRole('button', { name: /The Way of Kings/ });
    expect(await within(card).findByLabelText('In library')).toBeInTheDocument();

    unmount();
    expect(stream.close).toHaveBeenCalledOnce();
  });
});

describe('Finished audiobook playback', () => {
  async function playContinueListeningBook(user: ReturnType<typeof userEvent.setup>) {
    await user.click(await screen.findByRole('button', { name: /Mistborn: The Final Empire/i }));
    const detail = await screen.findByRole('dialog', { name: /Mistborn: The Final Empire/i });
    await user.click(within(detail).getByRole('button', { name: /^play$/i }));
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
    await playContinueListeningBook(user);
    const audio = await waitFor(() => {
      const element = container.querySelector('audio');
      expect(element).toBeInTheDocument();
      return element!;
    });

    fireEvent.loadedMetadata(audio);
    fireEvent.play(audio);
    fireEvent.playing(audio);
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
    await playContinueListeningBook(user);
    const audio = await waitFor(() => {
      const element = container.querySelector('audio');
      expect(element).toBeInTheDocument();
      return element!;
    });
    fireEvent.loadedMetadata(audio);
    fireEvent.play(audio);
    fireEvent.playing(audio);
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

  it('renders a 5-slot bottom navigation bar and switches between Home, Browse, Saved, and Settings', async () => {
    stubApiFetch();
    const user = userEvent.setup();

    render(<App />);

    const nav = await screen.findByRole('navigation', { name: /primary/i });
    expect(nav).toBeInTheDocument();

    expect(screen.getByRole('button', { name: /^home$/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^browse$/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /now playing/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^saved$/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^settings$/i })).toBeInTheDocument();

    // Home shows Continue Listening
    await waitFor(() => {
      expect(screen.getByText('Continue Listening')).toBeInTheDocument();
    });

    // Switch to Browse -> shows search input
    await user.click(screen.getByRole('button', { name: /^browse$/i }));
    expect(screen.getByPlaceholderText(/search any audiobook/i)).toBeInTheDocument();

    // Switch to Saved -> shows Saved heading
    await user.click(screen.getByRole('button', { name: /^saved$/i }));
    expect(screen.getByRole('heading', { name: /^saved$/i })).toBeInTheDocument();

    // Switch to Settings -> shows Appearance & Playback Defaults
    await user.click(screen.getByRole('button', { name: /^settings$/i }));
    expect(screen.getByRole('heading', { name: /^settings$/i })).toBeInTheDocument();
    expect(screen.getByText(/appearance/i)).toBeInTheDocument();
  });

  it('follows live system appearance changes until a manual theme is selected', async () => {
    const media = Object.assign(new EventTarget(), { matches: false });
    vi.stubGlobal('matchMedia', () => media);
    const { getPrefs } = stubApiFetch({ theme: 'dark' });
    const user = userEvent.setup();

    try {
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
    } finally {
      vi.unstubAllGlobals();
    }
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
    await user.click(
      screen.getByRole('checkbox', { name: /adjust remaining time for playback speed/i })
    );

    await waitFor(() => {
      expect(getPrefs()).toMatchObject({
        theme: 'dark',
        defaultSpeed: 1.5,
        skipBackSeconds: 10,
        skipForwardSeconds: 45,
        adjustRemainingTimeForSpeed: false,
      });
    });
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/preferences',
      expect.objectContaining({ method: 'PUT' })
    );
  });

  it('displays active cover thumbnail and progress ring in center Now Playing launcher and opens full-screen player', async () => {
    stubApiFetch({ skipBackSeconds: 10, skipForwardSeconds: 45, defaultSpeed: 1.5 });
    const user = userEvent.setup();

    render(<App />);

    const bookCard = await screen.findByText('Mistborn: The Final Empire');
    await user.click(bookCard);
    const detailDialog = await screen.findByRole('dialog', {
      name: 'Mistborn: The Final Empire',
    });
    await user.click(
      within(detailDialog).getByRole('button', { name: /^Play$/i })
    );

    // Clicking Play on the book card immediately opens full-screen Now Playing
    const dialog = await screen.findByRole('dialog', { name: /now playing/i });
    expect(dialog).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /back 10 seconds/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /forward 45 seconds/i })).toBeInTheDocument();
    expect(screen.getByText('1.5x Speed')).toBeInTheDocument();

    const nowPlayingBtn = await screen.findByRole('button', {
      name: /now playing: mistborn: the final empire/i,
    });
    expect(nowPlayingBtn).toBeInTheDocument();
    expect(screen.getByTestId('now-playing-progress-ring')).toBeInTheDocument();
    expect(screen.getByTestId('now-playing-state-badge')).toBeInTheDocument();

    const thumb = nowPlayingBtn.querySelector('img');
    expect(thumb).toHaveAttribute('src', '/api/covers/item-1');

    // Minimizing and clicking center launcher re-opens full-screen Now Playing sheet
    await user.click(screen.getByRole('button', { name: /minimize/i }));
    expect(screen.queryByRole('dialog', { name: /now playing/i })).not.toBeInTheDocument();
    await user.click(nowPlayingBtn);
    expect(await screen.findByRole('dialog', { name: /now playing/i })).toBeInTheDocument();
  });

  it('navigates to dedicated Series and Author views from CatalogCard and BookDetailModal', async () => {
    const { fetchMock } = stubApiFetch();
    const user = userEvent.setup();

    render(<App />);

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
    expect(
      within(screen.getByTestId('collection-books-container')).getByText('Finished')
    ).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/series/The%20Stormlight%20Archive',
      expect.any(Object)
    );

    // Navigate back Home and tap the CatalogBook card to open the detail sheet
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

  it('bookmarks and unsaves a CatalogBook from BookDetailModal and displays it in the Saved tab', async () => {
    const { fetchMock } = stubApiFetch();
    const user = userEvent.setup();

    render(<App />);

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
    await user.click(screen.getByRole('button', { name: /^Saved$/i }));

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
      if (url === '/api/home') {
        return new Response(JSON.stringify(unownedHome), { status: 200 });
      }
      return baseImpl(input, init);
    });

    const user = userEvent.setup();
    render(<App />);

    const bookTrigger = await screen.findByRole('button', {
      name: /The Way of Kings/i,
    });
    await user.click(bookTrigger);

    const dialog = await screen.findByRole('dialog', { name: /The Way of Kings/i });
    await user.click(within(dialog).getByRole('button', { name: /Import & Play/i }));

    // Close modal and switch to Saved tab
    await user.click(within(dialog).getByRole('button', { name: /^Close$/i }));
    await user.click(screen.getByRole('button', { name: /^Saved$/i }));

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
    const playBtn = screen.getByRole('button', { name: /^Play$/i });
    await user.click(playBtn);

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

  it.each(['disconnect', 'silent stream'])('recovers from a GrabJob SSE %s during processing', async (failure) => {
    const instances: MockEventSource[] = [];
    class MockEventSource extends EventTarget {
      onmessage: ((ev: MessageEvent) => void) | null = null;
      onerror: (() => void) | null = null;
      close = vi.fn();
      constructor(url: string) {
        super();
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
      if (url === '/api/home') {
        return new Response(JSON.stringify(unownedHome), { status: 200 });
      }
      if (url === '/api/jobs/job-1' && failure === 'disconnect') {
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
    const app = render(<App />);

    await user.click(
      await screen.findByRole('button', { name: /The Way of Kings/i })
    );
    const dialog = await screen.findByRole('dialog', {
      name: /The Way of Kings/i,
    });
    await user.click(
      within(dialog).getByRole('button', { name: /Import & Play/i })
    );

    if (failure === 'silent stream') vi.useFakeTimers();
    try {
      const processing: GrabJob = {
        id: 'job-1',
        title: 'The Way of Kings',
        asins: ['B003ZWFO7E'],
        status: 'processing',
        progress: 100,
        message: 'Importing into your library…',
        libraryItemId: null,
      };
      const publish = (stream: MockEventSource, job: GrabJob) => {
        stream.onmessage?.(new MessageEvent('message', { data: JSON.stringify(job) }));
      };
      act(() => publish(instances[0], processing));
      expect(within(dialog).getByText(/Importing into your library/i)).toBeInTheDocument();

      if (failure === 'silent stream') {
        await act(async () => {
          await vi.advanceTimersByTimeAsync(20_000);
          instances[0].dispatchEvent(new MessageEvent('heartbeat', { data: '{}' }));
          await vi.advanceTimersByTimeAsync(41_000);
        });
        expect(instances[0].close).not.toHaveBeenCalled();
        expect(instances).toHaveLength(1);

        await act(async () => vi.advanceTimersByTimeAsync(21_000));
        expect(instances[0].close).toHaveBeenCalled();
        expect(instances).toHaveLength(2);
        await act(async () => publish(instances[1], {
          ...processing,
          status: 'ready',
          message: 'Ready to play!',
          libraryItemId: 'abs-item-77',
        }));
        expect(instances[1].close).toHaveBeenCalled();
      } else {
        await act(async () => instances[0].onerror?.());
      }

      expect(fetchMock).toHaveBeenCalledWith('/api/jobs/job-1', expect.anything());
      expect(fetchMock).toHaveBeenCalledWith('/api/player/abs-item-77/play', expect.objectContaining({ method: 'POST' }));
    } finally {
      app.unmount();
      vi.useRealTimers();
    }
  });
  it('renders Continue Listening at the top followed by personalized recommendation and discover shelves with green inLibrary checkmarks', async () => {
    stubApiFetch();
    const user = userEvent.setup();

    render(<App />);

    const continueHeading = await screen.findByRole('heading', {
      name: /Continue Listening/i,
    });
    const recHeading = await screen.findByRole('heading', {
      name: /Next in Mistborn/i,
    });
    const discoverHeading = await screen.findByRole('heading', {
      name: /Epic Fantasy/i,
    });

    // Continue Listening appears before recommendationRows, which appear before discoverRows
    expect(
      continueHeading.compareDocumentPosition(recHeading) &
        Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
    expect(
      recHeading.compareDocumentPosition(discoverHeading) &
        Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();

    // Recently Added is not rendered as a primary shelf
    expect(
      screen.queryByRole('heading', { name: /Recently Added/i })
    ).not.toBeInTheDocument();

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

    // Tapping a recommendation CatalogBook card opens its detail sheet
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
        title: 'Top Picks',
        items: [ownedBook, unownedBook],
      },
    ],
  };

  const fantasyResponse: BrowseCategoryResponse = {
    category: { id: 'fantasy', label: 'Fantasy', query: 'fantasy' },
    items: [ownedBook, fantasyUnowned],
  };

  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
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
  it('renders search bar, genre chips, discover sections, and subtle green inLibrary checkmarks', async () => {
    stubBrowseFetch();
    const user = userEvent.setup();

    render(<App />);

    await user.click(await screen.findByRole('button', { name: /^browse$/i }));

    expect(
      screen.getByPlaceholderText(/search any audiobook/i)
    ).toBeInTheDocument();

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

    const resultBtn = await screen.findByRole('button', {
      name: /Project Hail Mary/i,
    });
    await user.click(resultBtn);

    const dialog = await screen.findByRole('dialog', {
      name: /Project Hail Mary/i,
    });
    expect(dialog).toBeInTheDocument();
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

describe('Play Queue, Auto-Series Enqueue & Pre-Grab', () => {
  function makeSeriesBook(
    id: string,
    title: string,
    seq: string,
    libraryItemId: string | null
  ): CatalogBook {
    const edition = {
      asins: [`ASIN-${id}`],
      primaryAsin: `ASIN-${id}`,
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

  it('auto-enqueues remaining series books on play, respects clear/override, and pre-grabs next unowned book once near 90% / 15m remaining', async () => {
    const { grabCalls } = stubQueueFetch();
    const user = userEvent.setup();

    const { container } = render(<App />);

    // Open The Way of Kings (#1 in The Stormlight Archive) and click Play
    const wayOfKingsCard = await screen.findByRole('button', {
      name: /The Way of Kings/i,
    });
    await user.click(wayOfKingsCard);

    const bookDialog = await screen.findByRole('dialog', {
      name: /The Way of Kings/i,
    });
    await user.click(within(bookDialog).getByRole('button', { name: /^Play$/i }));

    // Open Now Playing -> Queue drawer
    const nowPlayingBtn = await screen.findByRole('button', {
      name: /^Now Playing:/i,
    });
    await user.click(nowPlayingBtn);

    const queueBtn = await screen.findByRole('button', { name: /^queue/i });
    await user.click(queueBtn);

    // Remaining series books (#2 Words of Radiance, #3 Oathbringer) are auto-enqueued in order
    expect(await screen.findByText('Words of Radiance')).toBeInTheDocument();
    expect(screen.getByText('Oathbringer')).toBeInTheDocument();

    // Advance audio to 15 min remaining (2700 / 3600) -> pre-grabs Words of Radiance once
    const audio = container.querySelector('audio') as HTMLAudioElement;
    expect(audio).not.toBeNull();

    await act(async () => {
      audio.currentTime = 2700;
      fireEvent.timeUpdate(audio);
      audio.currentTime = 3300;
      fireEvent.timeUpdate(audio);
    });

    await waitFor(() => {
      expect(grabCalls).toHaveLength(1);
    });
    expect(grabCalls[0]).toEqual({
      title: 'Words of Radiance',
      asins: ['ASIN-cat-2'],
    });

    // Clear queue -> marks overridden, so re-playing The Way of Kings does NOT re-populate
    await user.click(screen.getByRole('button', { name: /clear queue/i }));
    await waitFor(() => {
      expect(screen.queryByText('Words of Radiance')).not.toBeInTheDocument();
    });

    // Minimize player and replay The Way of Kings -> queue stays empty
    await user.click(screen.getByRole('button', { name: /minimize/i }));
    await user.click(
      screen.getAllByRole('button', { name: /The Way of Kings/i })[0]
    );
    const replayDialog = await screen.findByRole('dialog', {
      name: /The Way of Kings/i,
    });
    await user.click(within(replayDialog).getByRole('button', { name: /^Play$/i }));

    await user.click(
      await screen.findByRole('button', { name: /^Now Playing:/i })
    );
    expect(
      screen.getByText(/Play queue is empty/i)
    ).toBeInTheDocument();
  });

  it('adds an unowned book via + Queue, immediately kicks off download & import, and advances to it without duplicate grab when current book ends', async () => {
    const { fetchMock, grabCalls } = stubQueueFetch();
    const user = userEvent.setup();

    const { container } = render(<App />);

    // First, add The Well of Ascension from recommendation row via + Queue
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

    // Adding an unowned book to the queue immediately kicks off /api/jobs/grab
    await waitFor(() => {
      expect(grabCalls).toHaveLength(1);
    });
    expect(grabCalls[0]).toEqual({
      title: 'The Well of Ascension',
      asins: ['B002V0Q002'],
    });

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
    expect(grabCalls).toHaveLength(1);

    await user.click(within(kingsDialog).getByRole('button', { name: /^Play$/i }));

    const audio = await waitFor(() => {
      const el = container.querySelector('audio');
      if (!el) throw new Error('no audio');
      return el;
    });

    await act(async () => {
      fireEvent.ended(audio);
    });

    // Advancing to The Well of Ascension reuses the in-flight grab without duplicating it
    expect(grabCalls).toHaveLength(1);
  });

  it('pre-grabs nextItem.edition and avoids duplicate grab when advancing to an already in-flight queued book', async () => {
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

    // Near end -> pre-grabs nextItem.edition (ASIN-GA-CUSTOM), not defaultEdition
    await act(async () => {
      audio.currentTime = 2700;
      fireEvent.timeUpdate(audio);
    });

    await waitFor(() => {
      expect(grabCalls).toHaveLength(1);
    });
    expect(grabCalls[0]).toEqual({
      title: 'Words of Radiance',
      asins: ['ASIN-GA-CUSTOM'],
    });

    // Book ends while pre-grab is still in flight -> must NOT trigger a duplicate grab
    await act(async () => {
      fireEvent.ended(audio);
    });

    await waitFor(() => {
      expect(grabCalls).toHaveLength(1);
    });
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
            items: makeHomeFeed().recommendationRows[0].items,
          });
        }
        if (url === '/api/authors/Brandon%20Sanderson') {
          return Response.json({
            author: 'Brandon Sanderson',
            items: makeHomeFeed().recommendationRows[0].items,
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

  it('opens BookDetailModal when tapping a Continue Listening card and steps back one level on popstate', async () => {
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
            items: makeHomeFeed().recommendationRows[0].items,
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

    // 2. Return to Home tab and tap Continue Listening card -> opens BookDetailModal
    await user.click(screen.getByRole('button', { name: 'Home' }));
    await user.click(screen.getByText('Mistborn: The Final Empire'));

    const dialog = await screen.findByRole('dialog', {
      name: 'Mistborn: The Final Empire',
    });
    expect(
      within(dialog).getByRole('button', { name: 'Brandon Sanderson' })
    ).toBeInTheDocument();
    expect(
      within(dialog).getByRole('button', { name: 'Mistborn #1' })
    ).toBeInTheDocument();

    // 3. Hardware Back (popstate) closes BookDetailModal instead of exiting
    await act(async () => {
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    expect(
      screen.queryByRole('dialog', { name: 'Mistborn: The Final Empire' })
    ).not.toBeInTheDocument();

    // 4. Play from BookDetailModal immediately opens Now Playing, then Back minimizes Now Playing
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

    await act(async () => {
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    expect(
      screen.queryByRole('dialog', { name: /Now Playing/i })
    ).not.toBeInTheDocument();

    pushStateSpy.mockRestore();
  });

  it('displays Play Queue in the Saved section and allows reordering, removing, and clearing', async () => {
    const wayOfKings = makeSeriesBook('cat-1', 'The Way of Kings', '1', 'item-99');
    const wordsOfRadiance = makeSeriesBook('cat-2', 'Words of Radiance', '2', null);
    stubQueueFetch({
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
    await user.click(screen.getByRole('button', { name: /^Saved$/i }));

    const queueSection = await screen.findByRole('region', {
      name: /Play Queue/i,
    });
    expect(within(queueSection).getByText('Play Queue (2)')).toBeInTheDocument();
    expect(within(queueSection).getByText('The Way of Kings')).toBeInTheDocument();
    expect(within(queueSection).getByText('Words of Radiance')).toBeInTheDocument();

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
    expect(within(queueSection).getByText('Play Queue (0)')).toBeInTheDocument();
    expect(
      within(queueSection).getByText(/Play queue is empty/i)
    ).toBeInTheDocument();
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
      if (url === '/api/home') {
        const feed = makeHomeFeed();
        feed.discoverRows[0].items = [richBook];
        return Promise.resolve(new Response(JSON.stringify(feed), { status: 200 }));
      }
      if (url === '/api/narrators/Michael%20Kramer') {
        return Promise.resolve(
          new Response(
            JSON.stringify({ narrator: 'Michael Kramer', items: [richBook] }),
            { status: 200 }
          )
        );
      }
      if (url === '/api/browse/categories/genre%3AEpic') {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              category: { id: 'genre:Epic', label: 'Epic', query: 'Epic' },
              items: [richBook],
            }),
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

    // Open book detail sheet -> click Narrator
    await user.click(
      await screen.findByRole('button', { name: /The Way of Kings/i })
    );
    const dialog1 = await screen.findByRole('dialog', {
      name: /The Way of Kings/i,
    });
    await user.click(
      within(dialog1).getByRole('button', { name: 'Narrator: Michael Kramer' })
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
      await screen.findByRole('heading', { name: 'Epic (1)' })
    ).toBeInTheDocument();
    expect(screen.getByRole('searchbox')).toHaveValue('');

    // Open book detail sheet from filtered Browse view -> click Publisher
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
    await user.click(screen.getByRole('button', { name: /Mistborn: The Final Empire/i }));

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

    await screen.findByText('Mistborn: The Final Empire');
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
  });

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

    const ownedBook = makeSeriesBook('cat-1', 'The Way of Kings', '1', 'item-99');
    const missingBase2 = makeSeriesBook('cat-2', 'Words of Radiance', '2', null);
    const missingBook2: CatalogBook = {
      ...missingBase2,
      defaultEdition: {
        ...missingBase2.defaultEdition,
        asins: ['B00WOR0002'],
        primaryAsin: 'B00WOR0002',
      },
    };
    const missingBase3 = makeSeriesBook('cat-3', 'Oathbringer', '3', null);
    const missingBook3: CatalogBook = {
      ...missingBase3,
      defaultEdition: {
        ...missingBase3.defaultEdition,
        asins: ['B00OATH003'],
        primaryAsin: 'B00OATH003',
      },
    };
    const upcomingBase = makeSeriesBook('cat-4', 'Stormlight Six', '6', null);
    const upcomingEdition = {
      ...upcomingBase.defaultEdition,
      asins: ['B00FUTR006'],
      primaryAsin: 'B00FUTR006',
      releaseDate: '2099-05-01',
    };
    const upcomingBook: CatalogBook = {
      ...upcomingBase,
      defaultEdition: upcomingEdition,
      editions: [upcomingEdition],
    };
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

    await user.click(
      await screen.findByRole('button', { name: /The Stormlight Archive #1/i })
    );
    expect(
      await screen.findByRole('heading', { name: 'The Stormlight Archive' })
    ).toBeInTheDocument();

    // Only unowned released books get checkboxes (not owned or upcoming)
    expect(
      screen.getByRole('checkbox', { name: 'Select Words of Radiance' })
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

    await user.click(await screen.findByText('Mistborn: The Final Empire'));
    const detail = await screen.findByRole('dialog', {
      name: 'Mistborn: The Final Empire',
    });
    await user.click(within(detail).getByRole('button', { name: /^Play$/i }));

    await screen.findByRole('dialog', { name: /now playing/i });
    await user.click(screen.getByRole('button', { name: /1x speed/i }));
    await user.click(screen.getByRole('button', { name: /\+0\.05x/i }));
    await user.click(screen.getByRole('button', { name: /\+0\.05x/i }));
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

    await user.click(await screen.findByText('Mistborn: The Final Empire'));
    const detail2 = await screen.findByRole('dialog', {
      name: 'Mistborn: The Final Empire',
    });
    await user.click(within(detail2).getByRole('button', { name: /^Play$/i }));

    expect(
      await screen.findByRole('button', { name: /1\.1x speed/i })
    ).toBeInTheDocument();
  });
});
