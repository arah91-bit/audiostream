import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createRef, StrictMode } from 'react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BookDetailModal } from './BookDetailModal';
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
      expect(url).toBe(`/api/player/session/sess-1/${event === 'close' ? 'close' : 'sync'}`);
      expect(JSON.parse(String(init?.body))).toMatchObject({
        libraryItemId: 'item-1', currentTime: 1303, changedAt: expect.any(Number),
      });
      if (event !== 'pause') {
        expect(init?.keepalive).toBe(true);
        if (event !== 'close') expect(onOfflineProgress).toHaveBeenCalledWith(expect.objectContaining({ currentTime: 1303 }));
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

describe('AudioPlayer stream recovery', () => {
  it('does not reload a stalled request when playback keeps advancing', async () => {
    vi.useFakeTimers();
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({ ok: true }));
    const load = vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
    const player = render(<AudioPlayer session={makeSession()} onClose={vi.fn()} />);
    const audio = player.container.querySelector('audio')!;
    try {
      await act(async () => {
        fireEvent.loadedMetadata(audio);
        fireEvent.play(audio);
        fireEvent.playing(audio);
        fireEvent.stalled(audio);
        audio.currentTime = 1301;
        fireEvent.timeUpdate(audio);
        await vi.advanceTimersByTimeAsync(11000);
      });
      expect(load).not.toHaveBeenCalled();
      expect(screen.queryByText('Reconnecting…')).toBeNull();
    } finally {
      player.unmount();
      vi.useRealTimers();
    }
  });

  it('reloads a stalled stream and resumes at the last audible position', async () => {
    vi.useFakeTimers();
    const request = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({ ok: true }));
    const load = vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
    const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
    const player = render(<AudioPlayer session={makeSession()} onClose={vi.fn()} />);
    const audio = player.container.querySelector('audio')!;
    try {
      await act(async () => {
        fireEvent.loadedMetadata(audio);
        fireEvent.play(audio);
        fireEvent.playing(audio);
        audio.currentTime = 1315.75;
        fireEvent.timeUpdate(audio);
        fireEvent.waiting(audio);
        fireEvent.stalled(audio);
        await vi.advanceTimersByTimeAsync(11000);
      });
      expect(screen.getByRole('status')).toHaveTextContent('Reconnecting…');
      expect(load).toHaveBeenCalledTimes(1);

      await act(async () => {
        audio.currentTime = 0;
        fireEvent.timeUpdate(audio);
        fireEvent.loadedMetadata(audio);
        fireEvent.playing(audio);
      });
      expect(audio.currentTime).toBe(1315.75);
      expect(play).toHaveBeenCalledTimes(2);
      expect(screen.queryByText('Reconnecting…')).toBeNull();
    } finally {
      player.unmount();
      request.mockRestore();
      load.mockRestore();
      play.mockRestore();
      vi.useRealTimers();
    }
  });
  it('stops retrying a broken stream and lets the listener try again', async () => {
    vi.useFakeTimers();
    const request = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({ ok: true }));
    const load = vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
    const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
    const player = render(<AudioPlayer session={makeSession()} onClose={vi.fn()} />);
    const audio = player.container.querySelector('audio')!;
    try {
      await act(async () => {
        fireEvent.loadedMetadata(audio);
        fireEvent.play(audio);
        fireEvent.playing(audio);
        audio.currentTime = 1320.5;
        fireEvent.timeUpdate(audio);
        Object.defineProperty(audio, 'error', { configurable: true, value: { code: 2 } });
        fireEvent.error(audio);
        await vi.advanceTimersByTimeAsync(45_000);
      });
      expect(screen.getByRole('alert')).toHaveTextContent('The audio stream stopped responding.');
      expect(load).toHaveBeenCalledTimes(3);

      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Try Again' }));
        await vi.advanceTimersByTimeAsync(1000);
        Object.defineProperty(audio, 'error', { value: null });
        fireEvent.loadedMetadata(audio);
        fireEvent.playing(audio);
      });
      expect(audio.currentTime).toBe(1320.5);
      expect(play).toHaveBeenCalledTimes(5);
      expect(screen.queryByRole('alert')).toBeNull();
      expect(screen.queryByText('Reconnecting…')).toBeNull();
    } finally {
      player.unmount();
      request.mockRestore();
      load.mockRestore();
      play.mockRestore();
      vi.useRealTimers();
    }
  });

  it('does not trigger Reconnecting or play() when stalled while autoPlay is false', async () => {
    vi.useFakeTimers();
    const request = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({ ok: true }));
    const load = vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
    const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
    const player = render(<AudioPlayer session={makeSession()} autoPlay={false} onClose={vi.fn()} />);
    const audio = player.container.querySelector('audio')!;
    try {
      await act(async () => {
        fireEvent.loadedMetadata(audio);
        fireEvent.waiting(audio);
        fireEvent.stalled(audio);
        await vi.advanceTimersByTimeAsync(15_000);
      });
      expect(screen.queryByText('Reconnecting…')).toBeNull();
      expect(load).not.toHaveBeenCalled();
      expect(play).not.toHaveBeenCalled();
    } finally {
      player.unmount();
      request.mockRestore();
      load.mockRestore();
      play.mockRestore();
      vi.useRealTimers();
    }
  });
});

describe('AudioPlayer HLS fallback', () => {
  it('shows that audio effects are unavailable for native WebKit HLS', async () => {
    const direct = makeSession();
    const session = { ...direct, tracks: [{ ...direct.tracks[0], mimeType: 'application/vnd.apple.mpegurl' }] };
    const readApi = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ ok: true }));
    const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
    const vendor = vi.spyOn(window.navigator, 'vendor', 'get').mockReturnValue('Apple Computer, Inc.');
    const nativeHls = vi.spyOn(HTMLMediaElement.prototype, 'canPlayType').mockReturnValue('maybe');
    const player = render(<AudioPlayer session={session} onClose={vi.fn()} onUpdatePreferences={vi.fn()} expanded />);

    try {
      await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Audio settings' })));
      expect(within(screen.getByRole('dialog', { name: 'Audio settings' })).getByRole('status')).toHaveTextContent('Audio effects are unavailable for this stream in Safari.');
    } finally {
      player.unmount();
      nativeHls.mockRestore();
      vendor.mockRestore();
      play.mockRestore();
      readApi.mockRestore();
    }
  });

  it.each([false, true])('replaces an unsupported direct stream or shows a playback error: %s', async (transcodeFails) => {
    const direct = makeSession();
    vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
    const hlsUrl = '/api/player/hls/sess-hls/signature/output.m3u8';
    const requests: string[] = [];
    const readApi = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      requests.push(String(url));
      if (url === '/api/player/session/sess-1/close') {
        expect(JSON.parse(String(init?.body))).toMatchObject({ currentTime: 1300.25 });
      }
      if (url === '/api/player/item-1/play') {
        expect(JSON.parse(String(init?.body))).toMatchObject({ forceTranscode: true });
        if (transcodeFails) return Response.json({ error: 'Failed to transcode' }, { status: 502 });
        return Response.json({ session: {
          ...direct, sessionId: 'sess-hls', currentTime: 1300.25,
          tracks: [{ ...direct.tracks[0], ino: 'sess-hls', streamUrl: hlsUrl, mimeType: 'application/vnd.apple.mpegurl' }],
        } });
      }
      return Response.json({ ok: true });
    });
    const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
    const canPlayType = vi.spyOn(HTMLMediaElement.prototype, 'canPlayType')
      .mockImplementation((type) => type === 'application/vnd.apple.mpegurl' ? 'maybe' : '');
    const player = render(<AudioPlayer session={direct} onClose={vi.fn()} />);
    const audio = player.container.querySelector('audio')!;

    try {
      await act(async () => {
        fireEvent.loadedMetadata(audio);
        fireEvent.play(audio);
        fireEvent.playing(audio);
      });
      audio.currentTime = 1300.25;
      fireEvent.timeUpdate(audio);
      Object.defineProperty(audio, 'error', { configurable: true, value: { code: 4 } });
      fireEvent.error(audio);

      if (transcodeFails) {
        expect(await screen.findByRole('alert')).toHaveTextContent('This audiobook could not be played');
        expect(screen.getByRole('button', { name: 'Try Again' })).toBeInTheDocument();
      } else {
        await waitFor(() => expect(player.container.querySelector('audio')).toHaveAttribute('src', hlsUrl));
        const hlsAudio = player.container.querySelector('audio')!;
        Object.defineProperty(hlsAudio, 'error', { value: null });
        fireEvent.loadedMetadata(hlsAudio);
        expect(hlsAudio.currentTime).toBe(1300.25);
      }
      expect(requests.slice(0, 2)).toEqual(['/api/player/session/sess-1/close', '/api/player/item-1/play']);
    } finally {
      player.unmount();
      canPlayType.mockRestore();
      play.mockRestore();
      readApi.mockRestore();
    }
  });

  it('recovers via Try Again after an unrecoverable HLS fallback failure', async () => {
    const direct = makeSession();
    vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
    const hlsUrl = '/api/player/hls/sess-hls/signature/output.m3u8';
    let playAttempts = 0;
    const readApi = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      if (url === '/api/player/item-1/play') {
        playAttempts += 1;
        if (playAttempts === 1) return Response.json({ error: 'Failed to transcode' }, { status: 502 });
        return Response.json({ session: {
          ...direct, sessionId: 'sess-hls', currentTime: 1300.25,
          tracks: [{ ...direct.tracks[0], ino: 'sess-hls', streamUrl: hlsUrl, mimeType: 'application/vnd.apple.mpegurl' }],
        } });
      }
      return Response.json({ ok: true });
    });
    const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
    const canPlayType = vi.spyOn(HTMLMediaElement.prototype, 'canPlayType')
      .mockImplementation((type) => type === 'application/vnd.apple.mpegurl' ? 'maybe' : '');
    const player = render(<AudioPlayer session={direct} onClose={vi.fn()} />);
    const audio = player.container.querySelector('audio')!;

    try {
      await act(async () => {
        fireEvent.loadedMetadata(audio);
        fireEvent.play(audio);
        fireEvent.playing(audio);
      });
      audio.currentTime = 1300.25;
      fireEvent.timeUpdate(audio);
      Object.defineProperty(audio, 'error', { configurable: true, value: { code: 4 } });
      fireEvent.error(audio);

      expect(await screen.findByRole('alert')).toHaveTextContent('This audiobook could not be played');
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Try Again' }));
      });

      await waitFor(() => expect(player.container.querySelector('audio')).toHaveAttribute('src', hlsUrl));
      const hlsAudio = player.container.querySelector('audio')!;
      Object.defineProperty(hlsAudio, 'error', { value: null });
      fireEvent.loadedMetadata(hlsAudio);
      fireEvent.playing(hlsAudio);
      expect(hlsAudio.currentTime).toBe(1300.25);
      expect(screen.queryByRole('alert')).toBeNull();
    } finally {
      player.unmount();
      canPlayType.mockRestore();
      play.mockRestore();
      readApi.mockRestore();
    }
  });
});

