import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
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

describe('Finished audiobook playback', () => {
  it.each([
    { title: 'Closing Credits', time: 3350 },
    { title: 'Chapter 20', time: 3560 },
  ])('marks a LibraryItem finished when playback stops at $time in $title', async ({ title, time }) => {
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
    await user.click(await screen.findByRole('button', { name: /Mistborn: The Final Empire/i }));
    const audio = await waitFor(() => {
      const element = container.querySelector('audio');
      expect(element).toBeInTheDocument();
      return element!;
    });

    fireEvent.play(audio);
    audio.currentTime = time;
    fireEvent.timeUpdate(audio);
    fireEvent.pause(audio);

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/items/item-1/progress/finish',
        expect.objectContaining({ method: 'POST' })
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
    await user.click(await screen.findByRole('button', { name: /Mistborn: The Final Empire/i }));
    const audio = await waitFor(() => {
      const element = container.querySelector('audio');
      expect(element).toBeInTheDocument();
      return element!;
    });
    fireEvent.play(audio);
    audio.currentTime = 3560;
    fireEvent.timeUpdate(audio);
    fireEvent.pause(audio);

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/player/session/sess-1/sync',
        expect.objectContaining({ method: 'POST' })
      );
    });
    expect(fetchMock).not.toHaveBeenCalledWith('/api/items/item-1/progress/finish', expect.anything());
    expect(screen.getByRole('heading', { name: 'Continue Listening' })).toBeInTheDocument();
  });
});

describe('App phone-first shell, navigation, and themes', () => {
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

  it('displays active cover thumbnail and progress ring in center Now Playing launcher and opens full-screen player', async () => {
    stubApiFetch({ skipBackSeconds: 10, skipForwardSeconds: 45, defaultSpeed: 1.5 });
    const user = userEvent.setup();

    render(<App />);

    const bookCard = await screen.findByText('Mistborn: The Final Empire');
    await user.click(bookCard);

    const nowPlayingBtn = await screen.findByRole('button', {
      name: /now playing: mistborn: the final empire/i,
    });
    expect(nowPlayingBtn).toBeInTheDocument();
    expect(screen.getByTestId('now-playing-progress-ring')).toBeInTheDocument();
    expect(screen.getByTestId('now-playing-state-badge')).toBeInTheDocument();

    const thumb = nowPlayingBtn.querySelector('img');
    expect(thumb).toHaveAttribute('src', '/api/covers/item-1');

    // Clicking center launcher opens full-screen Now Playing sheet with user's skip intervals
    await user.click(nowPlayingBtn);
    const dialog = await screen.findByRole('dialog', { name: /now playing/i });
    expect(dialog).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /back 10 seconds/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /forward 45 seconds/i })).toBeInTheDocument();
    expect(screen.getByText('1.5x Speed')).toBeInTheDocument();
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
    expect(screen.getByText('Finished')).toBeInTheDocument();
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
      constructor() {
        instances.push(this);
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

  it('adds a book via + Queue in BookDetailModal and advances to it when current book ends', async () => {
    const { fetchMock } = stubQueueFetch();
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

    // Close modal and play Mistborn: The Final Empire from Continue Listening
    await user.click(within(wellDialog).getByRole('button', { name: /^Close$/i }));

    // Mock /api/player/item-1/play and /api/series/Mistborn
    // Start The Way of Kings (owned) and finish it -> should advance to The Well of Ascension (triggers grab)
    await user.click(
      screen.getAllByRole('button', { name: /The Way of Kings/i })[0]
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
      fireEvent.ended(audio);
    });

    // Advancing to unowned The Well of Ascension triggers grab for its defaultEdition
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/jobs/grab',
        expect.objectContaining({ method: 'POST' })
      );
    });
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
});
