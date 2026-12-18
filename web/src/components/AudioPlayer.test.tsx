import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createRef } from 'react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import type {
  CatalogBook,
  PlaybackSession,
  PlayQueueItem,
  UserPreferences,
} from '@audiostream/shared';
import { AudioPlayer, type AudioPlayerControls } from './AudioPlayer';

function makeSession(overrides?: Partial<PlaybackSession>): PlaybackSession {
  return {
    sessionId: 'sess-1',
    libraryItemId: 'item-1',
    title: 'Mistborn: The Final Empire',
    authorName: 'Brandon Sanderson',
    narratorName: 'Michael Kramer',
    coverUrl: '/api/covers/item-1',
    duration: 3600,
    currentTime: 1300, // inside Chapter 2 (1200..2400)
    chapters: [
      { id: 0, start: 0, end: 1200, title: 'Prologue' },
      { id: 1, start: 1200, end: 2400, title: 'Chapter 1: Ash' },
      { id: 2, start: 2400, end: 3600, title: 'Chapter 2: Mist' },
    ],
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
    ...overrides,
  };
}

function makePreferences(overrides?: Partial<UserPreferences>): UserPreferences {
  return {
    theme: 'dark',
    defaultSpeed: 1,
    skipForwardSeconds: 45,
    skipBackSeconds: 10,
    updatedAt: 0,
    ...overrides,
  };
}