it('seeks to a fractional chapter boundary and saves that precise bookmark', async () => {
  const readApi = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    if (url === '/api/items/item-1/bookmarks') {
      if (init?.method !== 'POST') return Response.json({ bookmarks: [] });
      return Response.json({ bookmark: { libraryItemId: 'item-1', createdAt: 1, ...JSON.parse(String(init.body)) } });
    }
    return Response.json({ ok: true });
  });
  const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
  const chapterStart = 2400.375;
  const session = makeSession();
  session.chapters[1].end = chapterStart;
  session.chapters[2].start = chapterStart;
  const player = render(<AudioPlayer session={session} onClose={vi.fn()} expanded />);
  const audio = player.container.querySelector('audio')!;

  try {
    fireEvent.loadedMetadata(audio);
    fireEvent.click(screen.getByRole('button', { name: 'Chapters' }));
    fireEvent.click(screen.getByRole('button', { name: /Chapter 2: Mist/ }));
    expect(audio.currentTime).toBe(chapterStart);
    expect(screen.getByRole('slider', { name: 'Book progress' })).toHaveValue(String(chapterStart));
    fireEvent.click(screen.getByRole('button', { name: 'Bookmarks' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save bookmark' }));
    await waitFor(() => expect(readApi).toHaveBeenCalledWith(
      '/api/items/item-1/bookmarks',
      expect.objectContaining({ body: expect.stringContaining('"time":2400.375') })
    ));
  } finally {
    player.unmount();
    play.mockRestore();
    readApi.mockRestore();
  }
});

describe('AudioPlayer session sync', () => {
  it.each(['paused', 'cached'])('adopts newer Audiobookshelf progress before playing a %s book', async (mode) => {
    const cached = mode === 'cached';
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) =>
      url === '/api/items/item-1/progress'
        ? Response.json({ progress: { currentTime: 1425, lastUpdate: 200, isFinished: false } })
        : Response.json({ ok: true })
    );
    const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
    try {
      const { container, unmount } = render(<AudioPlayer
        session={makeSession({ sessionId: cached ? 'offline-item-1' : 'sess-1', positionUpdatedAt: 100 })}
        onClose={vi.fn()}
        expanded
      />);
      const audio = container.querySelector('audio')!;
      fireEvent.loadedMetadata(audio);
      if (!cached) {
        play.mockClear();
        fireEvent.click(screen.getByRole('button', { name: 'Play' }));
      }
      await waitFor(() => expect(audio.currentTime).toBe(1425));
      expect(play).toHaveBeenCalledTimes(1);
      expect(fetchMock).toHaveBeenCalledWith('/api/items/item-1/progress', expect.any(Object));
      unmount();
    } finally {
      play.mockRestore();
      fetchMock.mockRestore();
    }
  });

  it('syncs continuous playback on schedule even while the position keeps updating', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      Response.json({ ok: true })
    );
    const player = render(<AudioPlayer session={makeSession()} onClose={vi.fn()} />);
    const audio = player.container.querySelector('audio')!;
    try {
      await act(async () => {
        fireEvent.loadedMetadata(audio);
        fireEvent.play(audio);
        fireEvent.playing(audio);
      });

      for (let seconds = 1; seconds <= 16; seconds += 1) {
        audio.currentTime = 1300 + seconds;
        await act(async () => {
          await vi.advanceTimersByTimeAsync(1000);
          fireEvent.timeUpdate(audio);
        });
      }

      const syncs = fetchMock.mock.calls.filter(
        ([url]) => url === '/api/player/session/sess-1/sync'
      );
      expect(syncs).toHaveLength(1);
      expect(JSON.parse(String(syncs[0][1]?.body))).toMatchObject({
        currentTime: 1315,
        timeListened: 15,
        duration: 3600,
      });
    } finally {
      player.unmount();
      vi.useRealTimers();
    }
  });
  it('spaces out sync requests after switching to cellular mid-playback', async () => {
    vi.useFakeTimers();
    const connection = Object.assign(new EventTarget(), { type: 'wifi' });
    Object.defineProperty(navigator, 'connection', { configurable: true, value: connection });
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      Response.json({ ok: true })
    );
    const player = render(<AudioPlayer session={makeSession()} onClose={vi.fn()} />);
    const audio = player.container.querySelector('audio')!;
    try {
      await act(async () => {
        fireEvent.loadedMetadata(audio);
        fireEvent.play(audio);
        fireEvent.playing(audio);
      });
      connection.type = 'cellular';
      connection.dispatchEvent(new Event('change'));
      const syncs = () => fetchMock.mock.calls.filter(
        ([url]) => url === '/api/player/session/sess-1/sync'
      );
      await act(() => vi.advanceTimersByTimeAsync(15000));
      expect(syncs()).toHaveLength(0);
      audio.currentTime = 1330;
      await act(() => vi.advanceTimersByTimeAsync(15000));
      expect(syncs()).toHaveLength(1);
    } finally {
      player.unmount();
      Reflect.deleteProperty(navigator, 'connection');
      vi.useRealTimers();
    }
  });

  it('counts actual listening seconds across buffering, pauses, and seek jumps', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      Response.json({ ok: true })
    );
    const player = render(
      <AudioPlayer session={makeSession()} preferences={makePreferences({ defaultSpeed: 2 })} onClose={vi.fn()} />
    );
    const audio = player.container.querySelector('audio')!;
    try {
      await act(async () => {
        fireEvent.loadedMetadata(audio);
        fireEvent.play(audio);
        fireEvent.playing(audio);
      });
      act(() => {
        vi.advanceTimersByTime(2000);
        audio.currentTime = 1304;
        fireEvent.waiting(audio);
      });
      act(() => {
        vi.advanceTimersByTime(9000);
        fireEvent.playing(audio);
        vi.advanceTimersByTime(3000);
        audio.currentTime = 1310;
        fireEvent.timeUpdate(audio);
        fireEvent.seeking(audio);
        audio.currentTime = 1600;
        fireEvent.seeked(audio);
        fireEvent.pause(audio);
      });
      act(() => {
        vi.advanceTimersByTime(10000);
        fireEvent.pause(audio);
      });

      const syncs = fetchMock.mock.calls
        .filter(([url]) => url === '/api/player/session/sess-1/sync')
        .map(([, init]) => JSON.parse(String(init?.body)));
      expect(syncs).toEqual([
        { currentTime: 1600, timeListened: 5, duration: 3600, libraryItemId: 'item-1', changedAt: expect.any(Number) },
      ]);
    } finally {
      player.unmount();
      vi.useRealTimers();
    }
  });

  it('flushes when hidden and closes with a keepalive request when leaving the page', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      Response.json({ ok: true })
    );
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    const { container } = render(<AudioPlayer session={makeSession()} onClose={vi.fn()} />);
    const audio = container.querySelector('audio')!;
    await act(async () => {
      fireEvent.loadedMetadata(audio);
      fireEvent.play(audio);
      audio.currentTime = 1350;
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await act(async () => {
      audio.currentTime = 1351;
      window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: false }));
    });

    const sync = fetchMock.mock.calls.find(([url]) => url === '/api/player/session/sess-1/sync');
    const close = fetchMock.mock.calls.find(([url]) => url === '/api/player/session/sess-1/close');
    expect(sync?.[1]?.keepalive).toBe(true);
    expect(JSON.parse(String(sync?.[1]?.body))).toMatchObject({ currentTime: 1350 });
    expect(close?.[1]?.keepalive).toBe(true);
    expect(JSON.parse(String(close?.[1]?.body))).toMatchObject({ currentTime: 1351 });
    visibility.mockRestore();
  });

  it('closes the previous live session on book switch and closes the current one on request', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      Response.json({ ok: true })
    );
    const onClose = vi.fn();
    const firstBook = makeSession();
    const nextBook = makeSession({ sessionId: 'sess-2', libraryItemId: 'item-2' });
    const player = render(
      <StrictMode><AudioPlayer session={firstBook} onClose={onClose} expanded /></StrictMode>
    );
    const audio = player.container.querySelector('audio')!;
    const closeRequests = () => fetchMock.mock.calls.filter(
      ([url]) => typeof url === 'string' && url.endsWith('/close')
    );
    await act(async () => {
      fireEvent.loadedMetadata(audio);
      fireEvent.play(audio);
      audio.currentTime = 1310;
      fireEvent.timeUpdate(audio);
    });
    expect(closeRequests()).toHaveLength(0);

    await act(async () => {
      player.rerender(
        <StrictMode><AudioPlayer session={nextBook} onClose={onClose} expanded /></StrictMode>
      );
    });
    expect(closeRequests().map(([url]) => url)).toEqual(['/api/player/session/sess-1/close']);
    expect(JSON.parse(String(closeRequests()[0][1]?.body))).toMatchObject({ currentTime: 1310 });

    await userEvent.click(screen.getByRole('button', { name: /close player/i }));
    expect(onClose).toHaveBeenCalledOnce();
    expect(closeRequests().map(([url]) => url)).toEqual([
      '/api/player/session/sess-1/close',
      '/api/player/session/sess-2/close',
    ]);
  });

});

