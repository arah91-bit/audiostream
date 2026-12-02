import { fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { SettingsView } from './SettingsView';

afterEach(() => vi.unstubAllGlobals());

it('shows the current device, revokes another device, and signs out all devices', async () => {
  const onSignedOut = vi.fn();
  const upstream = vi.fn<typeof fetch>().mockImplementation(async (url, init) => {
    if (url === '/api/auth/sessions') {
      return Response.json({
        supported: true,
        sessions: [
          { id: 'here', device: 'Safari', current: true, updatedAt: null, ipAddress: null },
          { id: 'elsewhere', device: 'Firefox', current: false, updatedAt: null, ipAddress: null },
        ],
      });
    }
    if (url === '/api/auth/sessions/elsewhere' && init?.method === 'DELETE') {
      return Response.json({ signedOut: false });
    }
    if (url === '/api/auth/logout?allDevices=1' && init?.method === 'POST') {
      return Response.json({ ok: true });
    }
    return new Response(null, { status: 404 });
  });
  vi.stubGlobal('fetch', upstream);

  render(<SettingsView
    user={{ id: 'alice', username: 'alice', type: 'user' }}
    preferences={{
      theme: 'dark',
      defaultSpeed: 1,
      skipBackSeconds: 15,
      skipForwardSeconds: 30,
      updatedAt: 0,
    }}
    syncing={false}
    onUpdatePreferences={vi.fn()}
    onSyncNow={vi.fn()}
    onLogout={vi.fn()}
    onSignedOut={onSignedOut}
  />);

  const devices = await screen.findByRole('region', { name: 'Active Audiobookshelf sessions' });
  expect(await within(devices).findByText('This device')).toBeTruthy();
  fireEvent.click(within(devices).getByRole('button', { name: 'Revoke Firefox session' }));
  expect(await within(devices).findByText('Session revoked')).toBeTruthy();
  expect(within(devices).queryByText('Firefox')).toBeNull();

  fireEvent.click(within(devices).getByRole('button', { name: 'Sign out all devices' }));
  expect(await within(devices).findByText('End all Audiobookshelf sessions?')).toBeTruthy();
  fireEvent.click(within(devices).getByRole('button', { name: 'Confirm sign out' }));
  await vi.waitFor(() => expect(onSignedOut).toHaveBeenCalledOnce());
});
