import { afterEach, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../app.js';
import type { AbsClient } from '../clients/abs.js';
import type { AppConfig } from '../config.js';
import { SESSION_COOKIE_NAME, sealSession } from '../lib/cookie.js';

const config: AppConfig = {
  port: 0,
  nodeEnv: 'test',
  absUrl: 'http://abs.test',
  absLibraryId: 'library',
  spokarrUrl: '',
  spokarrAdminUser: '',
  spokarrAdminPass: '',
  sessionSecret: 'test-secret-0123456789abcdef0123456789abcdef',
  pushbulletApiKey: '',
  dbPath: ':memory:',
};

const headers = { cookie: `${SESSION_COOKIE_NAME}=${sealSession({
  absToken: 'listener-token',
  user: { id: 'owner', username: 'alice', type: 'admin' },
}, config.sessionSecret)}` };

const query = '/api/search?q=Pride%20and%20Prejudice';

function project(id: string, title: string, readers: string[]) {
  return {
    id, title, language: 'English', num_sections: '1', totaltimesecs: 47204,
    url_librivox: `https://librivox.org/project-${id}/`,
    authors: [{ id: '155', first_name: 'Jane', last_name: 'Austen' }],
    sections: [{
      id: `1${id}`, section_number: '0',
      listen_url: `https://archive.org/download/project-${id}/chapter.mp3`,
      readers: readers.map((display_name) => ({ display_name })),
    }],
  };
}

let app: FastifyInstance | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
  vi.unstubAllGlobals();
});

it('finds separate performances by title alone and retains the selected project in Saved', async () => {
  const upstream = vi.fn(async (input: string | URL) => {
    const url = new URL(input);
    expect(url.origin + url.pathname).toBe('https://librivox.org/api/feed/audiobooks');
    expect(url.searchParams.get('title')).toBe('^Pride and Prejudice');
    expect(url.searchParams.get('extended')).toBe('1');
    expect(url.searchParams.get('format')).toBe('json');
    return Response.json({ books: [
      project('253', 'Pride and Prejudice', ['Chris Goringe', 'Another Reader']),
      project('254', 'Pride and Prejudice (version 2)', ['Annie Coleman Rothenberg']),
      { ...project('22765', 'Pride and Prejudice', []), url_librivox: '', sections: [] },
      { ...project('42', 'Pride and Prejudice (version 42)', ['Fixture Reader']), num_sections: '2' },
      project('6415', 'Pride and Prejudice: A Play', ['Elizabeth Klett']),
    ] });
  });
  vi.stubGlobal('fetch', upstream);
  app = await buildApp({
    config,
    abs: {
      sessionIsAdmin: async () => true,
      searchLibrary: async () => [],
    } as unknown as AbsClient,
  });

  expect((await app.inject({ url: query, headers })).json().items).toEqual([]);
  expect(upstream).not.toHaveBeenCalled();
  const enabled = await app.inject({
    method: 'PATCH', url: '/api/owner/configuration', headers, payload: { librivoxEnabled: 'true' },
  });
  expect(enabled.statusCode).toBe(200);
  expect((await app.inject({ url: `${query}&scope=library`, headers })).json().items).toEqual([]);
  expect(upstream).not.toHaveBeenCalled();

  const search = await app.inject({ url: query, headers });
  expect(search.statusCode).toBe(200);
  const { items } = search.json();
  expect(items).toHaveLength(2);
  const book = items.find((item: { title: string }) => item.title === 'Pride and Prejudice');
  expect(book.authors).toEqual(['Jane Austen']);
  expect(book.editions).toHaveLength(2);
  expect(book.editions).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: 'librivox::253', narrators: ['Chris Goringe', 'Another Reader'] }),
    expect.objectContaining({
      id: 'librivox::254', title: 'Pride and Prejudice (version 2)',
      narrators: ['Annie Coleman Rothenberg'], asins: [],
      sources: [expect.objectContaining({ provider: 'librivox', recordingId: '254' })],
    }),
  ]));
  expect(upstream).toHaveBeenCalledTimes(1);
  expect((await app.inject({ url: query, headers })).json()).toEqual(search.json());
  expect(upstream).toHaveBeenCalledTimes(1);

  const selected = book.editions.find((edition: { id: string }) => edition.id === 'librivox::254');
  const saved = await app.inject({
    method: 'POST', url: '/api/saved', headers, payload: { book: { ...book, defaultEdition: selected } },
  });
  expect(saved.statusCode).toBe(200);
  expect((await app.inject({ url: '/api/saved', headers })).json().items[0].book.defaultEdition).toEqual(selected);
});
