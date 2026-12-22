import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { buildApp } from '../app.js';
import type { AppConfig } from '../config.js';
import { SESSION_COOKIE_NAME, sealSession } from '../lib/cookie.js';

it('creates, updates, and deletes a private book note across server instances', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'audiostream-notes-'));
  const config: AppConfig = {
    port: 0, nodeEnv: 'test', absUrl: 'http://abs.test', absLibraryId: 'lib-1',
    spokarrUrl: 'http://spokarr.test', spokarrAdminUser: 'admin', spokarrAdminPass: 'pass',
    sessionSecret: 'test-secret-0123456789abcdef0123456789abcdef',
    pushbulletApiKey: '', dbPath: join(dir, 'notes.sqlite'),
  };
  const headers = (id: string) => ({ cookie: `${SESSION_COOKIE_NAME}=${sealSession({
    absServer: config.absUrl, absToken: `token-${id}`, user: { id, username: id, type: 'user' },
  }, config.sessionSecret)}` });
  const alice = headers('alice');
  const bob = headers('bob');
  const bookId = 'brandon::mistborn';
  const url = `/api/book-notes?bookId=${encodeURIComponent(bookId)}`;
  let app = await buildApp({ config });

  try {
    expect((await app.inject({ method: 'GET', url })).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url, headers: alice })).json()).toEqual({ note: null });
    const text = '  Bridge Four 🪶\nReread chapter 6  ';
    const saved = await app.inject({ method: 'PUT', url, headers: alice, payload: { text } });
    expect(saved.statusCode).toBe(200);
    expect(saved.json()).toEqual({ note: { bookId, text, updatedAt: expect.any(Number) } });

    await app.close();
    app = await buildApp({ config });
    expect((await app.inject({ method: 'GET', url, headers: alice })).json()).toEqual(saved.json());
    expect((await app.inject({ method: 'GET', url, headers: bob })).json()).toEqual({ note: null });
    expect((await app.inject({ method: 'PUT', url, headers: alice, payload: { text: false } })).statusCode).toBe(400);
    await app.inject({ method: 'PUT', url, headers: alice, payload: { text: 'Updated' } });
    expect((await app.inject({ method: 'GET', url, headers: alice })).json().note.text).toBe('Updated');
    expect((await app.inject({ method: 'DELETE', url, headers: alice })).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url, headers: alice })).json()).toEqual({ note: null });

    const syncNote = async (text: string | null, updatedAt: number) => {
      const response = await app.inject({
        method: 'POST',
        url: '/api/sync',
        headers: alice,
        payload: { bookNotes: [{ bookId, text, updatedAt }] },
      });
      expect(response.statusCode).toBe(200);
      return response.json().bookNotes;
    };
    const originalTime = saved.json().note.updatedAt;
    expect(await syncNote('Stale offline note', originalTime - 1))
      .toEqual([{ bookId, text: null, updatedAt: expect.any(Number) }]);
    const offlineTime = Date.now() + 10;
    expect(await syncNote('Offline edit', offlineTime))
      .toEqual([{ bookId, text: 'Offline edit', updatedAt: offlineTime }]);
    expect(await syncNote(null, offlineTime + 1))
      .toEqual([{ bookId, text: null, updatedAt: offlineTime + 1 }]);
    expect(await syncNote('Offline edit', offlineTime))
      .toEqual([{ bookId, text: null, updatedAt: offlineTime + 1 }]);
    expect((await app.inject({ method: 'GET', url, headers: alice })).json()).toEqual({ note: null });
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
