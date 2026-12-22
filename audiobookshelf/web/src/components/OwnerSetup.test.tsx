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

  window.history.replaceState(null, '', '/setup#library');
  render(<OwnerSetup/>);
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
  window.history.replaceState(null, '', '/setup#queue');
  render(<OwnerSetup/>);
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

it('lets the owner name a profile, reorder and disable rules, and set it active', async () => {
  let profiles = {
    activeProfileId: 'default',
    profiles: [{
      id: 'default', name: 'Default', preferInstantPlayback: true,
      rules: ['graphicAudio', 'newest', 'bitrate', 'm4b'].map((id) => ({ id, enabled: true })),
    }],
  };
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    switch (input) {
      case '/api/version':
        return Response.json({ version: '0.1.0' });
      case '/api/owner/session':
        return new Response(null, { status: 204 });
      case '/api/owner/configuration':
        return Response.json({ settings: {}, secretsConfigured: {}, diagnostic: null });
      case '/api/owner/quality-profiles':
        if (init?.method === 'PUT') profiles = JSON.parse(String(init.body));
        return Response.json(profiles);
      default:
        throw new Error('Unexpected request');
    }
  });
  const user = userEvent.setup();
  window.history.replaceState(null, '', '/setup#profiles');
  render(<OwnerSetup/>);
  await user.click(await screen.findByRole('button', { name: 'New profile' }));
  const name = screen.getByRole('textbox', { name: 'Profile name' });
  await user.clear(name);
  await user.type(name, 'Bandwidth');
  await user.click(screen.getByRole('button', { name: 'Move Newest edition release date up' }));
  await user.click(screen.getByRole('checkbox', { name: 'GraphicAudio' }));
  await user.click(screen.getByRole('checkbox', { name: 'Prefer instant playback' }));
  await user.selectOptions(screen.getByRole('combobox', { name: 'Active profile' }), screen.getAllByRole('option', { name: 'Bandwidth' })[0]);
  await user.click(screen.getByRole('button', { name: 'Save quality profiles' }));
  expect(await screen.findByText('Quality profiles saved.')).toBeInTheDocument();
  expect(profiles.profiles.find(({ id }) => id === profiles.activeProfileId)).toMatchObject({
    name: 'Bandwidth',
    preferInstantPlayback: false,
    rules: [
      { id: 'newest', enabled: true },
      { id: 'graphicAudio', enabled: false },
      { id: 'bitrate', enabled: true },
      { id: 'm4b', enabled: true },
    ],
  });
});

it('describes Hardcover audiobook search and lets the owner enable it with a secret token', async () => {
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    switch (input) {
      case '/api/version':
        return Response.json({ version: '0.1.0' });
      case '/api/owner/session':
        return new Response(null, { status: 204 });
      case '/api/owner/configuration':
        return Response.json({
          settings: { hardcoverEnabled: init?.method === 'PATCH' ? 'true' : 'false' },
          secretsConfigured: { hardcoverToken: init?.method === 'PATCH' },
          diagnostic: null,
        });
      default:
        throw new Error('Unexpected request');
    }
  });

  window.history.replaceState(null, '', '/setup#sources');
  render(<OwnerSetup/>);
  const user = userEvent.setup();
  await user.click(await screen.findByRole('button', { name: /^Hardcover/ }));
  const capability = await screen.findByText(/Adds editions with verified audiobook format to search/);
  expect(capability).toHaveTextContent('imports require a configured acquisition service');
  const token = screen.getByLabelText('Hardcover API token');
  expect(token).toHaveAttribute('type', 'password');
  await user.type(token, 'fixture-token');
  await user.click(screen.getByRole('checkbox', { name: 'Enable audiobook search' }));
  await user.click(screen.getByRole('button', { name: 'Save Hardcover settings' }));
  expect(await screen.findByText('Hardcover search enabled.')).toBeInTheDocument();
  expect(fetch).toHaveBeenCalledWith('/api/owner/configuration', expect.objectContaining({
    method: 'PATCH',
    body: JSON.stringify({ hardcoverEnabled: 'true', hardcoverToken: 'fixture-token' }),
  }));
  expect(token).toHaveValue('');
  expect(token).toHaveAttribute('placeholder', 'Token saved');
});

it('explains the discovery requirement beside the secret Google Books API key', async () => {
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    switch (input) {
      case '/api/version':
        return Response.json({ version: '0.1.0' });
      case '/api/owner/session':
        return new Response(null, { status: 204 });
      case '/api/owner/configuration':
        return Response.json({
          settings: {},
          secretsConfigured: { googleBooksApiKey: init?.method === 'PATCH' },
          diagnostic: null,
        });
      default:
        throw new Error('Unexpected request');
    }
  });

  window.history.replaceState(null, '', '/setup#sources');
  render(<OwnerSetup/>);
  const user = userEvent.setup();
  await userEvent.click(await screen.findByRole('button', { name: /^Google Books/ }));
  const key = await screen.findByLabelText('Google Books API key');
  expect(key).toHaveAccessibleDescription(/Audiobook discovery requires another source/);
  expect(key).toHaveAttribute('type', 'password');
  await user.type(key, 'fixture-key');
  await user.click(screen.getByRole('button', { name: 'Save Google Books API key' }));
  expect(await screen.findByText('Google Books API key saved.')).toBeInTheDocument();
  expect(fetch).toHaveBeenCalledWith('/api/owner/configuration', expect.objectContaining({
    method: 'PATCH',
    body: JSON.stringify({ googleBooksApiKey: 'fixture-key' }),
  }));
  expect(key).toHaveValue('');
  expect(key).toHaveAttribute('placeholder', 'Key saved');
});