describe('AudioPlayer sleep timer', () => {
  it('latches a two-chapter timer across backward and forward skips', () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({ ok: true }));
    const player = render(
      <AudioPlayer session={makeSession({ currentTime: 10 })} expanded onClose={vi.fn()} />
    );
    const audio = player.container.querySelector('audio')!;
    vi.spyOn(audio, 'readyState', 'get').mockReturnValue(audio.HAVE_METADATA);
    const pause = vi.spyOn(audio, 'pause');
    fireEvent.loadedMetadata(audio);
    audio.currentTime = 1190;
    fireEvent.timeUpdate(audio);
    fireEvent.click(screen.getByRole('button', { name: /sleep/i }));
    fireEvent.click(screen.getByRole('button', { name: '2 chapters' }));
    fireEvent.click(screen.getByRole('button', { name: /back 15 seconds/i }));
    fireEvent.click(screen.getByRole('button', { name: /forward 30 seconds/i }));
    fireEvent.timeUpdate(audio);
    expect(audio.currentTime).toBe(1205);
    expect(pause).not.toHaveBeenCalled();

    audio.currentTime = 2399.75;
    fireEvent.timeUpdate(audio);
    expect(pause).toHaveBeenCalledOnce();
    expect(screen.getByRole('button', { name: /sleep/i })).toBeInTheDocument();
  });

  it('rewinds and syncs the new position when the sleep timer fires', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({ ok: true }));
    const player = render(
      <AudioPlayer
        session={makeSession()}
        preferences={makePreferences({ sleepTimer: {
          presetsMinutes: [15, 30, 45, 60], rewindSeconds: 30, shakeToReset: false, bedtime: null,
        } })}
        expanded
        onClose={vi.fn()}
      />
    );
    const audio = player.container.querySelector('audio')!;
    const pause = vi.spyOn(audio, 'pause');
    fireEvent.loadedMetadata(audio);
    fireEvent.click(screen.getByRole('button', { name: /sleep/i }));
    fireEvent.click(screen.getByRole('button', { name: 'End of Chapter' }));
    audio.currentTime = 2399.75;
    fireEvent.timeUpdate(audio);
    expect(pause).toHaveBeenCalledOnce();
    expect(audio.currentTime).toBe(2369.75);
    const sync = fetch.mock.calls.find(([url]) => url === '/api/player/session/sess-1/sync');
    expect(JSON.parse(String(sync?.[1]?.body))).toMatchObject({
      currentTime: 2369.75, timeListened: 0, duration: 3600, libraryItemId: 'item-1', changedAt: expect.any(Number),
    });
  });

  it('keeps a sleep rewind across track boundaries while the new track loads', () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({ ok: true }));
    const track = makeSession().tracks[0];
    const player = render(
      <AudioPlayer
        session={makeSession({ currentTime: 2390, tracks: [
          { ...track, duration: 2380 },
          { ...track, index: 1, ino: 'ino-2', startOffset: 2380, duration: 1220,
            streamUrl: '/api/player/stream/item-1/ino-2' },
        ] })}
        preferences={makePreferences({ sleepTimer: {
          presetsMinutes: [15], rewindSeconds: 30, shakeToReset: false, bedtime: null,
        } })}
        expanded
        onClose={vi.fn()}
      />
    );
    const audio = player.container.querySelector('audio')!;
    fireEvent.loadedMetadata(audio);
    fireEvent.click(screen.getByRole('button', { name: 'Sleep timer' }));
    fireEvent.click(screen.getByRole('button', { name: 'End of Chapter' }));
    audio.currentTime = 19.75;
    fireEvent.timeUpdate(audio);

    // Browsers can send another timeupdate while loading the previous track.
    fireEvent.timeUpdate(audio);
    expect(screen.getByLabelText('Book progress')).toHaveValue('2369.75');
    fireEvent.loadedMetadata(audio);
    expect(audio.currentTime).toBe(2369.75);
  });

  it.each([
    [21, 59, false],
    [22, 0, true],
    [1, 30, true],
    [6, 0, false],
  ])('arms a 25-minute bedtime timer at %i:%i only within 22:00–06:00', (hour, minute, armed) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 2, hour, minute));
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({ ok: true }));
    const player = render(
      <AudioPlayer
        session={makeSession()}
        preferences={makePreferences({ sleepTimer: {
          presetsMinutes: [15, 30, 45, 60], rewindSeconds: 0, shakeToReset: false,
          bedtime: { start: '22:00', end: '06:00', durationMinutes: 25 },
        } })}
        expanded
        onClose={vi.fn()}
      />
    );
    try {
      const audio = player.container.querySelector('audio')!;
      fireEvent.loadedMetadata(audio);
      fireEvent.play(audio);
      expect(screen.getByRole('button', { name: armed ? /25:00/ : 'Sleep timer' })).toBeInTheDocument();
    } finally {
      player.unmount();
      vi.useRealTimers();
    }
  });

  it('shows a customized countdown and extends it by five and fifteen minutes', async () => {
    vi.useFakeTimers();
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({ ok: true }));
    const player = render(
      <AudioPlayer
        session={makeSession()}
        preferences={makePreferences({ sleepTimer: {
          presetsMinutes: [12, 24], rewindSeconds: 0, shakeToReset: false, bedtime: null,
        } })}
        expanded
        onClose={vi.fn()}
      />
    );
    try {
      fireEvent.click(screen.getByRole('button', { name: 'Sleep timer' }));
      fireEvent.click(screen.getByRole('button', { name: '12m' }));
      await act(async () => vi.advanceTimersByTimeAsync(2000));
      expect(screen.getByText('11:58 remaining')).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: /11:58/ }));
      fireEvent.click(screen.getByRole('button', { name: '+5m' }));
      fireEvent.click(screen.getByRole('button', { name: '+15m' }));
      expect(screen.getByText('31:58 remaining')).toBeInTheDocument();
    } finally {
      player.unmount();
      vi.useRealTimers();
    }
  });

  it.each([true, false])('resets the countdown on a strong shake only with opt-in %s', async (shakeToReset) => {
    vi.useFakeTimers();
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({ ok: true }));
    vi.stubGlobal('DeviceMotionEvent', Event);
    const player = render(
      <AudioPlayer
        session={makeSession()}
        preferences={makePreferences({ sleepTimer: {
          presetsMinutes: [15], rewindSeconds: 0, shakeToReset, bedtime: null,
        } })}
        expanded
        onClose={vi.fn()}
      />
    );
    try {
      fireEvent.click(screen.getByRole('button', { name: 'Sleep timer' }));
      fireEvent.click(screen.getByRole('button', { name: '15m' }));
      await act(async () => vi.advanceTimersByTimeAsync(5000));
      const shake = Object.assign(new Event('devicemotion'), { acceleration: { x: 20, y: 0, z: 0 } });
      fireEvent(window, shake);
      expect(screen.getByText(shakeToReset ? '15:00 remaining' : '14:55 remaining')).toBeInTheDocument();
    } finally {
      player.unmount();
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it('ramps down Web Audio before pausing and restores gain for playback', async () => {
    vi.useFakeTimers();
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({ ok: true }));
    const gain = {
      cancelScheduledValues: vi.fn(),
      setValueAtTime: vi.fn(),
      linearRampToValueAtTime: vi.fn(),
    };
    const createMediaElementSource = vi.fn(() => ({ connect: vi.fn(), disconnect: vi.fn() }));
    class AudioContextStub {
      readonly state = 'running';
      readonly currentTime = 0;
      readonly destination = {};
      createMediaElementSource = createMediaElementSource;
      createGain = () => ({ gain, connect: vi.fn(), disconnect: vi.fn() });
      close = vi.fn(async () => {});
    }
    vi.stubGlobal('AudioContext', AudioContextStub);
    const player = render(<AudioPlayer session={makeSession()} expanded onClose={vi.fn()} />);
    const audio = player.container.querySelector('audio')!;
    const pause = vi.spyOn(audio, 'pause');
    try {
      await act(async () => {
        fireEvent.loadedMetadata(audio);
        fireEvent.play(audio);
      });
      fireEvent.click(screen.getByRole('button', { name: /sleep/i }));
      fireEvent.click(screen.getByRole('button', { name: '15m' }));
      await act(async () => vi.advanceTimersByTimeAsync(14 * 60_000 + 45_000));
      expect(gain.linearRampToValueAtTime).toHaveBeenLastCalledWith(0, 15);
      expect(pause).not.toHaveBeenCalled();
      await act(async () => vi.advanceTimersByTimeAsync(15_000));
      expect(pause).toHaveBeenCalledOnce();
      expect(gain.setValueAtTime).toHaveBeenLastCalledWith(1, 0);
      await act(async () => { fireEvent.play(audio); });
      expect(createMediaElementSource).toHaveBeenCalledExactlyOnceWith(audio);
    } finally {
      player.unmount();
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });
});

