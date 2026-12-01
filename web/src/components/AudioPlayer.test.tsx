import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import type { PlaybackSession, UserPreferences } from '@audiostream/shared';
import { AudioPlayer } from './AudioPlayer';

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
        hideMiniPlayer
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
        hideMiniPlayer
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
    expect(screen.getByRole('button', { name: /45m/i })).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /45m/i }));
    await user.click(screen.getByRole('button', { name: /end of chapter/i }));
    expect(screen.getByRole('button', { name: /ch\. end/i })).toBeInTheDocument();

    // Simulate playback reaching end of Chapter 1 (2400s) -> pauses & clears sleep timer
    audio.currentTime = 2399.6;
    fireEvent.timeUpdate(audio);
    expect(pauseSpy).toHaveBeenCalled();
    expect(screen.getByRole('button', { name: /sleep/i })).toBeInTheDocument();

    // Chapters drawer lists all chapters and jumps to selected chapter
    await user.click(screen.getByRole('button', { name: /^chapters$/i }));
    expect(screen.getByText('Prologue')).toBeInTheDocument();
    expect(screen.getByText('Chapter 1: Ash')).toBeInTheDocument();
    expect(screen.getByText('Chapter 2: Mist')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /prologue/i }));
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
        hideMiniPlayer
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
});