it('lets the owner compare titles and combine or separate recordings', async () => {
  const first = { keys: ['first'], edition: { title: 'North River', narrators: ['Alex'], libraryItemId: 'copy', asins: [] } };
  const second = { keys: ['second'], edition: { title: 'Northern River', narrators: ['Pat'], libraryItemId: null, asins: ['B000RIVER1'] } };
  const a = { id: 'a', title: 'North River', authors: ['Writer'], recordings: [first] };
  const b = { id: 'b', title: 'Northern River', authors: ['Writer'], recordings: [second] };
  let combined = false;
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    switch (input) {
      case '/api/version':
        return Response.json({ version: '0.1.0' });
      case '/api/owner/session':
        return new Response(null, { status: 204 });
      case '/api/owner/configuration':
        return Response.json({ settings: {}, secretsConfigured: {}, diagnostic: null });
      case '/api/owner/grouping?q=North+River&compare=Northern+River':
        return Response.json({ libraryAvailable: true, items: combined ? [{ ...a, recordings: [first, second] }] : [a, b] });
      case '/api/owner/grouping':
        combined = JSON.parse(String(init?.body)).operation === 'combine';
        return Response.json({ ok: true });
      default:
        throw new Error('Unexpected request');
    }
  });

  const user = userEvent.setup();
  window.history.replaceState(null, '', '/setup#grouping');
  render(<OwnerSetup/>);
  await user.type(await screen.findByRole('textbox', { name: 'Book title' }), 'North River');
  await user.type(screen.getByRole('textbox', { name: 'Compare with another title' }), 'Northern River');
  await user.click(screen.getByRole('button', { name: 'Search books' }));
  await user.click(await screen.findByRole('checkbox', { name: 'Select North River by Writer' }));
  await user.click(screen.getByRole('checkbox', { name: 'Select Northern River by Writer' }));
  await user.click(screen.getByRole('button', { name: 'Combine books' }));
  expect(await screen.findByText('Books combined.')).toBeInTheDocument();
  expect(fetch).toHaveBeenCalledWith('/api/owner/grouping', expect.objectContaining({
    body: JSON.stringify({ operation: 'combine', left: ['first'], right: ['second'] }),
  }));
  await user.click(screen.getByRole('button', { name: 'Choose recordings to separate for North River by Writer' }));
  await user.click(screen.getByRole('checkbox', { name: /Northern River · Pat/ }));
  await user.click(screen.getByRole('button', { name: 'Separate books' }));
  expect(await screen.findByText('Books separated.')).toBeInTheDocument();
  expect(fetch).toHaveBeenCalledWith('/api/owner/grouping', expect.objectContaining({
    body: JSON.stringify({ operation: 'separate', left: ['second'], right: ['first'] }),
  }));
});

it('recovers an ebook for the selected listener and clears the private download link', async () => {
  const book = {
    title: 'The Time Machine', bookId: 'time-machine', asin: '1234567890', authors: ['H. G. Wells'],
    status: 'needs-review', updatedAt: 1800,
  };
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    if (input === '/api/owner/session') return new Response(null, { status: 204 });
    if (input === '/api/version') return Response.json({ version: 'test' });
    if (input === '/api/owner/configuration') return Response.json({ ready: true, settings: {}, secretsConfigured: {} });
    if (input === '/api/owner/ebooks') return Response.json({
      items: [{ ...book, userId: 'lee' }, { ...book, userId: 'jo', status: 'unavailable' }],
    });
    if (input === '/api/owner/ebooks/import') return Response.json({ format: 'epub' });
    throw new Error('Unexpected request');
  });
  const user = userEvent.setup();
  window.history.replaceState(null, '', '/setup#ebooks');
  render(<OwnerSetup />);
  const choice = await screen.findByRole('combobox', { name: 'Ebook request' });
  await user.selectOptions(choice, screen.getByRole('option', { name: /The Time Machine.*jo/ }));
  expect(screen.getByText(/No matching ebook found/)).toBeVisible();
  const url = 'https://books.example/novel.epub?key=private';
  await user.click(screen.getByLabelText('Download URL'));
  await user.paste(url);
  await user.click(screen.getByRole('button', { name: 'Import ebook' }));
  expect(await screen.findByText(/EPUB.*The Time Machine.*jo/)).toBeVisible();
  expect(fetch).toHaveBeenCalledWith('/api/owner/ebooks/import', expect.objectContaining({
    method: 'POST', body: JSON.stringify({ userId: 'jo', bookId: book.bookId, updatedAt: book.updatedAt, url }),
  }));
  expect(screen.queryByDisplayValue(url)).not.toBeInTheDocument();
  expect(screen.queryByRole('option', { name: /The Time Machine.*jo/ })).not.toBeInTheDocument();
  expect(screen.getByText(/Edition needs review/i)).toBeVisible();
});

