import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import { LoginView } from './LoginView';
import { ListenerMigration } from './ListenerMigration';
import { OwnerSetup } from './OwnerSetup';

const listener = { id: 'abc-123', username: 'sam', type: 'user' };

it('signs in to the same account with a setup code, allowing retries after an expired code', async () => {
  const onSuccess = vi.fn();
  const requests = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    if (url === '/api/auth/mode') return Response.json({ standalone: true, claimable: false });
    if (url === '/api/auth/recover' && JSON.parse(String(init?.body)).code === 'issued') {
      return Response.json({ user: listener });
    }
    return Response.json({ error: 'Ask for a fresh code.' }, { status: 401 });
  });
  const user = userEvent.setup();
  render(<LoginView onSuccess={onSuccess} />);
  await user.click(await screen.findByRole('button', { name: 'Set or reset password with a code' }));
  expect(screen.queryByText(/Audiobookshelf/)).not.toBeInTheDocument();
  await user.type(screen.getByLabelText('Username'), 'sam');
  await user.type(screen.getByLabelText('One-time code'), 'expired');
  await user.type(screen.getByLabelText(/New password/), 'test password');
  await user.click(screen.getByRole('button', { name: 'Set password and sign in' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('Ask for a fresh code.');
  expect(onSuccess).not.toHaveBeenCalled();
  await user.clear(screen.getByLabelText('One-time code'));
  await user.type(screen.getByLabelText('One-time code'), 'issued');
  await user.click(screen.getByRole('button', { name: 'Set password and sign in' }));
  expect(requests).toHaveBeenCalledWith('/api/auth/recover', expect.objectContaining({
    method: 'POST', body: JSON.stringify({ username: 'sam', code: 'issued', password: 'test password' }),
  }));
  expect(onSuccess).toHaveBeenCalledWith(listener);
});

it.each(['', 'new test password'])('asks for a password only after the listener opts into migration (%s)', async newPassword => {
  const requests = vi.spyOn(globalThis, 'fetch').mockImplementation(async url => {
    if (url === '/api/auth/mode') return Response.json({ standalone: false, claimable: true });
    if (url === '/api/auth/claim') return Response.json({ user: listener });
    throw new Error('Unexpected request');
  });
  const user = userEvent.setup();
  render(<ListenerMigration user={listener} />);
  await user.click(await screen.findByText('Prepare my login'));
  await user.type(screen.getByLabelText('Current Audiobookshelf password'), 'old');
  if (newPassword) await user.type(screen.getByLabelText(/New AudioStream password/), newPassword);
  await user.click(screen.getByRole('button', { name: 'Confirm password' }));
  expect(await screen.findByRole('status')).toHaveTextContent('login is ready');
  expect(screen.queryByDisplayValue('old')).not.toBeInTheDocument();
  expect(requests).toHaveBeenCalledWith('/api/auth/claim', expect.objectContaining({
    method: 'POST',
    body: JSON.stringify({ password: 'old', newPassword: newPassword || undefined }),
    headers: expect.objectContaining({ 'x-audiostream-listener': listener.id }),
  }));
});

it('lets a standalone owner scan a library, invite a listener and issue recovery only after confirmation', async () => {
  const accounts = [{ ...listener, status: 'active' }];
  const requests = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    switch (url) {
      case '/api/version': return Response.json({ version: 'test' });
      case '/api/status': return Response.json({ mode: 'standalone', libraryReady: true, spokarr: false });
      case '/api/owner/session': return new Response(null, { status: 204 });
      case '/api/owner/ebooks': return Response.json({ items: [] });
      case '/api/owner/configuration': return Response.json({ ready: false, settings: {}, secretsConfigured: {} });
      case '/api/owner/library': return Response.json({ path: '/books', itemCount: 0, issues: [] });
      case '/api/owner/library/scan': return Response.json({ path: '/books', itemCount: 2, issues: ['Skipped one folder'] });
      case '/api/owner/accounts':
        if (init?.method !== 'POST') return Response.json({ accounts });
        accounts.push({ ...listener, username: JSON.parse(String(init.body)).username, id: 'b', status: 'pending' });
        return Response.json({ code: 'setup-code' });
      case '/api/owner/accounts/abc-123/recovery': return Response.json({ code: 'fresh-code' });
      default: throw new Error('Unexpected request');
    }
  });
  const user = userEvent.setup();
  render(<OwnerSetup />);
  expect(await screen.findByText('0 audiobooks in the library')).toBeVisible();
  expect(screen.queryByText(/Audiobookshelf|Spokarr/)).not.toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Continue to player' })).toBeEnabled();
  await user.click(screen.getByRole('button', { name: 'Scan library' }));
  expect(await screen.findByText('2 audiobooks in the library')).toBeVisible();
  await user.click(screen.getByText('Scan issues (1)'));
  expect(screen.getByText('Skipped one folder')).toBeVisible();
  await user.type(screen.getByLabelText('New username'), 'dana');
  await user.click(screen.getByRole('button', { name: 'Create account' }));
  expect(await screen.findByText('setup-code')).toBeVisible();
  expect(await screen.findByText('Pending setup')).toBeVisible();
  await user.click(screen.getByRole('button', { name: 'Hide code' }));
  expect(screen.queryByText('setup-code')).not.toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: 'Reset password for sam' }));
  expect(requests).not.toHaveBeenCalledWith('/api/owner/accounts/abc-123/recovery', expect.anything());
  await user.click(screen.getByRole('button', { name: 'Issue code' }));
  expect(await screen.findByText('fresh-code')).toBeVisible();
});