describe('AudioPlayer Now Playing sheet', () => {
  it('saves audio settings globally or overrides them for the current LibraryItem', async () => {
    const user = userEvent.setup();
    const onUpdatePreferences = vi.fn();
    const session = makeSession();
    const globalSettings = { volumeBoost: true, loudnessLeveling: true, voiceEq: 'voice-clarity' } as const;
    const bookSettings = { volumeBoost: false, loudnessLeveling: true, voiceEq: 'reduce-bass' } as const;
    const { rerender } = render(
      <AudioPlayer session={session} preferences={makePreferences()} onClose={vi.fn()} expanded
        onUpdatePreferences={onUpdatePreferences} />
    );

    await user.click(screen.getByRole('button', { name: 'Audio settings' }));
    await user.click(screen.getByRole('checkbox', { name: 'Volume Boost' }));
    await user.click(screen.getByRole('checkbox', { name: 'Loudness Leveling' }));
    await user.selectOptions(screen.getByRole('combobox', { name: 'Voice EQ' }), 'voice-clarity');
    await user.click(screen.getByRole('button', { name: 'Apply audio settings' }));
    expect(onUpdatePreferences).toHaveBeenLastCalledWith({
      audioProcessing: { defaults: globalSettings, overrides: {} },
    });

    rerender(<AudioPlayer session={session}
      preferences={makePreferences({ audioProcessing: { defaults: globalSettings, overrides: {} } })}
      onClose={vi.fn()} expanded onUpdatePreferences={onUpdatePreferences} />);

    await user.click(screen.getByRole('button', { name: 'Audio settings' }));
    await user.selectOptions(screen.getByRole('combobox', { name: 'Apply to' }), 'book');
    expect(screen.getByRole('checkbox', { name: 'Volume Boost' })).toBeChecked();
    await user.click(screen.getByRole('checkbox', { name: 'Volume Boost' }));
    await user.selectOptions(screen.getByRole('combobox', { name: 'Voice EQ' }), 'reduce-bass');
    await user.click(screen.getByRole('button', { name: 'Apply audio settings' }));
    expect(onUpdatePreferences).toHaveBeenLastCalledWith({
      audioProcessing: { defaults: globalSettings, overrides: { 'item-1': bookSettings } },
    });

    rerender(<AudioPlayer session={session}
      preferences={makePreferences({ audioProcessing: { defaults: globalSettings, overrides: { 'item-1': bookSettings } } })}
      onClose={vi.fn()} expanded onUpdatePreferences={onUpdatePreferences} />);

    await user.click(screen.getByRole('button', { name: 'Audio settings' }));
    expect(screen.getByRole('combobox', { name: 'Voice EQ' })).toHaveValue('reduce-bass');
    await user.click(screen.getByRole('button', { name: 'Use defaults for this book' }));
    expect(onUpdatePreferences).toHaveBeenLastCalledWith({
      audioProcessing: { defaults: globalSettings, overrides: {} },
    });
  });

  it('orders chapters naturally so "Chapter 2" precedes "Chapter 10" in the Chapters drawer', async () => {
    const user = userEvent.setup();
    const session = makeSession({
      chapters: [
        { id: 1, start: 0, end: 100, title: 'Chapter 1' },
        { id: 10, start: 900, end: 1000, title: 'Chapter 10' },
        { id: 2, start: 100, end: 200, title: 'Chapter 2' },
      ],
    });

    render(<AudioPlayer session={session} onClose={vi.fn()} expanded />);
    await user.click(screen.getByRole('button', { name: /^chapters$/i }));

    const labels = within(screen.getByRole('dialog', { name: 'Chapters' }))
      .getAllByRole('button', { name: /^Chapter \d+/ })
      .map((btn) => btn.querySelector('span')?.textContent?.trim());
    expect(labels).toEqual(['Chapter 1', 'Chapter 2', 'Chapter 10']);
  });

  it('registers MediaSession seekto handler to scrub playback position, update position state, and sync progress', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    const handlers = new Map<string, ((details?: { seekTime?: number; seekOffset?: number }) => void) | null>();
    const setPositionState = vi.fn();
    Object.defineProperty(navigator, 'mediaSession', {
      configurable: true,
      value: {
        metadata: null,
        playbackState: 'none',
        setActionHandler: vi.fn((action: string, handler: ((details?: { seekTime?: number; seekOffset?: number }) => void) | null) => {
          handlers.set(action, handler);
        }),
        setPositionState,
      },
    });
    vi.stubGlobal('MediaMetadata', vi.fn((init: MediaMetadataInit) => init));

    const { container, unmount } = render(
      <AudioPlayer
        session={makeSession({ currentTime: 1300 })}
        preferences={makePreferences()}
        expanded
        onClose={vi.fn()}
      />
    );

    const audio = container.querySelector('audio') as HTMLAudioElement;
    fireEvent.loadedMetadata(audio);
    setPositionState.mockClear();
    fetchMock.mockClear();

    // Invalid seekTime is ignored
    act(() => {
      handlers.get('seekto')?.({ seekTime: Number.NaN });
    });
    expect(audio.currentTime).toBe(1300);

    // Valid seekTime updates playback position, slider, position state, and syncs progress
    act(() => {
      handlers.get('seekto')?.({ seekTime: 1850 });
    });
    expect(audio.currentTime).toBe(1850);
    expect(screen.getByRole('slider', { name: 'Book progress' })).toHaveValue('1850');
    expect(setPositionState).toHaveBeenCalledWith(
      expect.objectContaining({ duration: 3600, position: 1850 })
    );
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/player/session/sess-1/sync',
        expect.objectContaining({
          method: 'POST',
          body: expect.stringContaining('"currentTime":1850'),
        })
      );
    });

    unmount();
    expect(handlers.get('seekto')).toBeNull();
  });

  it('quick bookmarks the current audio position without changing playback', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      if (url === '/api/items/item-1/bookmarks' && init?.method === 'POST') {
        const body = JSON.parse(String(init.body));
        expect(body).toEqual({ time: 1300.75, title: 'Bookmark at 21:40' });
        return Response.json({ bookmark: { libraryItemId: 'item-1', ...body, createdAt: 1700000000000 } });
      }
      return Response.json({ ok: true });
    });
    const { container } = render(<AudioPlayer session={makeSession()} expanded onClose={vi.fn()} />);
    const audio = container.querySelector('audio')!;
    fireEvent.loadedMetadata(audio);
    fireEvent.play(audio);
    audio.currentTime = 1300.75;
    fireEvent.timeUpdate(audio);

    fireEvent.click(screen.getByRole('button', { name: 'Quick Bookmark' }));

    expect(await screen.findByRole('status', { name: 'Quick Bookmark' })).toHaveTextContent('Bookmark saved');
    expect(audio.currentTime).toBe(1300.75);
    expect(screen.getByRole('button', { name: 'Pause' })).toBeInTheDocument();
    expect(screen.getByLabelText('Book progress')).toBeInTheDocument();
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(true);
  });

  it('renames a bookmark and keeps its chapter context', async () => {
    const bookmark = { libraryItemId: 'item-1', title: 'Opening scene', time: 1215, createdAt: 1700000000000 };
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      if (url === '/api/items/item-1/bookmarks/1215' && init?.method === 'PATCH') {
        const { title } = JSON.parse(String(init.body));
        return Response.json({ bookmark: { ...bookmark, title } });
      }
      return Response.json({ bookmarks: [bookmark] });
    });
    const user = userEvent.setup();
    render(<AudioPlayer session={makeSession()} expanded onClose={vi.fn()} />);
    await user.click(screen.getByRole('button', { name: 'Bookmarks' }));
    expect(await screen.findByText('Opening scene')).toBeInTheDocument();
    expect(within(screen.getByRole('dialog', { name: 'Bookmarks' })).getByText('Chapter 1: Ash')).toBeInTheDocument();
    expect(screen.getByText('0:15')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Rename bookmark Opening scene' }));
    const title = screen.getByLabelText('Rename bookmark');
    await user.clear(title);
    await user.type(title, 'Bridge Four');
    await user.click(screen.getByRole('button', { name: 'Save bookmark title' }));

    expect(await screen.findByText('Bridge Four')).toBeInTheDocument();
    expect(screen.getByText('0:15')).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledWith('/api/items/item-1/bookmarks/1215', expect.objectContaining({
      method: 'PATCH', body: JSON.stringify({ title: 'Bridge Four' }),
    }));
  });

  it('previews eight seconds across tracks without seeking or syncing the active PlaybackSession', async () => {
    const bookmark = { libraryItemId: 'item-1', title: 'Track boundary', time: 1198, createdAt: 1700000000000 };
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({ bookmarks: [bookmark] }));
    const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
    const pause = vi.spyOn(HTMLMediaElement.prototype, 'pause');
    vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
    const tracks = [
      { index: 0, ino: 'first', startOffset: 0, duration: 1200, mimeType: 'audio/mpeg', streamUrl: '/first' },
      { index: 1, ino: 'second', startOffset: 1200, duration: 2400, mimeType: 'audio/mpeg', streamUrl: '/second' },
    ];
    const { container } = render(<AudioPlayer session={makeSession({ tracks })} expanded onClose={vi.fn()} />);
    const active = container.querySelector('audio')!;
    fireEvent.loadedMetadata(active);
    const ready = await screen.findByRole('button', { name: 'Bookmarks' });
    fireEvent.click(ready);
    play.mockClear();
    pause.mockClear();
    fireEvent.click(await screen.findByRole('button', { name: 'Preview bookmark Track boundary' }));

    const preview = [...container.querySelectorAll('audio')].find((audio) => audio !== active)!;
    fireEvent.loadedMetadata(preview);
    expect(preview).toHaveAttribute('src', '/first');
    expect(preview.currentTime).toBe(1198);
    expect(play.mock.contexts).toEqual([preview]);

    fireEvent.ended(preview);
    fireEvent.loadedMetadata(preview);
    expect(preview).toHaveAttribute('src', '/second');
    expect(preview.currentTime).toBe(0);
    preview.currentTime = 5.9;
    fireEvent.timeUpdate(preview);
    expect(screen.getByRole('button', { name: 'Stop preview Track boundary' })).toBeInTheDocument();
    preview.currentTime = 6;
    fireEvent.timeUpdate(preview);
    expect(screen.getByRole('button', { name: 'Preview bookmark Track boundary' })).toBeInTheDocument();
    expect(pause.mock.contexts).toEqual([preview]);
    expect(active.currentTime).toBe(100);
    expect(active).toHaveAttribute('src', '/second');
    expect(fetchMock.mock.calls.filter(([url]) => String(url).includes('/sync'))).toHaveLength(0);
  });

  it('shares a CatalogBook note between its detail sheet and Now Playing', async () => {
    const session = makeSession({ title: 'Mistborn: The Final Empire (Dramatized Adaptation) (Part 1 of 2)' });
    const edition = {
      asins: [], primaryAsin: 'item-1', title: session.title, narrators: [],
      isGraphicAudio: true, isUnabridged: true, isUsaRegion: true, releaseDate: null,
      minutes: 60, partCount: 2, coverUrl: null, libraryItemId: 'item-1',
    };
    const book: CatalogBook = {
      id: 'brandonsanderson::mistbornthefinalempire', title: 'Mistborn: The Final Empire',
      subtitle: null, authors: ['Brandon Sanderson'], series: [], summary: null,
      coverUrl: null, inLibrary: true, libraryItemId: 'item-1', defaultEdition: edition, editions: [edition],
    };
    let note: { bookId: string; text: string; updatedAt: number } | null = null;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      if (!String(url).startsWith('/api/book-notes?')) return Response.json({ sessions: [], total: 0 });
      expect(String(url)).toBe('/api/book-notes?bookId=brandonsanderson%3A%3Amistbornthefinalempire');
      if (init?.method === 'PUT') note = { bookId: book.id, text: JSON.parse(String(init.body)).text, updatedAt: 123 };
      if (init?.method === 'DELETE') {
        note = null;
        return Response.json({ ok: true });
      }
      return Response.json({ note });
    });
    const user = userEvent.setup();
    const detail = render(<BookDetailModal
      book={book} activeGrab={null} onClose={vi.fn()} onPlayLibraryItem={vi.fn()} onGrabEdition={vi.fn()}
    />);
    await user.click(screen.getByRole('button', { name: 'Notes' }));
    await user.type(await screen.findByRole('textbox', { name: 'Personal note' }), 'Bridge Four notes');
    await user.click(screen.getByRole('button', { name: 'Save note' }));
    expect(await screen.findByText('Note saved')).toBeInTheDocument();
    detail.unmount();

    render(<AudioPlayer session={session} expanded onClose={vi.fn()} />);
    await user.click(screen.getByRole('button', { name: 'Notes' }));
    expect(await screen.findByRole('textbox', { name: 'Personal note' })).toHaveValue('Bridge Four notes');
    await user.click(screen.getByRole('button', { name: 'Delete note' }));
    expect(await screen.findByText('Note deleted')).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'Personal note' })).toHaveValue('');
  });

  it('renders only configured Now Playing toolbar shortcuts in custom order', () => {
    const player = render(
      <AudioPlayer
        session={makeSession({ seriesName: 'Mistborn #1' })}
        preferences={makePreferences({
          playerToolbarActions: ['sleep', 'bookmarks', 'speed'],
        })}
        onUpdatePreferences={vi.fn()}
        onDownload={vi.fn()}
        onClose={vi.fn()}
        autoPlay={false}
        expanded
      />
    );

    try {
      expect(screen.getByRole('button', { name: 'Bookmarks' })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Sleep timer' })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: '1x Speed' })).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Chapters' })).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Audio settings' })).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Character Glossary' })).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Download for offline' })).not.toBeInTheDocument();

      const toolbarButtons = screen
        .getByRole('toolbar', { name: 'Player quick actions' })
        .querySelectorAll('button');
      expect(Array.from(toolbarButtons).map((button) => button.getAttribute('aria-label') ?? button.textContent?.trim())).toEqual([
        'Sleep timer',
        'Bookmarks',
        '1x Speed',
      ]);
    } finally {
      player.unmount();
    }
  });

  it('opens Car Mode and Gesture Mode from Now Playing with Quick Bookmark and Screen Wake Lock lifecycle', async () => {
    const sentinel = Object.assign(new EventTarget(), {
      released: false,
      type: 'screen' as const,
      onrelease: null,
      release: vi.fn(async () => {
        sentinel.released = true;
      }),
    });
    const requestWakeLock = vi.fn().mockResolvedValue(sentinel);
    Object.defineProperty(navigator, 'wakeLock', {
      configurable: true,
      value: { request: requestWakeLock },
    });

    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      if (url === '/api/items/item-1/bookmarks' && init?.method === 'POST') {
        return Response.json({
          bookmark: {
            libraryItemId: 'item-1',
            createdAt: 100,
            ...JSON.parse(String(init.body)),
          },
        });
      }
      return Response.json({ ok: true });
    });

    const player = render(
      <AudioPlayer
        session={makeSession({ currentTime: 1300 })}
        preferences={makePreferences({ skipBackSeconds: 10, skipForwardSeconds: 45, defaultSpeed: 1.5 })}
        expanded
        autoPlay={false}
        onClose={vi.fn()}
      />
    );
    const audio = player.container.querySelector('audio')!;
    fireEvent.loadedMetadata(audio);

    try {
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Car mode' }));
      });

      expect(screen.getByRole('dialog', { name: 'Car Mode' })).toBeInTheDocument();
      expect(requestWakeLock).toHaveBeenCalledWith('screen');
      expect(screen.getByText('1.5x Speed')).toBeInTheDocument();
      expect(screen.getByText('Sleep: Off')).toBeInTheDocument();

      // Quick Bookmark from Car Mode posts AudioBookmark at currentTime
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Quick bookmark' }));
      });
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/items/item-1/bookmarks',
        expect.objectContaining({
          method: 'POST',
          body: expect.stringContaining('"time":1300'),
        })
      );
      expect(screen.getByRole('status')).toHaveTextContent(/Bookmark saved at 21:40/i);

      // Forward skip from Car Mode seeks audio
      fireEvent.click(screen.getByRole('button', { name: 'Forward 45 seconds' }));
      expect(audio.currentTime).toBe(1345);

      // Switch to Gesture Mode and swipe left to rewind 10s
      fireEvent.click(screen.getByRole('button', { name: 'Gestures' }));
      const surface = screen.getByTestId('gesture-surface');
      fireEvent.touchStart(surface, { touches: [{ clientX: 260, clientY: 300 }] });
      fireEvent.touchEnd(surface, { changedTouches: [{ clientX: 120, clientY: 300 }] });
      expect(audio.currentTime).toBe(1335);

      // Exit Car Mode releases wake lock and returns to Now Playing
      fireEvent.click(screen.getByRole('button', { name: 'Exit Car Mode' }));
      expect(screen.queryByRole('dialog', { name: 'Car Mode' })).not.toBeInTheDocument();
      expect(screen.getByRole('dialog', { name: 'Now Playing' })).toBeInTheDocument();
      expect(sentinel.release).toHaveBeenCalledTimes(1);
    } finally {
      player.unmount();
      Reflect.deleteProperty(navigator, 'wakeLock');
      fetchMock.mockRestore();
    }
  });
});