it('keeps rejected ebook requests available and lets the owner correct the URL', async () => {
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    if (input === '/api/owner/session') return new Response(null, { status: 204 });
    if (input === '/api/version') return Response.json({ version: 'test' });
    if (input === '/api/owner/configuration') return Response.json({ ready: true, settings: {}, secretsConfigured: {} });
    if (input === '/api/owner/ebooks') return Response.json({ items: [{
      title: 'Persuasion', bookId: 'persuasion', authors: ['Jane Austen'], asin: '9876543210',
      userId: 'lee', status: 'failed', updatedAt: 2700,
    }] });
    if (input === '/api/owner/ebooks/import') {
      return JSON.parse(String(init?.body)).url.endsWith('.pdf')
        ? Response.json({ format: 'pdf' })
        : Response.json({ error: 'This file is not a readable ebook.' }, { status: 422 });
    }
    throw new Error('Unexpected request');
  });
  const user = userEvent.setup();
  window.history.replaceState(null, '', '/setup#ebooks');
  render(<OwnerSetup />);
  const input = await screen.findByLabelText('Download URL');
  const submit = screen.getByRole('button', { name: 'Import ebook' });
  await user.click(input);
  await user.paste('https://lee:password@books.example/novel.pdf');
  await user.click(submit);
  expect(fetch).not.toHaveBeenCalledWith('/api/owner/ebooks/import', expect.anything());
  expect(screen.getByRole('alert')).toHaveTextContent(/without a username or password/);
  await user.clear(input);
  await user.paste('https://books.example/novel');
  await user.click(submit);
  expect(await screen.findByRole('alert')).toHaveTextContent('This file is not a readable ebook.');
  await user.type(input, '.pdf');
  await user.click(submit);
  expect(await screen.findByText(/PDF.*Persuasion.*lee/)).toBeVisible();
  expect(screen.getByText('No ebook imports need attention.')).toBeVisible();
  await user.click(screen.getByRole('link', { name: 'Set up Pushbullet alerts' }));
  expect(await screen.findByLabelText(/Pushbullet access token/)).toBeVisible();
});

it('keeps the provider draft across sections and clears the badge when an edit is reverted', async () => {
  vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
    if (input === '/api/owner/session') return new Response(null, { status: 204 });
    if (input === '/api/owner/configuration') return Response.json({
      settings: { audnexusEnabled: 'true', audnexusUrl: 'https://catalog.example.test/' },
      secretsConfigured: {},
      connections: {
        personalProwlarr: { status: 'connected' },
        qBittorrent: { status: 'unavailable', diagnostic: { message: 'Connection refused' } },
      },
    });
    if (input === '/api/owner/search-sources') return Response.json([]);
    if (input === '/api/owner/reports') return Response.json([]);
    return new Response(null, { status: 503 });
  });
  window.history.replaceState(null, '', '/setup#sources');
  render(<OwnerSetup />);
  const user = userEvent.setup();
  expect(await screen.findByRole('button', { name: /Personal downloaders unavailable/ })).toBeVisible();
  const provider = screen.getByRole('button', { name: /Audnexus Enabled/ });
  await user.click(provider);
  const enabled = screen.getByRole('checkbox', { name: 'Enable Audnexus search' });
  await user.click(enabled);
  expect(provider).toHaveTextContent('Unsaved changes');
  await user.click(screen.getByRole('link', { name: 'Needs review' }));
  await screen.findByText('No open reports.');
  await user.click(screen.getByRole('link', { name: 'Sources' }));
  expect(await screen.findByRole('checkbox', { name: 'Enable Audnexus search' })).not.toBeChecked();
  await user.click(enabled);
  expect(provider).not.toHaveTextContent('Unsaved changes');
});

it('keeps independent review links available during an acquisition outage', async () => {
  vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
    if (input === '/api/owner/session') return new Response(null, { status: 204 });
    if (input === '/api/owner/configuration') return Response.json({ settings: {}, secretsConfigured: {} });
    if (input === '/api/owner/ebooks') return Response.json({ items: [] });
    if (input === '/api/owner/reports') return Response.json([{ id: 3 }]);
    return new Response(null, { status: 503 });
  });
  window.history.replaceState(null, '', '/setup#overview');
  render(<OwnerSetup />);
  expect(await screen.findByText(/Activity is unavailable/)).toBeVisible();
  expect(await screen.findByRole('link', { name: 'Open listener reports 1' })).toHaveAttribute('href', '#reports');
  expect(screen.getByRole('link', { name: 'Unresolved ebook imports All clear' })).toHaveAttribute('href', '#ebooks');
});