describe('AudioPlayer Now Playing sheet', () => {
  it('announces source separately from pending sync and describes both seek positions', () => {
    const session = makeSession();
    const view = (online: boolean) => <AudioPlayer expanded session={session}
      autoPlay={false} onClose={vi.fn()} isOnline={online} pendingSyncCount={2} />;
    const { rerender } = render(view(true));
    expect(screen.getByRole('status')).toHaveTextContent('Streaming');
    expect(screen.getByText('2 pending sync')).toBeVisible();
    for (const scope of ['Chapter', 'Book']) {
      expect(screen.getByRole('slider', { name: scope + ' progress' }))
        .toHaveAttribute('aria-valuetext', expect.stringMatching(/elapsed.*remaining/));
    }
    rerender(view(false));
    expect(screen.getByRole('status')).toHaveTextContent('Waiting for server');
    rerender(view(true));
    expect(screen.getByRole('status')).toHaveTextContent('Streaming');
  });

  it('protects close and queue commands while locked and lets listeners minimize', () => {
    const close = vi.fn();
    render(<AudioPlayer session={makeSession()} autoPlay={false} onClose={close} />);
    fireEvent.click(screen.getByRole('button', {name: /Now Playing: Mistborn/}));
    fireEvent.click(screen.getByLabelText('Lock playback controls'));
    expect(screen.getByLabelText('Close player')).toBeDisabled();
    expect(screen.getByLabelText('Queue')).toBeDisabled();
    fireEvent.click(screen.getByLabelText('Minimize'));
    expect(screen.getByText('Controls locked')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', {name: /Now Playing: Mistborn/}));
    fireEvent.click(screen.getByLabelText('Unlock playback controls'));
    fireEvent.click(screen.getByLabelText('Close player'));
    expect(close).toHaveBeenCalledOnce();
  });

  it('keeps the last skip made before track metadata arrives', () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ ok: true })));
    const { container } = render(
      <AudioPlayer expanded session={makeSession()} autoPlay={false} onClose={vi.fn()} />
    );
    const audio = container.querySelector('audio')!;
    fireEvent.click(screen.getByRole('button', { name: /forward 30 seconds/i }));
    fireEvent.click(screen.getByRole('button', { name: /forward 30 seconds/i }));
    fireEvent.loadedMetadata(audio);
    expect(audio.currentTime).toBe(1360);
  });

  it.each([true, false])('keeps the position when the server stream is replaced by the download (playing = %s)', (playing) => {
    const session = makeSession();
    const props = { session, listenerId: 'alice', autoPlay: playing, onClose: vi.fn() };
    const worker = Object.getOwnPropertyDescriptor(navigator, 'serviceWorker');
    Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: { controller: {} } });
    try {
      const { container, rerender } = render(<AudioPlayer {...props} />);
      const audio = container.querySelector('audio')!;
      fireEvent.loadedMetadata(audio);
      if (playing) fireEvent.play(audio);
      audio.currentTime = 1325;
      fireEvent.timeUpdate(audio);
      const live = audio.src;
      const resume = vi.spyOn(audio, 'play').mockResolvedValue(undefined);

      // The original response can no longer supply audio after a server outage.
      rerender(<AudioPlayer {...props} isDownloaded />);
      expect(audio.src).not.toBe(live);
      expect(new URL(audio.src).pathname).toBe('/api/player/stream/item-1/ino-1');
      audio.currentTime = 0;
      fireEvent.loadedMetadata(audio);
      expect(audio.currentTime).toBe(1325);
      expect(resume).toHaveBeenCalledTimes(playing ? 1 : 0);
    } finally {
      if (worker) Object.defineProperty(navigator, 'serviceWorker', worker);
      else Reflect.deleteProperty(navigator, 'serviceWorker');
    }
  });

  it.each([
    ['unmetered Wi-Fi', { type: 'wifi' }, 15],
    ['metered cellular', { type: 'cellular' }, 30],
    ['missing connection information', undefined, 15],
  ] as const)('checkpoints continuous playback on %s', async (_name, info, cadence) => {
    vi.useFakeTimers();
    const original = Object.getOwnPropertyDescriptor(navigator, 'connection');
    Object.defineProperty(navigator, 'connection', { configurable: true, value: info });
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => Response.json({ ok: true }));
    vi.stubGlobal('fetch', fetchMock);
    const { container, unmount } = render(
      <AudioPlayer session={makeSession()} autoPlay={false} onClose={vi.fn()} />
    );
    const audio = container.querySelector('audio')!;
    try {
      fireEvent.loadedMetadata(audio);
      fireEvent.play(audio);
      for (let step = 1; step <= cadence * 2; step++) {
        audio.currentTime = 1300 + step;
        fireEvent.timeUpdate(audio);
        await act(() => vi.advanceTimersByTimeAsync(1000));
        expect(fetchMock).toHaveBeenCalledTimes(Math.floor(step / cadence));
      }
      expect(fetchMock.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).currentTime))
        .toEqual([1300 + cadence, 1300 + cadence * 2]);
    } finally {
      unmount();
      vi.useRealTimers();
      if (original) Object.defineProperty(navigator, 'connection', original);
      else Reflect.deleteProperty(navigator, 'connection');
    }
  });

  it.each(['pause', 'hidden', 'pagehide', 'close'] as const)(
    'checkpoints early listening on %s without stamping an idle position',
    async (event) => {
      const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => Response.json({ ok: true }));
      vi.stubGlobal('fetch', fetchMock);
      const onOfflineProgress = vi.fn();
      const { container, unmount } = render(
        <AudioPlayer session={makeSession()} autoPlay={false} onClose={vi.fn()} onOfflineProgress={onOfflineProgress} />
      );
      const audio = container.querySelector('audio')!;
      fireEvent.loadedMetadata(audio);
      fireEvent(window, new Event('pagehide'));
      expect(fetchMock).not.toHaveBeenCalled();

      fireEvent.play(audio);
      audio.currentTime = 1303;
      if (event === 'pause') fireEvent.pause(audio);
      else if (event === 'hidden') {
        vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
        fireEvent(document, new Event('visibilitychange'));
      } else if (event === 'pagehide') fireEvent(window, new Event('pagehide'));
      else unmount();

      await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
      const [url, init] = fetchMock.mock.calls[0];
      expect(url).toBe('/api/player/session/sess-1/sync');
      expect(JSON.parse(String(init?.body))).toMatchObject({
        libraryItemId: 'item-1', currentTime: 1303, changedAt: expect.any(Number),
      });
      if (event !== 'pause') {
        expect(init?.keepalive).toBe(true);
        expect(onOfflineProgress).toHaveBeenCalledWith(expect.objectContaining({ currentTime: 1303 }));
      }
    }
  );

  it.each(['pause', 'close'] as const)('reports time listened on %s after seeking back to the last checkpoint', async (action) => {
    const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => Response.json({ ok: true }));
    vi.stubGlobal('fetch', fetchMock);
    const controls = createRef<AudioPlayerControls>();
    const { container, unmount } = render(
      <AudioPlayer ref={controls} session={makeSession()} autoPlay={false} expanded onClose={vi.fn()} />
    );
    const audio = container.querySelector('audio')!;

    try {
      fireEvent.loadedMetadata(audio);
      fireEvent.play(audio);
      fireEvent.playing(audio);
      clock.mockReturnValue(5000);
      audio.currentTime = 1305;
      fireEvent.timeUpdate(audio);
      fireEvent.seeking(audio);
      audio.currentTime = 1300;
      fireEvent.seeked(audio);
      fireEvent.timeUpdate(audio);
      if (action === 'pause') fireEvent.pause(audio);
      else await act(() => controls.current!.close());

      await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
      const [url, init] = fetchMock.mock.calls[0];
      expect(url).toBe(`/api/player/session/sess-1/${action === 'pause' ? 'sync' : 'close'}`);
      expect(JSON.parse(String(init?.body))).toMatchObject({
        currentTime: 1300, timeListened: 5, changedAt: expect.any(Number),
      });
    } finally {
      unmount();
      clock.mockRestore();
    }
  });

  it.each([false, true])('journals an interrupted session close (online: %s)', async (online) => {
    const connectivity = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(online);
    const fetchMock = vi.fn(async (_url: string) => Response.json({}, { status: 502 }));
    vi.stubGlobal('fetch', fetchMock);
    const controls = createRef<AudioPlayerControls>();
    const onOfflineClose = vi.fn();
    const { container, unmount } = render(
      <AudioPlayer ref={controls} session={makeSession()} autoPlay={false}
        onClose={vi.fn()} onOfflineClose={onOfflineClose} />
    );
    const audio = container.querySelector('audio')!;

    try {
      fireEvent.loadedMetadata(audio);
      fireEvent.play(audio);
      audio.currentTime = 1325;
      await act(() => controls.current!.close());

      expect(fetchMock).toHaveBeenCalledTimes(online ? 1 : 0);
      expect(onOfflineClose).toHaveBeenCalledWith({
        sessionId: 'sess-1', libraryItemId: 'item-1', timestamp: expect.any(Number),
        checkpoint: { currentTime: 1325, duration: 3600, timeListened: 0 },
      });
    } finally {
      unmount();
      connectivity.mockRestore();
    }
  });

  it('reports five seconds of listening after a minute of buffering', () => {
    const clock = vi.spyOn(performance, 'now');
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => Response.json({ ok: true }));
    vi.stubGlobal('fetch', fetchMock);
    try {
      clock.mockReturnValue(0);
      const { container, unmount } = render(
        <AudioPlayer session={makeSession()} autoPlay={false} onClose={vi.fn()} />
      );
      const audio = container.querySelector('audio')!;
      fireEvent.loadedMetadata(audio);
      fireEvent.play(audio);
      fireEvent.waiting(audio);

      clock.mockReturnValue(60_000);
      fireEvent.playing(audio);
      clock.mockReturnValue(65_000);
      audio.currentTime = 1305;
      fireEvent.pause(audio);

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body))).toMatchObject({
        currentTime: 1305,
        timeListened: 5,
      });
      unmount();
    } finally {
      clock.mockRestore();
    }
  });

  it('reports elapsed listening across speed and track changes, with no time for paused jumps', () => {
    const clock = vi.spyOn(performance, 'now');
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => Response.json({ ok: true }));
    vi.stubGlobal('fetch', fetchMock);
    const session = makeSession();
    const [firstTrack] = session.tracks;
    session.tracks = [
      { ...firstTrack, duration: 1810 },
      { ...firstTrack, index: 1, ino: 'ino-2', startOffset: 1810, duration: 1790, streamUrl: '/second.mp3' },
    ];
    const onBookEnded = vi.fn();

    try {
      clock.mockReturnValue(0);
      const { container, unmount } = render(
        <AudioPlayer session={session} autoPlay={false} expanded onClose={vi.fn()} onBookEnded={onBookEnded} />
      );
      const audio = container.querySelector('audio')!;
      fireEvent.loadedMetadata(audio);
      clock.mockReturnValue(20_000);
      fireEvent.click(screen.getByRole('button', { name: /previous chapter/i }));
      clock.mockReturnValue(40_000);
      fireEvent.change(screen.getByLabelText(/book progress/i), { target: { value: '1800' } });

      fireEvent.play(audio);
      fireEvent.playing(audio);
      clock.mockReturnValue(42_000);
      audio.currentTime = 1802;
      fireEvent.timeUpdate(audio);
      fireEvent.click(screen.getByRole('button', { name: /1x Speed/i }));
      fireEvent.click(screen.getByRole('button', { name: '2x' }));
      expect(audio.playbackRate).toBe(2);
      clock.mockReturnValue(46_000);
      audio.currentTime = 1810;
      fireEvent.timeUpdate(audio);
      fireEvent.ended(audio);

      expect(onBookEnded).not.toHaveBeenCalled();
      expect(audio.getAttribute('src')).toBe('/second.mp3');
      clock.mockReturnValue(76_000);
      fireEvent.loadedMetadata(audio);
      fireEvent.play(audio);
      fireEvent.playing(audio);
      clock.mockReturnValue(79_000);
      audio.currentTime = 6;
      fireEvent.pause(audio);
      const reports = fetchMock.mock.calls.map(([, init]) => JSON.parse(String(init?.body)));

      expect(reports).toEqual([
        expect.objectContaining({ currentTime: 1200, timeListened: 0 }),
        expect.objectContaining({ currentTime: 1800, timeListened: 0 }),
        expect.objectContaining({ currentTime: 1816, timeListened: 9 }),
      ]);
      unmount();
    } finally {
      clock.mockRestore();
    }
  });

  it('excludes time spent seeking during playback from consecutive progress reports', () => {
    const clock = vi.spyOn(performance, 'now');
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => Response.json({ ok: true }));
    vi.stubGlobal('fetch', fetchMock);
    try {
      clock.mockReturnValue(0);
      const { container, unmount } = render(
        <AudioPlayer session={makeSession()} autoPlay={false} expanded onClose={vi.fn()} />
      );
      const audio = container.querySelector('audio')!;
      fireEvent.loadedMetadata(audio);
      vi.spyOn(audio, 'paused', 'get').mockReturnValue(false);
      vi.spyOn(audio, 'readyState', 'get').mockReturnValue(HTMLMediaElement.HAVE_FUTURE_DATA);
      fireEvent.play(audio);
      fireEvent.playing(audio);

      clock.mockReturnValue(4_000);
      fireEvent.change(screen.getByLabelText(/book progress/i), { target: { value: '1500' } });
      fireEvent.seeking(audio);

      clock.mockReturnValue(14_000);
      fireEvent.seeked(audio);
      clock.mockReturnValue(17_000);
      audio.currentTime = 1503;
      fireEvent(window, new Event('pagehide'));

      clock.mockReturnValue(19_000);
      audio.currentTime = 1505;
      fireEvent.pause(audio);

      expect(fetchMock.mock.calls.map(([, init]) => JSON.parse(String(init?.body)))).toEqual([
        expect.objectContaining({ currentTime: 1500, timeListened: 4 }),
        expect.objectContaining({ currentTime: 1503, timeListened: 3 }),
        expect.objectContaining({ currentTime: 1505, timeListened: 2 }),
      ]);
      unmount();
    } finally {
      clock.mockRestore();
    }
  });

  it('applies cover-art ambient accents and supports chapter + book scrubbing, configured skips, and chapter stepping', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }))
    );

    const user = userEvent.setup();
    const { container } = render(
      <AudioPlayer
        session={makeSession()}
        preferences={makePreferences()}
        expanded
        onClose={vi.fn()}
      />
    );

    const dialog = screen.getByRole('dialog', { name: /now playing/i });
    expect(dialog).toBeInTheDocument();

    // Ambient accent applied to root/sheet
    await waitFor(() => {
      expect(
        document.documentElement.style.getPropertyValue('--ambient-accent')
      ).not.toBe('');
    });
    expect(screen.getByTestId('now-playing-backdrop')).toBeInTheDocument();

    const audio = container.querySelector('audio') as HTMLAudioElement;
    expect(audio).not.toBeNull();

    // Chapter scrubber (Chapter 1: Ash is 1200..2400, currentTime is 1300 -> 100s in)
    const chapterScrubber = screen.getByLabelText(/chapter progress/i) as HTMLInputElement;
    expect(Number(chapterScrubber.max)).toBe(1200);
    expect(Number(chapterScrubber.value)).toBe(100);

    fireEvent.change(chapterScrubber, { target: { value: '300' } });
    expect(audio.currentTime).toBe(1500);

    // Total book scrubber (0..3600)
    const bookScrubber = screen.getByLabelText(/book progress/i) as HTMLInputElement;
    expect(Number(bookScrubber.max)).toBe(3600);
    fireEvent.change(bookScrubber, { target: { value: '1800' } });
    expect(audio.currentTime).toBe(1800);

    // Configured skip intervals (back 10s, forward 45s)
    await user.click(screen.getByRole('button', { name: /back 10 seconds/i }));
    expect(audio.currentTime).toBe(1790);

    await user.click(screen.getByRole('button', { name: /forward 45 seconds/i }));
    expect(audio.currentTime).toBe(1835);

    // Next chapter -> jumps to 2400 (Chapter 2: Mist)
    await user.click(screen.getByRole('button', { name: /next chapter/i }));
    expect(audio.currentTime).toBe(2400);

    // Previous chapter (within 3s of chapter start -> jumps to Chapter 1 start: 1200)
    await user.click(screen.getByRole('button', { name: /previous chapter/i }));
    expect(audio.currentTime).toBe(1200);
  });

  it.each([true, false])('respects chapter sleep when the track ends (another track = %s)', (hasNext) => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ ok: true })));
    const first = { ...makeSession().tracks[0], duration: 2400 };
    const next = { ...first, index: 1, ino: 'ino-2', streamUrl: '/api/player/stream/item-1/ino-2', startOffset: 2400, duration: 1200 };
    const session = makeSession(hasNext ? { tracks: [first, next] } : { currentTime: 3000 });
    const ended = vi.fn();
    const { container } = render(<AudioPlayer expanded session={session} onClose={vi.fn()} onBookEnded={ended} />);
    const audio = container.querySelector('audio')!;
    fireEvent.loadedMetadata(audio);
    fireEvent.play(audio);
    const resume = vi.spyOn(audio, 'play').mockResolvedValue(undefined);
    fireEvent.click(screen.getByRole('button', { name: /sleep/i }));
    fireEvent.click(screen.getByRole('button', { name: /^end of chapter$/i }));
    audio.currentTime = session.tracks[0].duration;
    fireEvent.timeUpdate(audio);
    fireEvent.pause(audio);
    fireEvent.ended(audio);
    fireEvent.loadedMetadata(audio);
    expect(resume).not.toHaveBeenCalled();
    expect(ended).not.toHaveBeenCalled();
  });

  it('supports speed selection (0.5x–3.0x), sleep timer presets + End of Chapter, and Chapters drawer navigation', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }))
    );

    const user = userEvent.setup();
    const { container } = render(
      <AudioPlayer
        session={makeSession({ currentTime: 1300 })}
        preferences={makePreferences({ defaultSpeed: 1 })}
        expanded
        onClose={vi.fn()}
      />
    );

    const audio = container.querySelector('audio') as HTMLAudioElement;
    const pauseSpy = vi.spyOn(audio, 'pause');

    // Speed picker: 0.5x to 3.0x
    await user.click(screen.getByRole('button', { name: /1x speed/i }));
    await user.click(screen.getByRole('button', { name: '0.5x' }));
    expect(audio.playbackRate).toBe(0.5);
    expect(screen.getByRole('button', { name: /0\.5x speed/i })).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /0\.5x speed/i }));
    await user.click(screen.getByRole('button', { name: '3x' }));
    expect(audio.playbackRate).toBe(3);
    expect(screen.getByRole('button', { name: /3x speed/i })).toBeInTheDocument();

    // Sleep timer: preset + End of Chapter
    await user.click(screen.getByRole('button', { name: /sleep/i }));
    await user.click(screen.getByRole('button', { name: '45m' }));
    expect(screen.getByRole('button', { name: /(?:45:00|44:59)/ })).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /(?:45:00|44:59)/ }));
    await user.click(screen.getByRole('button', { name: /^end of chapter$/i }));
    expect(screen.getByRole('button', { name: /ch\. end/i })).toBeInTheDocument();

    // Simulate playback reaching end of Chapter 1 (2400s) -> pauses & clears sleep timer
    audio.currentTime = 2399.6;
    fireEvent.timeUpdate(audio);
    expect(pauseSpy).toHaveBeenCalled();
    expect(screen.getByRole('button', { name: /sleep/i })).toBeInTheDocument();

    // Chapters drawer lists all chapters and jumps to selected chapter
    await user.click(screen.getByRole('button', { name: /^chapters$/i }));
    const chapters = within(screen.getByRole('dialog', { name: 'Chapters' }));
    expect(chapters.getByText('Prologue')).toBeInTheDocument();
    expect(chapters.getByText('Chapter 1: Ash')).toBeInTheDocument();
    expect(chapters.getByText('Chapter 2: Mist')).toBeInTheDocument();

    await user.click(chapters.getByRole('button', { name: /prologue/i }));
    expect(audio.currentTime).toBe(0);
    // Drawer closed back to main player
    expect(screen.getByLabelText(/book progress/i)).toBeInTheDocument();
  });

  it('synchronizes Media Session metadata, playbackState, and action handlers with active session', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }))
    );

    const handlers = new Map<string, ((details?: { seekOffset?: number }) => void) | null>();
    const setPositionState = vi.fn();
    const mediaSessionMock = {
      metadata: null as unknown,
      playbackState: 'none' as MediaSessionPlaybackState,
      setActionHandler: vi.fn((action: string, handler: ((details?: { seekOffset?: number }) => void) | null) => {
        handlers.set(action, handler);
      }),
      setPositionState,
    };
    const MediaMetadataMock = vi.fn((init: MediaMetadataInit) => init);

    Object.defineProperty(navigator, 'mediaSession', {
      configurable: true,
      value: mediaSessionMock,
    });
    vi.stubGlobal('MediaMetadata', MediaMetadataMock);

    const { container } = render(
      <AudioPlayer
        session={makeSession({ currentTime: 1300 })}
        preferences={makePreferences({ skipBackSeconds: 12, skipForwardSeconds: 40 })}
        expanded
        onClose={vi.fn()}
      />
    );

    const audio = container.querySelector('audio') as HTMLAudioElement;
    const playSpy = vi.spyOn(audio, 'play').mockResolvedValue(undefined);
    const pauseSpy = vi.spyOn(audio, 'pause');

    expect(MediaMetadataMock).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'Mistborn: The Final Empire',
        artist: 'Brandon Sanderson',
        album: 'Chapter 1: Ash',
        artwork: [{ src: '/api/covers/item-1', sizes: '512x512', type: 'image/jpeg' }],
      })
    );
    expect(setPositionState).toHaveBeenCalledWith(
      expect.objectContaining({
        duration: 3600,
        position: 1300,
      })
    );

    // Trigger play/pause events -> updates playbackState
    fireEvent.play(audio);
    expect(mediaSessionMock.playbackState).toBe('playing');

    fireEvent.pause(audio);
    expect(mediaSessionMock.playbackState).toBe('paused');

    // Trigger Media Session action handlers
    act(() => {
      handlers.get('play')?.();
    });
    expect(playSpy).toHaveBeenCalled();

    act(() => {
      handlers.get('pause')?.();
    });
    expect(pauseSpy).toHaveBeenCalled();

    act(() => {
      handlers.get('seekbackward')?.();
    });
    expect(audio.currentTime).toBe(1288);

    act(() => {
      handlers.get('seekforward')?.();
    });
    expect(audio.currentTime).toBe(1328);
  });

  it('opens Bookmarks drawer, creates at current timestamp, taps to seek, and deletes bookmarks', async () => {
    const initialBookmarks = [
      {
        libraryItemId: 'item-1',
        title: 'Opening scene',
        time: 615,
        createdAt: 1700000000000,
      },
    ];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = init?.method ?? 'GET';
      if (url === '/api/items/item-1/bookmarks' && method === 'GET') {
        return new Response(JSON.stringify({ bookmarks: initialBookmarks }), {
          status: 200,
        });
      }
      if (url === '/api/items/item-1/bookmarks' && method === 'POST') {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          title: string;
          time: number;
        };
        return new Response(
          JSON.stringify({
            bookmark: {
              libraryItemId: 'item-1',
              title: body.title,
              time: body.time,
              createdAt: 1700000002000,
            },
          }),
          { status: 201 }
        );
      }
      if (url === '/api/items/item-1/bookmarks/615' && method === 'DELETE') {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const user = userEvent.setup();
    const { container } = render(
      <AudioPlayer
        session={makeSession({ currentTime: 1300 })}
        preferences={makePreferences()}
        expanded
        onClose={vi.fn()}
      />
    );
    const audio = container.querySelector('audio') as HTMLAudioElement;

    // Open Bookmarks drawer
    await user.click(screen.getByRole('button', { name: /^bookmarks$/i }));

    // Existing bookmark loads and renders
    expect(await screen.findByText('Opening scene')).toBeInTheDocument();
    expect(screen.getByText('10:15')).toBeInTheDocument();

    // Create a bookmark at current timestamp (1300s -> 21:40)
    const input = screen.getByLabelText(/bookmark title/i);
    await user.type(input, 'Bridge Four');
    await user.click(screen.getByRole('button', { name: /save bookmark/i }));

    expect(await screen.findByText('Bridge Four')).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/items/item-1/bookmarks',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ title: 'Bridge Four', time: 1300 }),
      })
    );

    // Delete "Opening scene" bookmark
    await user.click(
      screen.getByRole('button', { name: /delete bookmark opening scene/i })
    );
    await waitFor(() => {
      expect(screen.queryByText('Opening scene')).not.toBeInTheDocument();
    });
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/items/item-1/bookmarks/615',
      expect.objectContaining({ method: 'DELETE' })
    );

    // Tap "Bridge Four" bookmark -> seeks to 1300 and closes drawer
    audio.currentTime = 100;
    await user.click(screen.getByRole('button', { name: /^bridge four/i }));
    expect(audio.currentTime).toBe(1300);
    expect(screen.getByLabelText(/book progress/i)).toBeInTheDocument();
  });

  it('retries a failed queue search without presenting an empty catalog', async () => {
    let offline = true;
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.startsWith('/api/search?') && offline) return new Response(null, { status: 503 });
      return Response.json({ items: [] });
    }));
    const user = userEvent.setup();
    render(<AudioPlayer session={makeSession()} expanded onClose={vi.fn()} onAddToQueue={vi.fn()} />);
    await user.click(screen.getByRole('button', { name: /^queue/i }));
    const input = screen.getByLabelText('Search catalog to add to queue');
    await user.type(input, 'Ferry{Enter}');
    expect(await screen.findByText(/Search is unavailable/)).toBeInTheDocument();
    expect(screen.queryByText('No matching books found.')).toBeNull();
    offline = false;
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    expect(input).toHaveValue('Ferry');
    expect(await screen.findByText('No matching books found.')).toBeInTheDocument();
  });

  it('opens Queue drawer in Now Playing, reorders, removes, and clears queued items', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }))
    );

    const makeQueueItem = (
      id: string,
      title: string,
      inLibrary: boolean
    ): PlayQueueItem => {
      const edition = {
        asins: [`ASIN-${id}`],
        primaryAsin: `ASIN-${id}`,
        title,
        narrators: ['Michael Kramer'],
        isGraphicAudio: false,
        isUnabridged: true,
        isUsaRegion: true,
        releaseDate: '2010-01-01',
        minutes: 1000,
        partCount: 1,
        coverUrl: null,
        libraryItemId: inLibrary ? `lib-${id}` : null,
      };
      const book: CatalogBook = {
        id,
        title,
        subtitle: null,
        authors: ['Brandon Sanderson'],
        series: [{ title: 'Mistborn', seq: '2' }],
        summary: null,
        coverUrl: null,
        inLibrary,
        libraryItemId: inLibrary ? `lib-${id}` : null,
        defaultEdition: edition,
        editions: [edition],
      };
      return { book, edition, addedAt: 1000, source: 'series' };
    };

    const q1 = makeQueueItem('q-1', 'The Well of Ascension', false);
    const q2 = makeQueueItem('q-2', 'The Hero of Ages', true);

    const onReorderQueue = vi.fn();
    const onRemoveFromQueue = vi.fn();
    const onClearQueue = vi.fn();

    const user = userEvent.setup();
    render(
      <AudioPlayer
        session={makeSession()}
        preferences={makePreferences()}
        expanded
        onClose={vi.fn()}
        queue={[q1, q2]}
        onReorderQueue={onReorderQueue}
        onRemoveFromQueue={onRemoveFromQueue}
        onClearQueue={onClearQueue}
      />
    );

    // Open Queue drawer
    await user.click(screen.getByRole('button', { name: /^queue/i }));

    expect(screen.getByText('The Well of Ascension')).toBeInTheDocument();
    expect(screen.getByText('The Hero of Ages')).toBeInTheDocument();

    // Move second item up
    await user.click(
      screen.getByRole('button', { name: /move the hero of ages up/i })
    );
    expect(onReorderQueue).toHaveBeenCalledWith([q2, q1]);

    // Remove first item
    await user.click(
      screen.getByRole('button', {
        name: /remove the well of ascension from queue/i,
      })
    );
    expect(onRemoveFromQueue).toHaveBeenCalledWith('q-1');

    // Clear queue
    await user.click(screen.getByRole('button', { name: /clear queue/i }));
    await user.click(screen.getByRole('button', { name: 'Clear all' }));
    expect(onClearQueue).toHaveBeenCalled();
  });

  it('fires onNearEnd at 90% / 15m remaining and onBookEnded when final track finishes', () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }))
    );

    const onNearEnd = vi.fn();
    const onBookEnded = vi.fn();

    const { container } = render(
      <AudioPlayer
        session={makeSession({ duration: 3600, currentTime: 0 })}
        preferences={makePreferences()}
        expanded
        onClose={vi.fn()}
        onNearEnd={onNearEnd}
        onBookEnded={onBookEnded}
      />
    );

    const audio = container.querySelector('audio') as HTMLAudioElement;
    // Simulate 15m remaining (2700 / 3600)
    audio.currentTime = 2700;
    fireEvent.timeUpdate(audio);
    expect(onNearEnd).toHaveBeenCalledTimes(1);

    // Simulate final track ending
    fireEvent.ended(audio);
    expect(onBookEnded).toHaveBeenCalledTimes(1);
  });

  it('syncs playback speed when preferences.defaultSpeed changes', () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }))
    );

    const onClose = vi.fn();
    const { container, rerender } = render(
      <AudioPlayer
        session={makeSession()}
        preferences={makePreferences({ defaultSpeed: 1 })}
        expanded
        onClose={onClose}
      />
    );

    const audio = container.querySelector('audio') as HTMLAudioElement;
    expect(audio.playbackRate).toBe(1);
    expect(screen.getByRole('button', { name: /1x speed/i })).toBeInTheDocument();

    rerender(
      <AudioPlayer
        session={makeSession()}
        preferences={makePreferences({ defaultSpeed: 1.75 })}
        expanded
        onClose={onClose}
      />
    );

    expect(audio.playbackRate).toBe(1.75);
    expect(screen.getByRole('button', { name: /1\.75x speed/i })).toBeInTheDocument();
  });

  it('restores a remembered speed for the same listener and book', async () => {
    const user = userEvent.setup();
    const session = makeSession();
    const preferences = makePreferences({ defaultSpeed: 1 });
    const onClose = vi.fn();
    const { rerender, container } = render(
      <AudioPlayer listenerId="reader" session={session} preferences={preferences} expanded onClose={onClose} />
    );

    await user.click(screen.getByRole('button', { name: '1x Speed' }));
    await user.click(screen.getByRole('checkbox', { name: 'Remember speed for this book' }));
    await user.click(screen.getByRole('button', { name: '3.5x' }));

    rerender(
      <AudioPlayer listenerId="another-reader" session={session} preferences={preferences} expanded onClose={onClose} />
    );
    expect(container.querySelector('audio')?.playbackRate).toBe(1);

    rerender(
      <AudioPlayer listenerId="reader" session={session} preferences={preferences} expanded onClose={onClose} />
    );
    expect(container.querySelector('audio')?.playbackRate).toBe(3.5);
  });

  it('searches the catalog inside the Queue drawer and adds a CatalogBook to the queue', async () => {
    const heroBook: CatalogBook = {
      id: 'hero-1',
      title: 'The Hero of Ages',
      subtitle: null,
      authors: ['Brandon Sanderson'],
      series: [{ title: 'Mistborn', seq: '3' }],
      summary: null,
      coverUrl: '/api/covers/hero-1',
      inLibrary: false,
      libraryItemId: null,
      defaultEdition: {
        asins: ['B002V0Q9C0'],
        primaryAsin: 'B002V0Q9C0',
        title: 'The Hero of Ages',
        narrators: ['Michael Kramer'],
        isGraphicAudio: false,
        isUnabridged: true,
        isUsaRegion: true,
        releaseDate: null,
        minutes: 1620,
        partCount: 1,
        coverUrl: '/api/covers/hero-1',
        libraryItemId: null,
      },
      editions: [],
    };

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/api/search?q=hero')) {
          return new Response(JSON.stringify({ items: [heroBook] }), {
            status: 200,
          });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      })
    );

    const user = userEvent.setup();
    const onAddToQueue = vi.fn();

    render(
      <AudioPlayer
        session={makeSession()}
        preferences={makePreferences()}
        expanded
        queue={[]}
        onAddToQueue={onAddToQueue}
        onClose={vi.fn()}
      />
    );

    await user.click(screen.getByRole('button', { name: /queue/i }));

    const searchInput = screen.getByRole('searchbox', {
      name: /search catalog to add to queue/i,
    });
    await user.type(searchInput, 'hero');
    await user.click(screen.getByRole('button', { name: /^search$/i }));

    const addBtn = await screen.findByRole('button', {
      name: /add the hero of ages to queue/i,
    });
    await user.click(addBtn);

    expect(onAddToQueue).toHaveBeenCalledWith(heroBook, heroBook.defaultEdition);
  });

  it('renders clickable author and series links in Now Playing and minimizes when clicked', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }))
    );

    const user = userEvent.setup();
    const onSelectAuthor = vi.fn();
    const onSelectSeries = vi.fn();
    const onExpandedChange = vi.fn();

    render(
      <AudioPlayer
        session={makeSession({
          title: 'Engaging the Enemy',
          authorName: 'Elizabeth Moon',
          authors: ['Elizabeth Moon'],
          seriesName: "Vatta's War #3",
          series: [{ title: "Vatta's War", seq: '3' }],
        })}
        preferences={makePreferences()}
        expanded
        onExpandedChange={onExpandedChange}
        onSelectAuthor={onSelectAuthor}
        onSelectSeries={onSelectSeries}
        onClose={vi.fn()}
      />
    );

    await user.click(screen.getByRole('button', { name: 'Elizabeth Moon' }));
    expect(onSelectAuthor).toHaveBeenCalledWith('Elizabeth Moon');
    expect(onExpandedChange).toHaveBeenCalledWith(false);

    await user.click(screen.getByRole('button', { name: "Vatta's War #3" }));
    expect(onSelectSeries).toHaveBeenCalledWith("Vatta's War");
    expect(onExpandedChange).toHaveBeenCalledWith(false);
  });

  it('opens paused without calling audio.play() when autoPlay is false', () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }))
    );

    const playSpy = vi.spyOn(HTMLMediaElement.prototype, 'play');

    render(
      <AudioPlayer
        session={makeSession()}
        preferences={makePreferences()}
        expanded
        autoPlay={false}
        onClose={vi.fn()}
      />
    );

    expect(playSpy).not.toHaveBeenCalled();
    expect(
      screen.getByRole('button', { name: 'Play' })
    ).toBeInTheDocument();
  });
});
