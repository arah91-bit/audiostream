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
      case '/api/owner/ebooks':
        return Response.json({ items: [] });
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

it('explains optional local AI and saves the Ollama URL separately from the sync preference', async () => {
  const settings = {
    passageSyncMode: 'coarse',
    ollamaUrl: '',
    ollamaModel: 'qwen3:4b-instruct',
    speechUrl: '',
    speechProvider: 'speaches',
    speechModel: 'Systran/faster-whisper-small',
  };
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    if (input === '/api/owner/session') return new Response(null, { status: 204 });
    if (input === '/api/owner/ebooks') return Response.json({ items: [] });
    if (input === '/api/version') return Response.json({ version: 'test' });
    if (input !== '/api/owner/configuration') throw new Error('Unexpected request');
    if (init?.method === 'PATCH') Object.assign(settings, JSON.parse(String(init.body)));
    return Response.json({
      ready: true, settings, secretsConfigured: {}, diagnostic: null,
      connections: { ollama: { status: settings.ollamaUrl ? 'connected' : 'unconfigured' } },
    });
  });
  const user = userEvent.setup();
  render(<OwnerSetup />);
  expect(await screen.findByRole('heading', { name: 'Passage sync' })).toBeVisible();
  expect(screen.getByRole('link', { name: /step-by-step setup guide/i })).toHaveAttribute('href',
    'https://github.com/arah91-bit/audiostream/wiki/Connect-local-speech-and-Ollama');
  expect(screen.getByRole('button', { name: 'Continue to player' })).toBeEnabled();

  await user.type(screen.getByLabelText('Ollama server URL'), 'http://ollama:11434');
  await user.click(screen.getByRole('button', { name: 'Save Ollama connection' }));
  expect(await screen.findByText('Ollama model found.')).toBeVisible();
  expect(fetch).toHaveBeenCalledWith('/api/owner/configuration', expect.objectContaining({
    method: 'PATCH', body: JSON.stringify({ ollamaUrl: 'http://ollama:11434' }),
  }));
  await user.selectOptions(screen.getByLabelText('Preferred sync mode'), 'fine');
  await user.click(screen.getByRole('button', { name: 'Save sync preference' }));
  expect(fetch).toHaveBeenCalledWith('/api/owner/configuration', expect.objectContaining({
    method: 'PATCH', body: JSON.stringify({ passageSyncMode: 'fine' }),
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
