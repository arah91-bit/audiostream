import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterAll, beforeEach, expect, it, vi } from 'vitest';
import type { LibraryItem, PlaybackSession } from '@audiostream/shared';
import { App } from './App';

const android = vi.hoisted(() => {
  const bridge = {
    request: (id: number) => window.completeAndroidRequest?.(id, 200, '[]'),
    signOut: vi.fn(), signIn: vi.fn(), changeServer: vi.fn(), identity: () => '',
    playback: vi.fn(() => ''), openBook: vi.fn(), control: vi.fn(),
  };
  window.AudioStreamAndroid = bridge;
  return bridge;
});

afterAll(() => {
  delete window.AudioStreamAndroid;
  delete window.completeAndroidRequest;
  delete window.updateAndroidPlayback;
  delete window.updateAndroidForeground;
});

const session: PlaybackSession = {
  sessionId: 'native', libraryItemId: 'book', title: 'Current Book', authorName: 'Author',
  narratorName: null, coverUrl: '/api/covers/book', duration: 1000, currentTime: 400, chapters: [],
  tracks: [{ index: 0, ino: '1', startOffset: 0, duration: 1000, mimeType: 'audio/mpeg', streamUrl: '/api/player/stream/book/1' }],
};

function reportPlayback(playing: boolean, position: number) {
  const state = { itemId: 'book', session, playing, position, finished: false, error: null };
  android.playback.mockReturnValue(JSON.stringify(state));
  act(() => window.updateAndroidPlayback?.(state));
}

let item: LibraryItem;
beforeEach(() => {
  android.playback.mockReturnValue('');
  android.control.mockClear();
  item = {
    id: 'old', title: 'Earlier Book', subtitle: null, authorName: 'Author', narratorName: null,
    seriesName: null, duration: 1000, coverUrl: '/api/covers/old',
    progress: { currentTime: 800, duration: 1000, progress: 0.8, isFinished: false, lastUpdate: 1 },
  };
  vi.spyOn(window, 'fetch').mockImplementation(async (path) => {
    if (path === '/api/auth/me') return Response.json({ user: { id: 'u1', username: 'alice', type: 'user' } });
    if (path === '/api/home') return Response.json({ continueListening: [item], listeningHistory: [], discoverRows: [] });
    if (path === '/api/preferences') return Response.json({ preferences: {
      theme: 'dark', defaultSpeed: 1, skipBackSeconds: 15, skipForwardSeconds: 30, updatedAt: 1,
    } });
    return Response.json({ items: [] });
  });
});

it('Android Home resumes the book paused in the native player before the feed catches up', async () => {
  const user = userEvent.setup();
  render(<App />);
  await screen.findByRole('button', { name: 'Resume Earlier Book' });

  reportPlayback(true, 400);
  reportPlayback(false, 411);

  const resume = screen.getByRole('button', { name: /^Resume / });
  expect(resume).toHaveAccessibleName('Resume Current Book');
  await user.click(resume);
  expect(android.control).toHaveBeenCalledWith('book', 'play', 0);
  expect(screen.getByRole('slider', { name: 'Book progress' })).toHaveValue('411');
});

it('Android Home applies a newer rewind from another device before resuming a paused player', async () => {
  const user = userEvent.setup();
  const now = Date.now();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now - 60_000);
  item = {
    ...item, id: 'book', title: session.title, coverUrl: session.coverUrl,
    progress: { currentTime: 400, duration: 1000, progress: 0.4, isFinished: false, lastUpdate: now - 90_000 },
  };
  render(<App />);
  await screen.findByRole('button', { name: 'Resume Current Book' });
  reportPlayback(true, 400);
  reportPlayback(false, 411);

  act(() => window.updateAndroidForeground?.(false));
  clock.mockReturnValue(now);
  item.progress = { currentTime: 200, duration: 1000, progress: 0.2, isFinished: false, lastUpdate: now - 1000 };
  await act(async () => window.updateAndroidForeground?.(true));
  await user.click(screen.getByRole('button', { name: 'Resume Current Book' }));

  expect(android.control.mock.calls.filter(([, command]) => command === 'seek' || command === 'play'))
    .toEqual([['book', 'seek', 200], ['book', 'play', 0]]);
});
