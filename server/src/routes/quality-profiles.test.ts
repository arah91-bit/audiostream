import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { buildApp } from '../app.js';
import type { AbsClient } from '../clients/abs.js';
import type { SpokarrBook, SpokarrClient } from '../clients/spokarr.js';
import type { AppConfig } from '../config.js';
import { SESSION_COOKIE_NAME, sealSession } from '../lib/cookie.js';

const config: AppConfig = {
  port: 0, nodeEnv: 'test', absUrl: 'http://abs.test', absLibraryId: 'test',
  spokarrUrl: '', spokarrAdminUser: '', spokarrAdminPass: '',
  sessionSecret: 'persistent-secret-0123456789abcdef', pushbulletApiKey: '', dbPath: ':memory:',
};

function headers(type: string) {
  const session = sealSession({
    absServer: config.absUrl, absToken: 'listener-token',
    user: { id: type, type, username: type },
  }, config.sessionSecret);
  return { cookie: `${SESSION_COOKIE_NAME}=${session}` };
}

it('applies the installation profile in strict rule order and lets only admins change it', async () => {
  const title = 'Listening Test';
  const catalog: SpokarrBook[] = [
    { asin: 'B000000001', title, publisher: 'GraphicAudio', release: '2000-01-01', bitrateKbps: 64, audioFormat: 'mp3' },
    { asin: 'B000000002', title, release: '2022-01-01', bitrateKbps: 256, audioFormat: 'm4b' },
    { asin: 'B000000003', title, release: '2023-01-01', bitrateKbps: 64, audioFormat: 'm4b' },
    { asin: 'B000000004', title, release: '2023-01-01', bitrateKbps: 128, audioFormat: 'mp3' },
    { asin: 'B000000005', title, release: '2023-01-01', bitrateKbps: 64, audioFormat: 'mp3' },
  ].map((recording) => ({ ...recording, authors: ['An Author'] }));
  const abs = {
    searchLibrary: vi.fn().mockResolvedValue([{ id: 'library-copy', media: { metadata: { title, authorName: 'An Author' } } }]),
    sessionIsAdmin: vi.fn().mockResolvedValue(true),
  } as unknown as AbsClient;
  const spokarr = { search: vi.fn().mockResolvedValue(catalog) } as unknown as SpokarrClient;
  const directory = await mkdtemp(join(tmpdir(), 'audiostream-quality-profiles-'));
  const installation = { ...config, dbPath: join(directory, 'audiostream.db') };
  let app = await buildApp({ abs, spokarr, config: installation });
  const url = '/api/owner/quality-profiles';
  const search = async () => (await app.inject({
    url: '/api/search', query: { q: title }, headers: headers('user'),
  })).json().items[0];
  try {
    expect((await app.inject({ url, headers: headers('user') })).statusCode).toBe(401);
    const current = (await app.inject({ url, headers: headers('admin') })).json();
    expect(current.profiles[0].preferInstantPlayback).toBe(true);
    expect((await search()).defaultEdition.libraryItemId).toBe('library-copy');
    expect((await search()).editions.slice(1).map(({ primaryAsin }: { primaryAsin: string }) => primaryAsin))
      .toEqual(['B000000001', 'B000000004', 'B000000003', 'B000000005', 'B000000002']);

    const profile = {
      ...current.profiles[0],
      id: 'bandwidth',
      name: 'Bandwidth',
      preferInstantPlayback: false,
      rules: [
        { id: 'bitrate', enabled: true },
        { id: 'm4b', enabled: true },
        { id: 'newest', enabled: true },
        { id: 'graphicAudio', enabled: false },
      ],
    };
    const payload = { activeProfileId: profile.id, profiles: [current.profiles[0], profile] };
    expect((await app.inject({ method: 'PUT', url, headers: headers('user'), payload })).statusCode).toBe(401);
    expect((await app.inject({ method: 'PUT', url, headers: headers('admin'), payload })).json()).toEqual(payload);
    expect((await search()).defaultEdition.primaryAsin).toBe('B000000002');

    await app.close();
    app = await buildApp({ abs, spokarr, config: installation });
    expect((await app.inject({ url, headers: headers('admin') })).json()).toEqual(payload);
    expect((await search()).defaultEdition.primaryAsin).toBe('B000000002');
  } finally {
    await app.close();
    await rm(directory, { recursive: true, force: true });
  }
});

