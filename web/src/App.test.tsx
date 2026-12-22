import { CatalogCollectionView } from './components/CatalogCollectionView';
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
import { enqueueOfflineMutation, readOfflineMutations, setLastKnownUser, writeOfflineSnapshot } from './offline/offlineStore';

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

function stubApiFetch(initialPrefs?: Partial<UserPreferences>, userType = 'user') {
  const home = makeHomeFeed();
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

    if (url === '/api/preferences' && (!init?.method || init.method === 'GET')) {
      return new Response(JSON.stringify({ preferences: prefs }), { status: 200 });
    }

    if (url === '/api/preferences' && init?.method === 'PUT') {
      const patch = JSON.parse(String(init.body ?? '{}')) as Partial<UserPreferences>;
      prefs = { ...prefs, ...patch, updatedAt: Date.now() };
      return new Response(JSON.stringify({ preferences: prefs }), { status: 200 });
    }

    if (url === '/api/home') {
      return new Response(JSON.stringify(home), { status: 200 });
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
  return { fetchMock, getPrefs: () => prefs, home };
}

describe('App phone-first shell, navigation, and themes', () => {
  it.each(['admin', 'root'])('links to the connection dashboard for an Audiobookshelf %s', async (type) => {
    stubApiFetch(undefined, type);
    render(<App />);
    expect(await screen.findByRole('link', { name: 'Dashboard' })).toHaveAttribute('href', '/setup');
  });

  it('renders a 5-slot bottom navigation bar and switches between Home, Browse, Saved, and Settings', async () => {
    stubApiFetch();
    const user = userEvent.setup();

    render(<App />);

    const nav = await screen.findByRole('navigation', { name: /primary/i });
    expect(nav).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Dashboard' })).not.toBeInTheDocument();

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

  it('uses the listener’s remembered speed and the player’s percentage before resuming', async () => {
    const { home } = stubApiFetch({ defaultSpeed: 1.5 });
    const book = home.continueListening[0]!;
    book.duration = 24000;
    book.progress = { ...book.progress!, duration: 24000, currentTime: 9000, progress: 0.375 };
    localStorage.setItem('audiostream:book-speed:u1:item-1', '1.25');
    render(<App />);
    const featured = await screen.findByRole('region', { name: 'Continue Listening' });
    expect(featured).toHaveTextContent('37% listened 3h 20m left');
    expect(within(featured).getByRole('progressbar')).toHaveAttribute('aria-valuenow', '37');
  });

  it('resumes directly from an In Progress shelf even if the cover fails to load', async () => {
    const { home, fetchMock } = stubApiFetch();
    const book = home.continueListening[0]!;
    home.continueListening.push({
      ...book, id: 'item-2', title: 'The Newer Book', authorName: 'Anne Bell, Ben Reed',
      progress: { ...book.progress!, lastUpdate: book.progress!.lastUpdate + 1 },
    });
    const user = userEvent.setup();
    render(<App />);
    const featured = await screen.findByRole('region', { name: 'Continue Listening' });
    expect(featured).toHaveTextContent('The Newer Book');
    expect(within(featured).getByRole('button', { name: 'Ben Reed' })).toBeEnabled();
    const details = screen.getByRole('button', { name: 'Details for Mistborn: The Final Empire' });
    fireEvent.error(details.querySelector('img')!);
    expect(details.querySelector('img')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Resume Mistborn: The Final Empire' }));
    expect(await screen.findByRole('dialog', { name: /now playing/i })).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledWith('/api/player/item-1/play', expect.objectContaining({ method: 'POST' }));
  });

  it('resumes from Home and keeps playback controls available in the mini-player', async () => {
    const { fetchMock } = stubApiFetch({ skipBackSeconds: 10, skipForwardSeconds: 45, defaultSpeed: 1.5 });
    const user = userEvent.setup();

    render(<App />);

    const featured = await screen.findByRole('region', { name: 'Continue Listening' });
    expect(featured).toHaveTextContent('25% listened 30m left');
    await user.click(within(featured).getByRole('button', { name: 'Resume Mistborn: The Final Empire' }));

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
    expect(await screen.findByRole('button', {name:'Words of Radiance'})).toBeVisible();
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
    await user.click(within(dialog).getByRole('button', {name:'More actions'}));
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

  it('bookmarks and unsaves a CatalogBook from BookDetailModal and displays it in the Saved tab', async () => {
    const { fetchMock } = stubApiFetch();
    const user = userEvent.setup();

    render(<App />);

    const bookTrigger = await screen.findByRole('button', {
      name: /The Way of Kings/i,
    });
    await user.click(bookTrigger);

    const dialog = await screen.findByRole('dialog', { name: /The Way of Kings/i });
    await user.click(within(dialog).getByRole('button', { name: /^Save for later$/i }));

    await waitFor(() => {
      expect(
        within(dialog).getByRole('button', { name: /^Saved for later$/i })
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
      screen.getByRole('button', { name: /^Downloads/i })
    ).toBeInTheDocument();

    // Re-open from Saved and unsave
    await user.click(
      screen.getByRole('button', { name: /The Way of Kings.*Brandon Sanderson/i })
    );
    const savedDialog = await screen.findByRole('dialog', {
      name: /The Way of Kings/i,
    });
    await user.click(within(savedDialog).getByRole('button', { name: /^Saved for later$/i }));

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
    await user.click(within(dialog).getByRole('button', { name: /Request & play/i }));

    // Close modal and switch to Saved tab
    await user.click(within(dialog).getByRole('button', { name: /^Close$/i }));
    await user.click(screen.getByRole('button', { name: /^Saved$/i }));
    await user.click(screen.getByRole('button', {name:/^Requests/}));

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

  it('recovers from an SSE disconnect during processing via GET /api/jobs/:id fallback instead of staying stuck on Importing', async () => {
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
    render(<App />);

    await user.click(
      await screen.findByRole('button', { name: /The Way of Kings/i })
    );
    const dialog = await screen.findByRole('dialog', {
      name: /The Way of Kings/i,
    });
    await user.click(
      within(dialog).getByRole('button', { name: /Request & play/i })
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

    act(() => {
      instances[0]?.onerror?.();
    });

    // Fallback GET /api/jobs/job-1 recovers 'ready' and launches playback automatically
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/jobs/job-1',
        expect.anything()
      );
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/player/abs-item-77/play',
        expect.objectContaining({ method: 'POST' })
      );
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

it('reveals the next genre profile books when the listener scrolls to the bottom', () => {
  let top = 2000;
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(
    () => new DOMRect(0, top, 100, 40)
  );
  const items = Array.from({ length: 26 }, (_, index) =>
    makeCatalogBook({ id: String(index), title: `Sci-Fi book ${index + 1}` })
  );
  render(<CatalogCollectionView type="genre" name="Sci-Fi" items={items}
    loading={false} error={null} onBack={() => {}} renderCard={(book) => book.title} />);
  expect(screen.getByText('Sci-Fi book 24')).toBeInTheDocument();
  expect(screen.queryByText('Sci-Fi book 25')).toBeNull();
  top = window.innerHeight - 40;
  act(() => { window.dispatchEvent(new Event('scroll')); });
  expect(screen.getByText('Sci-Fi book 26')).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull();
});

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

  it('keeps cached category books visible while a revisit refreshes', async () => {
    const { fetchMock } = stubBrowseFetch();
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole('button', { name: /^browse$/i }));
    const chip = await screen.findByRole('button', { name: 'Fantasy' });
    await user.click(chip);
    await screen.findByText('The Name of the Wind');
    await user.click(chip);
    fetchMock.mockResolvedValueOnce(new Response('{}', { status: 503 }));
    await user.click(chip);
    expect(screen.getByText('The Name of the Wind')).toBeInTheDocument();
  });

  it('retries a failed category without leaving Browse', async () => {
    const { fetchMock } = stubBrowseFetch();
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole('button', { name: /^browse$/i }));
    const category = await screen.findByRole('button', { name: 'Fantasy' });
    fetchMock.mockResolvedValueOnce(new Response('{}', { status: 503 }));
    await user.click(category);
    expect(await screen.findByRole('alert')).toHaveTextContent('Couldn’t load Fantasy audiobooks.');
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('The Name of the Wind')).toBeInTheDocument();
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

    // Tap unowned CatalogBook card -> opens detail sheet with Request & play
    await user.click(
      screen.getByRole('button', { name: /The Name of the Wind/i })
    );
    const dialog = await screen.findByRole('dialog', {
      name: /The Name of the Wind/i,
    });
    expect(dialog).toBeInTheDocument();
    expect(
      within(dialog).getByRole('button', { name: /Request & play/i })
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

  it('only sends the debounced query and retires the previous results while typing', async () => {
    const { fetchMock } = stubBrowseFetch();
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole('button', { name: /^browse$/i }));
    const input = screen.getByPlaceholderText(/search any audiobook/i);
    await user.type(input, 'Project');
    await screen.findByText('Results (1)');
    expect(screen.getByRole('button', { name: /Project Hail Mary/i })).toBeInTheDocument();
    await user.type(input, 's');
    expect.soft(screen.queryByRole('button', { name: /Project Hail Mary/i })).toBeNull();
    expect(fetchMock.mock.calls.map(([url]) => String(url)).filter(url =>
      url.startsWith('/api/search') || url.startsWith('/api/debug')
    )).toEqual(['/api/search?q=Project']);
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

    const nowPlaying = await screen.findByRole('dialog', { name: 'Now Playing' });
    const queueBtn = within(nowPlaying).getByRole('button', { name: /^queue/i });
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
    await user.click(within(replayDialog).getByRole('button', { name: /^Resume$/i }));

    const replayPlayer = await screen.findByRole('dialog', { name: 'Now Playing' });
    await user.click(within(replayPlayer).getByRole('button', { name: /^queue/i }));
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
    await user.click(within(wellDialog).getByRole('button', { name: /Request & queue/i }));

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
      within(reopenDialog).getByRole('button', { name: /^Resume$/i })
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

  it('does not announce a rejected queue addition', async () => {
    const { fetchMock, getQueueState } = stubQueueFetch();
    const user = userEvent.setup();
    render(<App />);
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
    await user.click(screen.getByRole('button', { name: /^Saved$/i }));
    await user.click(screen.getByRole('button', {name:/^Queue/}));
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
    await user.click(screen.getByRole('button', { name: /^Saved$/i }));
    await user.click(screen.getByRole('button', {name:/^Queue/}));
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

    await user.click(await screen.findByRole('button', { name: /The Way of Kings/i }));
    const currentBook = screen.getByRole('dialog', { name: 'The Way of Kings' });
    await user.click(within(currentBook).getByRole('button', { name: 'Play' }));
    const player = await screen.findByRole('dialog', { name: 'Now Playing' });
    const audio = container.querySelector('audio');
    expect(audio).toBeInTheDocument();

    await user.click(within(player).getByRole('button', { name: /^queue/i }));
    const queueSheet = screen.getByRole('dialog', { name: 'Play Queue' });
    await user.click(within(queueSheet).getByRole('button', { name: /Words of Radiance.*On Demand/i }));

    expect(grabCalls).toHaveLength(0);
    expect(getQueueState().items).toHaveLength(1);
    expect(container.querySelector('audio')).toBe(audio);
    const details = screen.getByRole('dialog', { name: book.title });
    expect(within(details).getByText('ASIN-QUEUED-EDITION')).toBeInTheDocument();

    await user.click(within(details).getByRole('button', { name: 'Request & play' }));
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
    await user.click(screen.getByRole('button', { name: /^Saved$/i }));
    await user.click(screen.getByRole('button', {name:/^Queue/}));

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
    await user.click(within(queueSection).getByRole('button', {name:'Edit queue'}));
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
  await user.click(screen.getByRole('button', { name: 'Saved' }));
  await user.click(screen.getByRole('button', {name:/^Downloads/}));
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

describe('dual-format imports', () => {
  it.each(['read', 'play', 'leave'] as const)('honors the %s launch intent when the two formats finish independently', async (intent) => {
    const streams: { onmessage: ((event: MessageEvent) => void) | null }[] = [];
    vi.stubGlobal('EventSource', class {
      onmessage = null;
      onerror = null;
      close() {}
      constructor() { streams.push(this); }
    });

    const book = makeHomeFeed().recommendationRows![0].items[0];
    const ebook = {
      book, status: 'ready',
      asset: { format: 'epub', source: 'Test catalog', revision: 'test-revision' },
    };
    let complete = false;
    const { fetchMock } = stubApiFetch();
    const original = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) => {
      const url = input.toString();
      if (url === '/api/ebooks' && init?.method === 'POST') {
        complete = intent !== 'leave';
        return Response.json({ item: complete ? ebook : { book, status: 'searching' } });
      }
      if (url === '/api/ebooks') return Response.json({ items: complete ? [ebook] : [] });
      if (url.startsWith('/api/ebooks/chapters?')) {
        return Response.json({ chapters: [{ title: 'Prologue', paragraphs: ['The first passage.'] }] });
      }
      if (url === '/api/player/imported/play') {
        return Response.json({ session: { ...makePlaybackSession(), libraryItemId: 'imported' } });
      }
      return original(input, init);
    });

    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole('button', { name: /The Well of Ascension/i }));
    const dialog = screen.getByRole('dialog', { name: /The Well of Ascension/i });
    await user.click(within(dialog).getByRole('button', {
      name: intent === 'play' ? 'Request & play' : 'Import & Read',
    }));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith('/api/ebooks', expect.objectContaining({ method: 'POST' }));
      expect(fetchMock).toHaveBeenCalledWith('/api/jobs/grab', expect.objectContaining({ method: 'POST' }));
      expect(streams.length).toBeGreaterThan(0);
    });

    if (intent === 'read') expect(await screen.findByText('The first passage.')).toBeVisible();
    if (intent === 'play') {
      expect(await within(dialog).findByRole('button', { name: /^Read$/ })).toBeVisible();
      expect(screen.queryByRole('region', { name: 'Ebook reader' })).toBeNull();
    }
    if (intent === 'leave') {
      await user.click(within(dialog).getByRole('button', { name: 'Close' }));
      complete = true;
      await user.click(screen.getByRole('button', { name: /^Saved$/ }));
      await user.click(screen.getByRole('button', {name:/^Requests/}));
      expect(await screen.findByRole('button', { name: /^Read$/ })).toBeVisible();
    }

    act(() => {
      streams[0].onmessage?.(new MessageEvent('message', {
        data: JSON.stringify({
          id: 'job-1', title: book.title, asins: book.defaultEdition.asins,
          status: 'ready', progress: 100, message: null, libraryItemId: 'imported',
        }),
      }));
    });
    if (intent === 'play') {
      await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/player/imported/play', expect.anything()));
    } else {
      expect(fetchMock).not.toHaveBeenCalledWith('/api/player/imported/play', expect.anything());
    }
    if (intent === 'leave') expect(screen.queryByRole('region', { name: 'Ebook reader' })).toBeNull();
    vi.unstubAllGlobals();
  });
});

it('focuses the Home search shortcut immediately and keeps the query and filters across tabs', async () => {
  stubApiFetch();
  const user = userEvent.setup();
  render(<App />);
  await user.click(await screen.findByRole('button', { name: 'Search catalog' }));
  const search = screen.getByRole('searchbox');
  expect(search).toHaveFocus();
  await user.keyboard('Mistborn');
  await user.click(screen.getByRole('button', { name: 'Your library' }));
  await user.selectOptions(screen.getByLabelText('Listening progress'), 'In progress');
  await user.click(screen.getByRole('button', { name: 'Saved' }));
  await user.click(screen.getByRole('button', { name: 'Browse' }));
  expect(screen.getByRole('searchbox')).toHaveValue('Mistborn');
  expect(screen.getByLabelText('Listening progress')).toHaveValue('In progress');
  expect(screen.getByRole('button', { name: 'Your library' })).toHaveAttribute('aria-pressed', 'true');
});
