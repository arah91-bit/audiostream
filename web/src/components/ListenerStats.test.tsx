import { act, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { ListenerStats, useReadingTime } from './ListenerStats';

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it('pauses hidden and idle reading and retries the original interval when online', async () => {
  vi.useFakeTimers();
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
  const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(new Error('offline'))
    .mockImplementation(async () => new Response(null, { status: 204 }));
  const view = renderHook(() => useReadingTime('reader', true, false));
  await act(() => vi.advanceTimersByTimeAsync(25_000));
  const initial = JSON.parse(String(fetch.mock.calls[0][1]?.body));
  expect(initial.intervals[0].seconds).toBe(25);
  await act(async () => { fireEvent.online(window); });
  expect(JSON.parse(String(fetch.mock.calls[1][1]?.body))).toEqual(initial);
  hidden.mockReturnValue(true);
  fireEvent(document, new Event('visibilitychange'));
  await act(() => vi.advanceTimersByTimeAsync(120_000));
  expect(fetch).toHaveBeenCalledTimes(2);
  hidden.mockReturnValue(false);
  fireEvent(document, new Event('visibilitychange'));
  await act(() => vi.advanceTimersByTimeAsync(175_000));
  expect(fetch.mock.calls.slice(2).map(([, options]) =>
    JSON.parse(String(options?.body)).intervals[0].seconds).reduce((sum, seconds) => sum + seconds, 0)).toBe(120);
  view.unmount();
});

it('shows activity and saves a per-account daily goal', async () => {
  const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(Response.json({
    seconds: 600, completed: 2, readingSeconds: 180, todaySeconds: 480, goalMinutes: 0,
  })).mockResolvedValueOnce(new Response(null, { status: 204 }));
  render(<ListenerStats listenerId="reader" />);
  expect(await screen.findByText('8m today')).toBeVisible();
  fireEvent.change(screen.getByRole('combobox', { name: /Daily goal/ }), { target: { value: '30' } });
  expect(await screen.findByRole('progressbar')).toHaveAttribute('max', '1800');
  expect(fetch.mock.calls[1][1]).toMatchObject({
    method: 'POST', body: JSON.stringify({ goalMinutes: 30 }), headers: { 'x-audiostream-listener': 'reader' },
  });
});