it.each([
  ['B000000001'],
  ['B000000001', 'B000000003'],
].map((asins) => ({ asins })))('keeps an explicit multipart selection with parts $asins and identifies the missing part', async ({ asins }) => {
  const title = 'Listening Test';
  const catalog: SpokarrBook[] = [
    { asin: 'B000000001', title: title + ' (1 of 3)', publisher: 'GraphicAudio' },
    { asin: 'B000000003', title: title + ' (3 of 3)', publisher: 'GraphicAudio' },
    { asin: 'B000000004', title },
  ].filter((recording) => recording.asin === 'B000000004' || asins.includes(recording.asin))
    .map((recording) => ({ ...recording, authors: ['An Author'] }));
  const abs = { searchLibrary: vi.fn().mockResolvedValue([]) } as unknown as AbsClient;
  const submit = vi.fn();
  const spokarr = {
    search: vi.fn().mockResolvedValue(catalog),
    getBook: vi.fn(async (asin: string) => catalog.find((recording) => recording.asin === asin)),
    createAndApproveRequest: submit,
  } as unknown as SpokarrClient;
  const app = await buildApp({ abs, spokarr, config });
  try {
    const { items: [book] } = (await app.inject({
      url: '/api/search', query: { q: title }, headers: headers('user'),
    })).json();
    expect(book.defaultEdition.primaryAsin).toBe('B000000004');
    const explicit = book.editions.find(({ primaryAsin }: { primaryAsin: string }) => primaryAsin === 'B000000001');
    const start = await app.inject({
      method: 'POST', url: '/api/jobs/grab', headers: headers('user'), payload: { title, asins: explicit.asins, book },
    });
    expect(start.statusCode).toBe(200);
    await vi.waitFor(async () => {
      const result = await app.inject({ url: `/api/jobs/${start.json().job.id}`, headers: headers('user') });
      expect(result.json().job).toMatchObject({
        asins,
        status: 'failed',
        message: expect.stringContaining('missing Part 2 of 3'),
      });
    });
    expect(submit).not.toHaveBeenCalled();
  } finally {
    await app.close();
  }
});

it('accepts free-text listener feedback, keeps the report admin-only and resolves it', async () => {
  const abs = {sessionIsAdmin:vi.fn().mockResolvedValue(true)} as unknown as AbsClient;
  const app = await buildApp({abs,config});
  const url='/api/owner/reports';
  try {
    expect((await app.inject({url,headers:headers('user')})).statusCode).toBe(401);
    const payload = {title:'Test title',recording:'recording-A',position:123,message:'A chapter repeats.'};
    expect((await app.inject({method:'POST',url:'/api/reports',headers:headers('user'),payload})).statusCode).toBe(201);
    const [report] = (await app.inject({url,headers:headers('admin')})).json();
    expect(report).toMatchObject(payload);
    expect(report.version).toBeTruthy();
    expect((await app.inject({url:url+'/'+report.id,method:'PATCH',headers:headers('admin')})).statusCode).toBe(200);
    expect((await app.inject({url,headers:headers('admin')})).json()).toEqual([]);
  } finally { await app.close(); }
});

it('uses the explicit release language even when an author surname is a language', async () => {
  const { releaseLanguageAllowed } = await import('../services/quality-ranking.js');
  const profile = { id: 'english', name: 'English', preferInstantPlayback: true, rules: [], languageRanks: { en: 1 } };
  const label = 'The Witch Elm by Tana French';
  expect(releaseLanguageAllowed(profile, label + ' [ENG / MP3]', 'The Witch Elm', 'English')).toBe(true);
  expect(releaseLanguageAllowed(profile, label + ' [FRA / MP3]', 'The Witch Elm', 'English')).toBe(false);
});