describe('AudioPlayer smart auto-rewind on resume', () => {
  it('rewinds scaled by pause duration only after the activation delay', async () => {
    vi.useFakeTimers();
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({ ok: true }));
    const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
    const player = render(
      <AudioPlayer
        session={makeSession({ currentTime: 1300 })}
        preferences={makePreferences({
          autoRewind: {
            enabled: true,
            minRewindSeconds: 2,
            maxRewindSeconds: 30,
            activationDelaySeconds: 5,
            chapterBarrier: true,
          },
        })}
        expanded
        onClose={vi.fn()}
      />
    );
    const audio = player.container.querySelector('audio')!;

    try {
      await act(async () => {
        fireEvent.loadedMetadata(audio);
        fireEvent.play(audio);
        fireEvent.playing(audio);
      });
      expect(audio.currentTime).toBe(1300);

      // Pause shorter than 5s activation delay -> no rewind
      fireEvent.pause(audio);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3_000);
        fireEvent.click(screen.getByRole('button', { name: 'Play' }));
      });
      expect(audio.currentTime).toBe(1300);

      // Pause 60s (past activation delay) -> rewinds between min (2s) and max (30s)
      await act(async () => {
        fireEvent.play(audio);
        fireEvent.pause(audio);
        await vi.advanceTimersByTimeAsync(60_000);
        fireEvent.click(screen.getByRole('button', { name: 'Play' }));
      });
      expect(audio.currentTime).toBeLessThan(1298);
      expect(audio.currentTime).toBeGreaterThanOrEqual(1270);
      expect(play).toHaveBeenCalled();
    } finally {
      player.unmount();
      vi.useRealTimers();
    }
  });

  it.each([true, false])('respects chapterBarrier=%s when resuming near a chapter boundary', async (chapterBarrier) => {
    vi.useFakeTimers();
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({ ok: true }));
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
    const player = render(
      <AudioPlayer
        session={makeSession({ currentTime: 1205 })}
        preferences={makePreferences({
          autoRewind: {
            enabled: true,
            minRewindSeconds: 2,
            maxRewindSeconds: 30,
            activationDelaySeconds: 5,
            chapterBarrier,
          },
        })}
        expanded
        onClose={vi.fn()}
      />
    );
    const audio = player.container.querySelector('audio')!;

    try {
      await act(async () => {
        fireEvent.loadedMetadata(audio);
        fireEvent.play(audio);
        fireEvent.playing(audio);
        fireEvent.pause(audio);
        await vi.advanceTimersByTimeAsync(60 * 60_000);
        fireEvent.click(screen.getByRole('button', { name: 'Play' }));
      });

      expect(audio.currentTime).toBe(chapterBarrier ? 1200 : 1175);
    } finally {
      player.unmount();
      vi.useRealTimers();
    }
  });

  it('suppresses auto-rewind after manual scrub or chapter selection while paused', async () => {
    vi.useFakeTimers();
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({ ok: true }));
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
    const player = render(
      <AudioPlayer
        session={makeSession({ currentTime: 1300 })}
        preferences={makePreferences({
          autoRewind: {
            enabled: true,
            minRewindSeconds: 2,
            maxRewindSeconds: 30,
            activationDelaySeconds: 5,
            chapterBarrier: true,
          },
        })}
        expanded
        onClose={vi.fn()}
      />
    );
    const audio = player.container.querySelector('audio')!;

    try {
      await act(async () => {
        fireEvent.loadedMetadata(audio);
        fireEvent.play(audio);
        fireEvent.playing(audio);
      });

      // 1. Pause, scrub manually via book progress slider, then resume -> no auto-rewind
      fireEvent.pause(audio);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000);
        fireEvent.change(screen.getByLabelText('Book progress'), { target: { value: '1500' } });
        fireEvent.click(screen.getByRole('button', { name: 'Play' }));
      });
      expect(audio.currentTime).toBe(1500);

      // 2. Play, pause again, select a chapter from Chapters drawer, then resume -> no auto-rewind
      fireEvent.play(audio);
      fireEvent.pause(audio);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000);
      });
      fireEvent.click(screen.getByRole('button', { name: 'Chapters' }));
      fireEvent.click(screen.getByRole('button', { name: /Chapter 2: Mist/ }));
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Play' }));
      });
      expect(audio.currentTime).toBe(2400);

      // 3. Play, pause again without manual seek -> auto-rewind resumes working
      await act(async () => {
        fireEvent.play(audio);
        audio.currentTime = 2500;
        fireEvent.timeUpdate(audio);
        fireEvent.pause(audio);
        await vi.advanceTimersByTimeAsync(60 * 60_000);
        fireEvent.click(screen.getByRole('button', { name: 'Play' }));
      });
      expect(audio.currentTime).toBe(2470);
    } finally {
      player.unmount();
      vi.useRealTimers();
    }
  });
});

