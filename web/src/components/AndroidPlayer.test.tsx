import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createRef } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PlaybackSession } from '@audiostream/shared';
import type { AndroidPlayback } from '../androidListener';
import type { AudioPlayerControls } from './AudioPlayer';

const session: PlaybackSession = {
  libraryItemId: 'book', sessionId: 'authorized', title: 'Winter Sound', authorName: 'Iva Moss',
  narratorName: null, duration: 600, currentTime: 30, coverUrl: '/api/covers/book',
  audioRevision: 'cut-1', chapters: [{ id: 0, start: 0, end: 600, title: 'The Lighthouse' }],
  tracks: [{ index: 0, startOffset: 0, duration: 600, ino: 'a', mimeType: 'audio/mpeg',
    streamUrl: '/api/player/stream/book/a' }],
};
const snapshot: AndroidPlayback = {
  session, itemId: 'book', position: 123, playing: false, finished: false, error: null,
  positionChangedAt: 2000, speed: 1.35, sleepUntil: 0, sleepChapterEnd: 600,
};

async function fixture(state?: AndroidPlayback) {
  const bridge = {
    playback: vi.fn(() => state ? JSON.stringify(state) : ''), identity: () => JSON.stringify({ id: 'alice', username: 'Alice', type: 'user' }),
    request: vi.fn(), signIn: vi.fn(), signOut: vi.fn(), changeServer: vi.fn(), control: vi.fn(),
    takeShowPlayer: vi.fn().mockReturnValueOnce(true), openPlayback: vi.fn(), mirrorPosition: vi.fn(),
    setSkipIntervals: vi.fn(),
  };
  window.AudioStreamAndroid = bridge;
  const { AudioPlayer } = await import('./AudioPlayer');
  return { bridge, AudioPlayer };
}

afterEach(() => {
  delete window.AudioStreamAndroid;
  delete window.completeAndroidRequest;
  delete window.updateAndroidPlayback;
  vi.resetModules();
});

describe('Android player', () => {
  it('hands over the authorized session and distinguishes deliberate seeks from mirrored positions', async () => {
    const { bridge, AudioPlayer } = await fixture();
    const ref = createRef<AudioPlayerControls>();
    const user = userEvent.setup();
    const { container } = render(<AudioPlayer ref={ref} session={session} expanded onClose={vi.fn()}
      preferences={{ defaultSpeed: 1.25, skipBackSeconds: 10, skipForwardSeconds: 45, theme: 'dark', updatedAt: 0 }} />);
    expect(container.querySelector('audio')).toBeNull();
    expect(bridge.openPlayback).toHaveBeenCalledOnce();
    expect(bridge.openPlayback).toHaveBeenCalledWith(JSON.stringify(session), true, true);
    expect(bridge.setSkipIntervals).toHaveBeenCalledWith('book', 10, 45);
    await user.click(screen.getByLabelText('Pause while loading'));
    expect(bridge.control).toHaveBeenCalledWith('book', 'pause', 0);
    act(() => window.updateAndroidPlayback?.(snapshot));
    act(() => ref.current?.applyPosition('book', 50, 2100, 3000));
    expect(bridge.mirrorPosition).toHaveBeenCalledWith('book', 50, 3000);
    expect(bridge.control).not.toHaveBeenCalledWith('book', 'seek', 50);
    act(() => ref.current?.readAlong(17));
    expect(bridge.mirrorPosition).toHaveBeenCalledWith('book', 17, 0);
    await user.click(screen.getByLabelText('Forward 45 seconds'));
    expect(bridge.control).toHaveBeenCalledWith('book', 'seek', 62);
  });

  it('reattaches without reopening or resetting the timer, speed or position', async () => {
    const { bridge, AudioPlayer } = await fixture(snapshot);
    const user = userEvent.setup();
    render(<AudioPlayer session={session} restoredPlayback={snapshot} expanded autoPlay={false} onClose={vi.fn()} />);
    expect(screen.getByLabelText('Book progress')).toHaveValue('123');
    expect(screen.getByText('1.35x Speed')).toBeVisible();
    expect(screen.getByText('Ch. End')).toBeVisible();
    expect(bridge.openPlayback).not.toHaveBeenCalled();
    expect(bridge.control).not.toHaveBeenCalled();
    await user.click(screen.getByText('Ch. End'));
    await user.click(screen.getByText('Turn off timer'));
    expect(bridge.control).toHaveBeenCalledWith('book', 'chapterSleep', -1);
    act(() => window.updateAndroidPlayback?.({ ...snapshot, sleepChapterEnd: -1, sleepUntil: Date.now() + 600000 }));
    expect(screen.getByLabelText(/Sleep timer, (10:00|9:59)/)).toBeVisible();
    act(() => window.updateAndroidPlayback?.({ ...snapshot, sleepChapterEnd: -1, error: 'Playback interrupted.' }));
    await user.click(screen.getByText('Retry'));
    expect(JSON.parse(bridge.openPlayback.mock.calls[0][0]).currentTime).toBe(123);
  });

  it('opens from the media card, dismisses a sheet before minimizing, and clears stopped controls', async () => {
    const { bridge } = await fixture(snapshot);
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      if (url === '/api/auth/me') return Response.json({ user: JSON.parse(bridge.identity()) });
      if (url === '/api/preferences') return Response.json({ preferences: {
        defaultSpeed: 1, skipBackSeconds: 15, skipForwardSeconds: 30, theme: 'dark', updatedAt: 0,
      } });
      if (url === '/api/home') return Response.json({ continueListening: [], recommendationRows: [], discoverRows: [] });
      return Response.json({ items: [], updatedAt: 0 });
    });
    const { App } = await import('../App');
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByLabelText('1.35x Speed'));
    expect(screen.getByRole('dialog', { name: 'Playback speed' })).toBeVisible();
    act(() => { expect(window.handleAndroidBack?.()).toBe(true); });
    expect(screen.queryByRole('dialog', { name: 'Playback speed' })).toBeNull();
    expect(screen.getByRole('dialog', { name: 'Now Playing' })).toBeVisible();
    act(() => { expect(window.handleAndroidBack?.()).toBe(true); });
    expect(screen.getByLabelText('Mini-player')).toBeVisible();
    expect(screen.getByLabelText('Forward 30 seconds')).toBeVisible();
    bridge.playback.mockReturnValue('');
    act(() => window.updateAndroidPlayback?.({ stopped: true, itemId: 'book' }));
    expect(screen.queryByLabelText('Mini-player')).toBeNull();
    expect(bridge.openPlayback).not.toHaveBeenCalled();
  });
});
