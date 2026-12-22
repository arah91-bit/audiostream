import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../app.js';
import type { AppConfig } from '../config.js';
import { openDatabase } from '../db/sqlite.js';
import { SESSION_COOKIE_NAME, sealSession } from '../lib/cookie.js';

function makeTestConfig(): AppConfig {
  return {
    port: 0,
    nodeEnv: 'test',
    absUrl: 'http://abs.test',
    absLibraryId: 'lib-1',
    spokarrUrl: 'http://spokarr.test',
    spokarrAdminUser: 'admin',
    spokarrAdminPass: 'pass',
    sessionSecret: 'test-secret-0123456789abcdef0123456789abcdef',
    pushbulletApiKey: '',
    dbPath: ':memory:',
  };
}

function authCookie(config: AppConfig, userId: string, username = 'alice'): string {
  const sealed = sealSession(
    {
      absServer: config.absUrl, absToken: `token-${userId}`,
      user: { id: userId, username, type: 'user' },
    },
    config.sessionSecret
  );
  return `${SESSION_COOKIE_NAME}=${sealed}`;
}

describe('series character glossary routes (SQLite + app.inject)', () => {
  const apps: FastifyInstance[] = [];

  afterEach(async () => {
    while (apps.length > 0) {
      await apps.pop()?.close();
    }
  });

  it('creates, lists by series, updates, deletes, and isolates character notes per user', async () => {
    const config = makeTestConfig();
    const app = await buildApp({ config, db: openDatabase(':memory:') });
    apps.push(app);

    const unauth = await app.inject({ method: 'GET', url: '/api/series-notes' });
    expect(unauth.statusCode).toBe(401);

    const aliceHeaders = { cookie: authCookie(config, 'alice-id', 'alice') };
    const bobHeaders = { cookie: authCookie(config, 'bob-id', 'bob') };

    const create1 = await app.inject({
      method: 'POST',
      url: '/api/series-notes',
      headers: aliceHeaders,
      payload: {
        seriesName: 'The Stormlight Archive',
        name: 'Kaladin Stormblessed',
        role: 'Bridge Four',
        notes: 'Windrunner bonded to Sylphrena.',
      },
    });
    expect(create1.statusCode).toBe(201);
    const kaladin = create1.json().note;
    expect(kaladin).toMatchObject({
      seriesKey: 'the stormlight archive',
      seriesName: 'The Stormlight Archive',
      name: 'Kaladin Stormblessed',
      role: 'Bridge Four',
      notes: 'Windrunner bonded to Sylphrena.',
    });

    await app.inject({
      method: 'POST',
      url: '/api/series-notes',
      headers: aliceHeaders,
      payload: {
        seriesName: 'Mistborn',
        name: 'Kelsier',
        notes: 'Survivor of Hathsin.',
      },
    });

    // Filter by series (case-insensitive)
    const filtered = await app.inject({
      method: 'GET',
      url: '/api/series-notes?series=the%20stormlight%20archive',
      headers: aliceHeaders,
    });
    expect(filtered.statusCode).toBe(200);
    expect(filtered.json().notes).toHaveLength(1);
    expect(filtered.json().notes[0].name).toBe('Kaladin Stormblessed');

    // List all
    const all = await app.inject({ method: 'GET', url: '/api/series-notes', headers: aliceHeaders });
    expect(all.statusCode).toBe(200);
    expect(all.json().notes).toHaveLength(2);

    // Bob sees none and cannot update/delete Alice's note
    const bobList = await app.inject({ method: 'GET', url: '/api/series-notes', headers: bobHeaders });
    expect(bobList.json().notes).toEqual([]);

    const bobUpdate = await app.inject({
      method: 'PUT',
      url: `/api/series-notes/${encodeURIComponent(kaladin.id)}`,
      headers: bobHeaders,
      payload: { notes: 'Hijacked' },
    });
    expect(bobUpdate.statusCode).toBe(404);

    // Alice updates Kaladin
    const updated = await app.inject({
      method: 'PUT',
      url: `/api/series-notes/${encodeURIComponent(kaladin.id)}`,
      headers: aliceHeaders,
      payload: { role: 'Knight Radiant', notes: 'Spoke the Fourth Ideal.' },
    });
    expect(updated.statusCode).toBe(200);
    expect(updated.json().note).toMatchObject({
      id: kaladin.id,
      name: 'Kaladin Stormblessed',
      role: 'Knight Radiant',
      notes: 'Spoke the Fourth Ideal.',
    });

    // Alice deletes Kaladin
    const deleted = await app.inject({
      method: 'DELETE',
      url: `/api/series-notes/${encodeURIComponent(kaladin.id)}`,
      headers: aliceHeaders,
    });
    expect(deleted.statusCode).toBe(200);
    expect(deleted.json()).toEqual({ ok: true });

    const remaining = await app.inject({
      method: 'GET',
      url: '/api/series-notes?series=The%20Stormlight%20Archive',
      headers: aliceHeaders,
    });
    expect(remaining.json().notes).toEqual([]);
  });

  it('rejects invalid series character note payloads with 400', async () => {
    const config = makeTestConfig();
    const app = await buildApp({ config, db: openDatabase(':memory:') });
    apps.push(app);
    const headers = { cookie: authCookie(config, 'alice-id') };

    const missingSeries = await app.inject({
      method: 'POST',
      url: '/api/series-notes',
      headers,
      payload: { seriesName: '  ', name: 'Kaladin', notes: 'Hero' },
    });
    expect(missingSeries.statusCode).toBe(400);

    const missingName = await app.inject({
      method: 'POST',
      url: '/api/series-notes',
      headers,
      payload: { seriesName: 'Stormlight', name: '', notes: 'Hero' },
    });
    expect(missingName.statusCode).toBe(400);
  });
});