describe('AudioPlayer keyboard shortcuts', () => {
  it('controls play/pause, skip back/forward, and chapter navigation from keyboard shortcuts', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }))
    );

    const { container } = render(
      <AudioPlayer
        session={makeSession({ currentTime: 1300 })}
        preferences={makePreferences({ skipBackSeconds: 12, skipForwardSeconds: 40 })}
        expanded
        autoPlay={false}
        onClose={vi.fn()}
      />
    );

    const audio = container.querySelector('audio') as HTMLAudioElement;
    const playSpy = vi.spyOn(audio, 'play').mockResolvedValue(undefined);
    const pauseSpy = vi.spyOn(audio, 'pause');

    // Move focus off the initially focused Minimize button before using global shortcuts.
    (document.activeElement as HTMLElement)?.blur();
    // Space starts playback when paused
    await act(async () => {
      fireEvent.keyDown(window, { key: ' ', code: 'Space' });
    });
    expect(playSpy).toHaveBeenCalledTimes(1);

    // Space pauses when playing
    Object.defineProperty(audio, 'paused', { configurable: true, value: false });
    fireEvent.play(audio);
    act(() => {
      fireEvent.keyDown(window, { key: ' ', code: 'Space' });
    });
    expect(pauseSpy).toHaveBeenCalledTimes(1);

    // ArrowLeft skips back by skipBackSeconds (12s)
    act(() => {
      fireEvent.keyDown(window, { key: 'ArrowLeft' });
    });
    expect(audio.currentTime).toBe(1288);

    // ArrowRight skips forward by skipForwardSeconds (40s)
    act(() => {
      fireEvent.keyDown(window, { key: 'ArrowRight' });
    });
    expect(audio.currentTime).toBe(1328);

    // Shift+ArrowRight jumps to next chapter (Chapter 2: Mist at 2400)
    act(() => {
      fireEvent.keyDown(window, { key: 'ArrowRight', shiftKey: true });
    });
    expect(audio.currentTime).toBe(2400);

    // Shift+ArrowLeft within 3s of chapter start jumps to previous chapter (Chapter 1 at 1200)
    act(() => {
      fireEvent.keyDown(window, { key: 'ArrowLeft', shiftKey: true });
    });
    expect(audio.currentTime).toBe(1200);
  });

  it('adjusts speed with [ and ], creates a bookmark with B, and toggles mute with M', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === '/api/items/item-1/bookmarks' && init?.method === 'POST') {
        const body = JSON.parse(String(init.body ?? '{}')) as { title: string; time: number };
        return Response.json(
          {
            bookmark: {
              libraryItemId: 'item-1',
              title: body.title,
              time: body.time,
              createdAt: 1700000000000,
            },
          },
          { status: 201 }
        );
      }
      return Response.json({ ok: true });
    });
    vi.stubGlobal('fetch', fetchMock);

    const { container } = render(
      <AudioPlayer
        session={makeSession({ currentTime: 1300 })}
        preferences={makePreferences({ defaultSpeed: 1 })}
        expanded
        autoPlay={false}
        onClose={vi.fn()}
      />
    );

    const audio = container.querySelector('audio') as HTMLAudioElement;
    expect(audio.playbackRate).toBe(1);
    expect(audio.muted).toBe(false);

    // ] increases speed, [ decreases speed, clamped to [0.5, 3]
    act(() => {
      fireEvent.keyDown(window, { key: ']' });
    });
    expect(audio.playbackRate).toBe(1.25);
    expect(screen.getByRole('button', { name: /1\.25x speed/i })).toBeInTheDocument();

    act(() => {
      fireEvent.keyDown(window, { key: '[' });
      fireEvent.keyDown(window, { key: '[' });
    });
    expect(audio.playbackRate).toBe(0.75);

    act(() => {
      fireEvent.keyDown(window, { key: '[' });
      fireEvent.keyDown(window, { key: '[' });
    });
    expect(audio.playbackRate).toBe(0.5);

    // M toggles mute on audio element and button state
    expect(screen.getByRole('button', { name: 'Mute' })).toBeInTheDocument();
    act(() => {
      fireEvent.keyDown(window, { key: 'm' });
    });
    expect(audio.muted).toBe(true);
    expect(screen.getByRole('button', { name: 'Unmute' })).toBeInTheDocument();

    act(() => {
      fireEvent.keyDown(window, { key: 'M' });
    });
    expect(audio.muted).toBe(false);
    expect(screen.getByRole('button', { name: 'Mute' })).toBeInTheDocument();

    // B creates a bookmark at the current timestamp (1300 -> 21:40)
    await act(async () => {
      fireEvent.keyDown(window, { key: 'b' });
    });
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/items/item-1/bookmarks',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ title: 'Bookmark at 21:40', time: 1300 }),
        })
      );
    });
    expect(screen.getByRole('status', { name: 'Quick Bookmark' })).toHaveTextContent(/bookmark saved/i);
  });

  it('suppresses keyboard shortcuts when focus is inside inputs, textareas, selects, contentEditable, or dialogs', async () => {
    const fetchMock = vi.fn(async () => Response.json({ ok: true }));
    vi.stubGlobal('fetch', fetchMock);
    const user = userEvent.setup();

    const { container } = render(
      <div>
        <input type="text" aria-label="Search input" />
        <textarea aria-label="Notes textarea" />
        <select aria-label="Filter select">
          <option value="a">A</option>
          <option value="b">B</option>
        </select>
        <div role="textbox" aria-label="Rich editor" contentEditable="true" tabIndex={0} />
        <div role="dialog" aria-label="External modal">
          <button type="button">Modal Action</button>
        </div>
        <AudioPlayer
          session={makeSession({ currentTime: 1300 })}
          preferences={makePreferences({ defaultSpeed: 1 })}
          expanded={false}
          autoPlay={false}
          onClose={vi.fn()}
        />
      </div>
    );

    const audio = container.querySelector('audio') as HTMLAudioElement;
    fireEvent.loadedMetadata(audio);
    const playSpy = vi.spyOn(audio, 'play').mockResolvedValue(undefined);
    fetchMock.mockClear();

    const targets: HTMLElement[] = [
      screen.getByLabelText('Search input'),
      screen.getByLabelText('Notes textarea'),
      screen.getByLabelText('Filter select'),
      screen.getByLabelText('Rich editor'),
      screen.getByRole('button', { name: 'Modal Action' }),
    ];

    for (const el of targets) {
      el.focus();
      fireEvent.keyDown(el, { key: ' ', code: 'Space' });
      fireEvent.keyDown(el, { key: 'ArrowLeft' });
      fireEvent.keyDown(el, { key: 'ArrowRight' });
      fireEvent.keyDown(el, { key: 'ArrowLeft', shiftKey: true });
      fireEvent.keyDown(el, { key: ']' });
      fireEvent.keyDown(el, { key: '[' });
      fireEvent.keyDown(el, { key: 'b' });
      fireEvent.keyDown(el, { key: 'm' });
    }

    expect(playSpy).not.toHaveBeenCalled();
    expect(audio.currentTime).toBe(1300);
    expect(audio.playbackRate).toBe(1);
    expect(audio.muted).toBe(false);
    expect(fetchMock).not.toHaveBeenCalledWith('/api/items/item-1/bookmarks', expect.anything());

    // Also verify <dialog open> blocks shortcuts even if focus is on document.body
    const nativeDialog = document.createElement('dialog');
    nativeDialog.setAttribute('open', '');
    document.body.appendChild(nativeDialog);
    try {
      fireEvent.keyDown(window, { key: 'm' });
      fireEvent.keyDown(window, { key: ']' });
      expect(audio.muted).toBe(false);
      expect(audio.playbackRate).toBe(1);
    } finally {
      nativeDialog.remove();
    }

    // Typing with userEvent into an input never triggers shortcuts
    await user.click(screen.getByLabelText('Search input'));
    await user.type(screen.getByLabelText('Search input'), 'mb test');
    expect(audio.muted).toBe(false);
    expect(audio.playbackRate).toBe(1);
    expect(playSpy).not.toHaveBeenCalled();
  });

  it('does not hijack Space when focus is on a button inside Now Playing, while other shortcuts still work', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ ok: true })));
    const user = userEvent.setup();
    const onExpandedChange = vi.fn();

    const { container } = render(
      <AudioPlayer
        session={makeSession({ currentTime: 1300 })}
        preferences={makePreferences({ defaultSpeed: 1 })}
        expanded
        autoPlay={false}
        onExpandedChange={onExpandedChange}
        onClose={vi.fn()}
      />
    );

    const audio = container.querySelector('audio') as HTMLAudioElement;
    fireEvent.loadedMetadata(audio);
    const playSpy = vi.spyOn(audio, 'play').mockResolvedValue(undefined);

    // Focus the Minimize button and press Space -> activates Minimize, does NOT toggle playback
    const minimizeBtn = screen.getByRole('button', { name: 'Minimize' });
    minimizeBtn.focus();
    await user.keyboard(' ');
    expect(onExpandedChange).toHaveBeenCalledWith(false);
    expect(playSpy).not.toHaveBeenCalled();

    // Pressing M while a non-input control inside Now Playing has focus still mutes
    act(() => {
      fireEvent.keyDown(minimizeBtn, { key: 'm' });
    });
    expect(audio.muted).toBe(true);
  });
});

