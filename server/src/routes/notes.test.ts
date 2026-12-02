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
    absToken: `token-${id}`, user: { id, username: id, type: 'user' },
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
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
