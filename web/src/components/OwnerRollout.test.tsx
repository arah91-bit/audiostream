import { act, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { OwnerRollout } from './OwnerRollout';

const rollout = {
  startedAt: Date.UTC(2026, 11, 16, 12),
  reviewAt: Date.UTC(2027, 0, 15, 12),
  sourceMatches: true,
  listeners: [
    { username: 'one', devices: 2, disabled: false, restricted: false, lastSeen: Date.UTC(2026, 11, 17) },
    { username: 'two', devices: 0, disabled: false, restricted: true, lastSeen: null },
    { username: 'three', devices: 1, disabled: true, restricted: false, lastSeen: null },
  ],
};

it('counts verified accounts once and flags restricted accounts before the review', async () => {
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json(rollout));
  render(<OwnerRollout />);
  expect(await screen.findByText('1 of 2 enabled accounts have a verified session.')).toBeInTheDocument();
  const review = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' }).format(rollout.reviewAt);
  expect(screen.getByText(/Audiobookshelf stays online/)).toHaveTextContent(review);
  expect(screen.getByText('one').closest('li')).toHaveTextContent('2 verified sessions');
  expect(screen.getByText('two').closest('li')).toHaveTextContent('Waiting for a session');
  expect(screen.getByText('two').closest('li')).toHaveTextContent('Review access restrictions');
  expect(screen.getByText('three').closest('li')).toHaveTextContent('Disabled');
});

it('withholds listener details if the source changed', async () => {
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ ...rollout, sourceMatches: false }));
  render(<OwnerRollout />);
  expect(await screen.findByRole('alert')).toHaveTextContent('Audiobookshelf source has changed');
  expect(screen.queryByRole('list')).toBeNull();
});

it('hides the panel when no rollout is available', async () => {
  const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({}, { status: 404 }));
  await act(async () => { render(<OwnerRollout />); });
  expect(fetch).toHaveBeenCalledWith('/api/owner/rollout', expect.objectContaining({ cache: 'no-store' }));
  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.queryByRole('region')).toBeNull();
});