describe('AudioPlayer responsive wide-screen layout', () => {
  function mockMatchMedia(initialMatches: boolean) {
    let matches = initialMatches;
    const listeners = new Set<(event: MediaQueryListEvent) => void>();
    const mql = {
      get matches() {
        return matches;
      },
      media: '(min-width: 768px)',
      onchange: null,
      addEventListener: vi.fn((_type: string, cb: (event: MediaQueryListEvent) => void) => {
        listeners.add(cb);
      }),
      removeEventListener: vi.fn((_type: string, cb: (event: MediaQueryListEvent) => void) => {
        listeners.delete(cb);
      }),
      dispatchChange(next: boolean) {
        matches = next;
        const event = { matches: next, media: '(min-width: 768px)' } as MediaQueryListEvent;
        for (const cb of listeners) cb(event);
      },
    };
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: vi.fn(() => mql),
    });
    return mql;
  }

  afterEach(() => {
    Reflect.deleteProperty(window, 'matchMedia');
  });

  it('renders a two-column split on tablet/desktop viewports and auto-centers the active chapter', async () => {
    mockMatchMedia(true);
    const scrollIntoViewSpy = vi.fn();
    HTMLElement.prototype.scrollIntoView = scrollIntoViewSpy;

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === '/api/items/item-1/bookmarks') {
        return Response.json({
          bookmarks: [
            {
              libraryItemId: 'item-1',
              title: 'Saved Cliffhanger',
              time: 500,
              createdAt: 1700000000000,
            },
          ],
        });
      }
      return Response.json({ ok: true });
    });
    vi.stubGlobal('fetch', fetchMock);

    const user = userEvent.setup();
    const { container, unmount } = render(
      <AudioPlayer
        session={makeSession({ currentTime: 1300 })}
        preferences={makePreferences()}
        expanded
        autoPlay={false}
        onClose={vi.fn()}
      />
    );

    try {
      const audio = container.querySelector('audio') as HTMLAudioElement;
      fireEvent.loadedMetadata(audio);

      // Two-column split container renders controls and live side panel simultaneously
      const split = screen.getByTestId('now-playing-split');
      expect(split.className).toMatch(/grid-cols-1/);
      expect(split.className).toMatch(/md:grid-cols-2/);
      expect(screen.getByRole('slider', { name: 'Book progress' })).toBeInTheDocument();

      // Side panel defaults to Chapters with active chapter marked and auto-centered
      const chaptersTab = screen.getByRole('tab', { name: /chapters/i });
      expect(chaptersTab).toHaveAttribute('aria-selected', 'true');

      const activeChapterBtn = within(screen.getByRole('tabpanel')).getByRole('button', { name: /Chapter 1: Ash/i });
      expect(activeChapterBtn).toHaveAttribute('aria-current', 'true');
      expect(scrollIntoViewSpy).toHaveBeenCalledTimes(1);
      expect(scrollIntoViewSpy.mock.instances[0]).toBe(activeChapterBtn);
      expect(scrollIntoViewSpy).toHaveBeenLastCalledWith(
        expect.objectContaining({ block: 'center' })
      );

      // Advancing to next chapter re-centers on the new active chapter
      scrollIntoViewSpy.mockClear();
      await user.click(screen.getByRole('button', { name: 'Next chapter' }));
      const nextChapterBtn = within(screen.getByRole('tabpanel')).getByRole('button', { name: /Chapter 2: Mist/i });
      expect(nextChapterBtn).toHaveAttribute('aria-current', 'true');
      expect(scrollIntoViewSpy).toHaveBeenCalledTimes(1);
      expect(scrollIntoViewSpy.mock.instances[0]).toBe(nextChapterBtn);
      expect(scrollIntoViewSpy).toHaveBeenLastCalledWith(
        expect.objectContaining({ block: 'center' })
      );

      // Switching side panel tabs keeps playback controls visible alongside Queue and Bookmarks
      await user.click(screen.getByRole('tab', { name: /queue/i }));
      expect(screen.getByRole('slider', { name: 'Book progress' })).toBeInTheDocument();
      expect(screen.getByText(/play queue is empty/i)).toBeInTheDocument();

      // Tab navigation uses the arrow keys without seeking the playing book.
      const before = audio.currentTime;
      await user.keyboard('{ArrowLeft}');
      expect(screen.getByRole('tab', { name: /bookmarks/i })).toHaveFocus();
      expect(await screen.findByText('Saved Cliffhanger')).toBeInTheDocument();
      expect(audio.currentTime).toBe(before);
      await user.click(screen.getByRole('button', { name: /^saved cliffhanger/i }));
      expect(audio.currentTime).toBe(500);
      // Side panel remains open on wide viewports after seeking to a bookmark
      expect(screen.getByRole('tab', { name: /bookmarks/i })).toHaveAttribute('aria-selected', 'true');
      expect(screen.getByRole('slider', { name: 'Book progress' })).toBeInTheDocument();
    } finally {
      unmount();
      delete (HTMLElement.prototype as { scrollIntoView?: unknown }).scrollIntoView;
    }
  });

  it('filters and orders the wide side panel using the configured shortcuts', () => {
    mockMatchMedia(true);
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ bookmarks: [] })));

    render(
      <AudioPlayer
        session={makeSession({ seriesName: 'Mistborn #1' })}
        preferences={makePreferences({
          playerToolbarActions: ['queue', 'sleep', 'characters', 'chapters'],
        })}
        expanded
        autoPlay={false}
        onClose={vi.fn()}
      />
    );

    expect(screen.getAllByRole('tab').map((tab) => tab.textContent)).toEqual([
      'Queue', 'Characters', expect.stringMatching(/^Chapters/), 'Notes',
    ]);
    expect(screen.getByRole('tab', { name: 'Queue' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('button', { name: 'Sleep timer' })).toBeInTheDocument();
  });

  it('switches between single-column mobile mode and wide split mode when viewport changes', () => {
    const mql = mockMatchMedia(false);
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ ok: true })));

    render(
      <AudioPlayer
        session={makeSession({ currentTime: 1300 })}
        preferences={makePreferences()}
        expanded
        autoPlay={false}
        onClose={vi.fn()}
      />
    );

    // Narrow viewport: side panel tabs are not shown until drawer is opened
    expect(screen.queryByTestId('now-playing-split')).not.toBeInTheDocument();
    expect(screen.queryByRole('tab', { name: /chapters/i })).not.toBeInTheDocument();

    // Resizing to tablet/desktop switches into two-column split layout
    act(() => {
      mql.dispatchChange(true);
    });
    expect(screen.getByTestId('now-playing-split')).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: /chapters/i })).toHaveAttribute('aria-selected', 'true');
  });
});

