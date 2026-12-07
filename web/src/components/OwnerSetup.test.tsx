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
  expect(screen.getByRole('link', { name: 'Open in AudioStream' })).toHaveAttribute(
    'href', 'audiostream://pair?url=http%3A%2F%2Faudiostream.local%3A5058%2F',
  );
  expect(screen.getByRole('img', { name: 'Listener pairing QR code' })).toHaveAttribute('src', '/api/owner/configuration/pairing-qr');
});
it('lets the owner retry, link and dismiss queued requests', async () => {
  const request = { id: 'request-1', title: 'An audiobook', author: 'An author', query: '', performance: '', deliveryStatus: 'unavailable' };
  let requests = [request, { ...request, id: 'request-2', title: 'Another audiobook' }];
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    switch (input) {
      case '/api/version':
        return Response.json({ version: '0.1.0' });
      case '/api/owner/session':
        return new Response(null, { status: 204 });
      case '/api/owner/configuration':
        return Response.json({ settings: {}, secretsConfigured: {}, diagnostic: null });
      case '/api/owner/recording-requests':
        return Response.json({ requests });
      case '/api/owner/recording-requests/request-1/retry':
        return Response.json({ outcome: 'open' });
      case '/api/owner/recording-requests/library?q=An+audiobook':
        return Response.json({ items: [{
          id: 'abs::library-1', title: 'Audiobookshelf copy', authors: ['An author'], libraryItemId: 'library-1',
          defaultEdition: { narrators: ['A narrator'], minutes: 120 },
        }] });
      case '/api/owner/recording-requests/request-1/link':
        requests = requests.filter(({ id }) => id !== 'request-1');
        return Response.json({ ok: true });
      case '/api/owner/recording-requests/request-2/dismiss':
        requests = requests.filter(({ id }) => id !== 'request-2');
        return Response.json({ ok: true });
      default:
        throw new Error('Unexpected request');
    }
  });
  const user = userEvent.setup();
  render(<OwnerSetup />);
  await user.click(await screen.findByRole('button', { name: 'View requests' }));
  await user.click(await screen.findByRole('button', { name: 'Retry now for An audiobook' }));
  expect(await screen.findByText('No confident match ready to acquire. The request is still open.')).toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: 'Link library item for An audiobook' }));
  await user.click(screen.getByRole('button', { name: 'Search library' }));
  await user.click(await screen.findByRole('button', { name: 'Link Audiobookshelf copy' }));
  expect(fetch).toHaveBeenCalledWith('/api/owner/recording-requests/request-1/link', expect.objectContaining({
    body: JSON.stringify({ libraryItemId: 'library-1' }),
  }));
  await user.click(screen.getByRole('button', { name: 'Dismiss Another audiobook' }));
  expect(await screen.findByText('No recording requests.')).toBeInTheDocument();
});
