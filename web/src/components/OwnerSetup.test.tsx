import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import { OwnerSetup } from './OwnerSetup';

it('shares the saved listener address with a pairing link and QR code', async () => {
  let listenerUrl = '';
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    switch (input) {
      case '/api/version':
        return Response.json({ version: '0.1.0' });
      case '/api/owner/session':
        return new Response(null, { status: 204 });
      case '/api/owner/configuration':
        if (init?.method === 'PATCH') {
          ({ listenerUrl } = JSON.parse(String(init.body)));
        }
        return Response.json({ settings: { listenerUrl }, secretsConfigured: {}, diagnostic: null });
      default:
        throw new Error('Unexpected request');
    }
  });

  render(<OwnerSetup />);
  const address = 'http://audiostream.local:5058/';
  await userEvent.type(await screen.findByRole('textbox', { name: 'Listener URL' }), address);
  await userEvent.click(screen.getByRole('button', { name: 'Save listener URL' }));
  expect(await screen.findByRole('link', { name: address })).toHaveAttribute('href', address);
  expect(screen.getByRole('link', { name: 'Open in AudioStream for Android' })).toHaveAttribute(
    'href', 'audiostream://pair?url=http%3A%2F%2Faudiostream.local%3A5058%2F',
  );
  expect(screen.getByRole('img', { name: 'Listener pairing QR code' })).toHaveAttribute('src', '/api/owner/configuration/pairing-qr');
});