describe('AudioPlayer playback speed, wall-clock remaining time, and chapter durations', () => {
  it('displays speed-adjusted wall-clock remaining book and chapter times when enabled and raw times when disabled', () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }))
    );

    const { rerender } = render(
      <AudioPlayer
        session={makeSession({ currentTime: 1800, duration: 3600 })}
        preferences={makePreferences({
          defaultSpeed: 1.5,
          adjustRemainingTimeForSpeed: true,
        })}
        expanded
        onClose={vi.fn()}
      />
    );

    // Chapter 1 (1200..2400) at 1800 -> 600s elapsed (10:00), 600s raw remaining -> 400s at 1.5x (6:40)
    expect(screen.getByText('10:00 / -6:40')).toBeInTheDocument();
    // Book (0..3600) at 1800 -> 1800s raw remaining -> 1200s at 1.5x (-20:00)
    expect(screen.getByText('30:00 / -20:00')).toBeInTheDocument();

    rerender(
      <AudioPlayer
        session={makeSession({ currentTime: 1800, duration: 3600 })}
        preferences={makePreferences({
          defaultSpeed: 1.5,
          adjustRemainingTimeForSpeed: false,
        })}
        expanded
        onClose={vi.fn()}
      />
    );

    expect(screen.getByText('10:00 / -10:00')).toBeInTheDocument();
    expect(screen.getByText('30:00 / -30:00')).toBeInTheDocument();
  });

  it('nudges speed with -0.05x/+0.05x fine steppers and persists per-LibraryItem speed memory', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }))
    );

    const user = userEvent.setup();
    const onUpdateBookSpeed = vi.fn();
    const { container, rerender } = render(
      <AudioPlayer
        session={makeSession({ libraryItemId: 'item-1', sessionId: 'sess-1' })}
        preferences={makePreferences({ defaultSpeed: 1 })}
        bookSpeed={null}
        onUpdateBookSpeed={onUpdateBookSpeed}
        expanded
        onClose={vi.fn()}
      />
    );

    const audio = container.querySelector('audio') as HTMLAudioElement;
    await user.click(screen.getByRole('button', { name: /1x speed/i }));

    const plusBtn = screen.getByRole('button', { name: 'Increase speed' });
    const minusBtn = screen.getByRole('button', { name: 'Decrease speed' });

    await user.click(plusBtn);
    await user.click(plusBtn);
    expect(audio.playbackRate).toBe(1.1);
    expect(screen.getByRole('button', { name: /1\.1x speed/i })).toBeInTheDocument();

    await user.click(minusBtn);
    expect(audio.playbackRate).toBe(1.05);

    const rememberCheckbox = screen.getByRole('checkbox', {
      name: /remember speed for this book/i,
    });
    expect(rememberCheckbox).not.toBeChecked();
    await user.click(rememberCheckbox);
    expect(onUpdateBookSpeed).toHaveBeenCalledWith('item-1', 1.05);

    await user.click(plusBtn);
    expect(onUpdateBookSpeed).toHaveBeenLastCalledWith('item-1', 1.1);

    // Switching to another book without an override resets to defaultSpeed
    rerender(
      <AudioPlayer
        session={makeSession({ libraryItemId: 'item-2', sessionId: 'sess-2' })}
        preferences={makePreferences({ defaultSpeed: 1.25 })}
        bookSpeed={null}
        onUpdateBookSpeed={onUpdateBookSpeed}
        expanded
        onClose={vi.fn()}
      />
    );
    expect(container.querySelector('audio')!.playbackRate).toBe(1.25);

    // Switching back to item-1 with persisted bookSpeed restores 1.1x over defaultSpeed
    rerender(
      <AudioPlayer
        session={makeSession({ libraryItemId: 'item-1', sessionId: 'sess-1' })}
        preferences={makePreferences({ defaultSpeed: 1.25 })}
        bookSpeed={1.1}
        onUpdateBookSpeed={onUpdateBookSpeed}
        expanded
        onClose={vi.fn()}
      />
    );
    expect(container.querySelector('audio')!.playbackRate).toBe(1.1);
    await user.click(screen.getByRole('button', { name: /1\.1x speed/i }));
    expect(screen.getByRole('checkbox', { name: /remember speed for this book/i })).toBeChecked();

    await user.click(screen.getByRole('checkbox', { name: /remember speed for this book/i }));
    expect(onUpdateBookSpeed).toHaveBeenLastCalledWith('item-1', null);
    expect(container.querySelector('audio')!.playbackRate).toBe(1.25);
  });

  it('renders chapter durations alongside start timestamps and Part dividers for multi-part editions', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }))
    );

    const user = userEvent.setup();
    render(
      <AudioPlayer
        session={makeSession({
          duration: 3645,
          partCount: 2,
          chapters: [
            { id: 0, start: 0, end: 45, title: 'Part 1: Intro' },
            { id: 1, start: 45, end: 1245, title: 'Part 1: Chapter 1' },
            { id: 2, start: 1245, end: 3645, title: 'Part 2: Finale' },
          ],
        })}
        expanded
        onClose={vi.fn()}
      />
    );

    await user.click(screen.getByRole('button', { name: /^chapters$/i }));

    expect(screen.getByText('Part 1')).toBeInTheDocument();
    expect(screen.getByText('Part 2')).toBeInTheDocument();
    expect(screen.getByText('45s')).toBeInTheDocument();
    expect(screen.getByText('0:00')).toBeInTheDocument();
    expect(screen.getByText('20m')).toBeInTheDocument();
    expect(screen.getByText('0:45')).toBeInTheDocument();
    expect(screen.getByText('40m')).toBeInTheDocument();
    expect(screen.getByText('20:45')).toBeInTheDocument();
  });
});
