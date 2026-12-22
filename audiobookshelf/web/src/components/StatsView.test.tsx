import { fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { SettingsView } from './SettingsView';
import { activeListeningStreak } from './listeningStats';

afterEach(() => vi.unstubAllGlobals());

function renderSettings(isOnline = true) {
  render(
    <SettingsView
      user={{ id: 'alice', username: 'alice', type: 'user' }}
      preferences={{ theme: 'dark', defaultSpeed: 1, skipBackSeconds: 15, skipForwardSeconds: 30, updatedAt: 0 }}
      syncing={false}
      isOnline={isOnline}
      onUpdatePreferences={vi.fn()}
      onSyncNow={vi.fn()}
      onLogout={vi.fn()}
      onSignedOut={vi.fn()}
    />
  );
  fireEvent.click(screen.getByRole('button', { name: 'Listening Stats' }));
}

it('keeps yesterday’s consecutive days active until the next calendar day', () => {
  const days = { '2026-03-08': 60, '2026-03-07': 120, '2026-03-05': 500 };
  expect(activeListeningStreak(days, new Date(2026, 2, 9, 6))).toBe(2);
  expect(activeListeningStreak({ ...days, '2026-03-09': 45 }, new Date(2026, 2, 9, 6))).toBe(3);
  expect(activeListeningStreak(days, new Date(2026, 2, 10, 6))).toBe(0);
});

it('opens listening stats from Settings and selects a Year in Review', async () => {
  vi.stubGlobal('fetch', vi.fn<typeof fetch>().mockImplementation(async (url) => {
    if (url === '/api/stats/listening') {
      return Response.json({
        totalTime: 8100,
        days: { '2025-03-07': 8100 },
        finishedBooks: [{ libraryItemId: 'book-1', title: 'The Blue Castle', finishedAt: new Date(2025, 2, 7, 12).getTime() }],
      });
    }
    if (url === '/api/stats/year/2025') {
      return Response.json({
        totalListeningTime: 3600,
        numBooksFinished: 1,
        numBooksListened: 2,
        topAuthors: [{ name: 'L. M. Montgomery', time: 3600 }],
      });
    }
    if (String(url).startsWith('/api/stats/year/')) {
      return Response.json({ totalListeningTime: 0, numBooksFinished: 0, numBooksListened: 0, topAuthors: [] });
    }
    return Response.json({ supported: true, sessions: [] });
  }));

  renderSettings();
  expect(await screen.findByText('2h 15m')).toBeInTheDocument();
  expect(screen.getByRole('img', { name: /14 days of listening activity/i })).toBeInTheDocument();
  expect(screen.getByText('The Blue Castle')).toBeInTheDocument();
  expect(screen.getByText('Mar 7, 2025')).toBeInTheDocument();

  fireEvent.change(screen.getByRole('combobox', { name: 'Year' }), { target: { value: '2025' } });
  const review = screen.getByRole('region', { name: 'Year in Review' });
  expect(await within(review).findByText('L. M. Montgomery')).toBeInTheDocument();
  expect(within(review).getByText('1h 0m')).toBeInTheDocument();
});

it('explains when the device is offline', () => {
  const upstream = vi.fn<typeof fetch>();
  vi.stubGlobal('fetch', upstream);
  renderSettings(false);
  expect(screen.getByText('Connect to the internet to see your listening stats.')).toBeInTheDocument();
  expect(upstream).not.toHaveBeenCalled();
});

it('shows an empty state for a new listener', async () => {
  vi.stubGlobal('fetch', vi.fn<typeof fetch>().mockImplementation(async (url) => {
    if (url === '/api/stats/listening') {
      return Response.json({ totalTime: 0, days: {}, finishedBooks: [] });
    }
    if (String(url).startsWith('/api/stats/year/')) {
      return Response.json({ totalListeningTime: 0, numBooksFinished: 0, numBooksListened: 0, topAuthors: [] });
    }
    return Response.json({ supported: true, sessions: [] });
  }));
  renderSettings();
  expect(await screen.findByText('No listening activity yet.')).toBeInTheDocument();
  expect(screen.getByText('No finished audiobooks yet.')).toBeInTheDocument();
});
