import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../app.js';
import type { AppConfig } from '../config.js';
import { SESSION_COOKIE_NAME, sealSession } from '../lib/cookie.js';
import { openDatabase } from '../db/sqlite.js';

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
      absToken: `token-${userId}`,
      absServer: config.absUrl,
      user: { id: userId, username, type: 'user' },
    },
    config.sessionSecret
  );
  return `${SESSION_COOKIE_NAME}=${sealed}`;
}

describe('preferences routes (SQLite + app.inject)', () => {
  const apps: FastifyInstance[] = [];

  afterEach(async () => {
    while (apps.length > 0) {
      const app = apps.pop();
      await app?.close();
    }
  });

  it('rejects unauthenticated requests and returns default preferences for authenticated users', async () => {
    const config = makeTestConfig();
    const db = openDatabase(':memory:');
    const app = await buildApp({ config, db });
    apps.push(app);

    const unauth = await app.inject({
      method: 'GET',
      url: '/api/preferences',
    });
    expect(unauth.statusCode).toBe(401);

    const res = await app.inject({
      method: 'GET',
      url: '/api/preferences',
      headers: { cookie: authCookie(config, 'user-1') },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      preferences: {
        theme: 'dark',
        defaultSpeed: 1,
        skipForwardSeconds: 30,
        skipBackSeconds: 15,
        autoFinishNearEnd: true,
        autoDownloadNextOnWifi: false,
        autoRemoveFinishedDownload: false,
        adjustRemainingTimeForSpeed: true,
        updatedAt: 0,
      },
    });
  });

  it.each(['light', 'system'])('persists a %s theme across partial updates for the same user', async (theme) => {
    const config = makeTestConfig();
    const db = openDatabase(':memory:');
    const app = await buildApp({ config, db });
    apps.push(app);

    const aliceCookie = authCookie(config, 'alice-id', 'alice');
    const bobCookie = authCookie(config, 'bob-id', 'bob');

    const putTheme = await app.inject({
      method: 'PUT',
      url: '/api/preferences',
      headers: { cookie: aliceCookie },
      payload: {
        theme,
        defaultSpeed: 1.5,
        autoFinishNearEnd: false,
        adjustRemainingTimeForSpeed: false,
      },
    });
    expect(putTheme.statusCode).toBe(200);
    const body1 = putTheme.json();
    expect(body1.preferences.theme).toBe(theme);
    expect(body1.preferences.defaultSpeed).toBe(1.5);
    expect(body1.preferences.skipForwardSeconds).toBe(30);
    expect(body1.preferences.skipBackSeconds).toBe(15);
    expect(body1.preferences.updatedAt).toBeGreaterThan(0);

    const putSkips = await app.inject({
      method: 'PUT',
      url: '/api/preferences',
      headers: { cookie: aliceCookie },
      payload: { skipForwardSeconds: 45, skipBackSeconds: 10 },
    });
    expect(putSkips.statusCode).toBe(200);
    expect(putSkips.json().preferences).toMatchObject({
      theme,
      defaultSpeed: 1.5,
      skipForwardSeconds: 45,
      skipBackSeconds: 10,
      autoFinishNearEnd: false,
      adjustRemainingTimeForSpeed: false,
    });

    // Alice's GET reflects persisted values
    const aliceGet = await app.inject({
      method: 'GET',
      url: '/api/preferences',
      headers: { cookie: aliceCookie },
    });
    expect(aliceGet.statusCode).toBe(200);
    expect(aliceGet.json().preferences).toMatchObject({
      theme,
      defaultSpeed: 1.5,
      skipForwardSeconds: 45,
      skipBackSeconds: 10,
      autoFinishNearEnd: false,
      adjustRemainingTimeForSpeed: false,
    });

    // Bob still has default preferences
    const bobGet = await app.inject({
      method: 'GET',
      url: '/api/preferences',
      headers: { cookie: bobCookie },
    });
    expect(bobGet.statusCode).toBe(200);
    expect(bobGet.json().preferences).toEqual({
      theme: 'dark',
      defaultSpeed: 1,
      skipForwardSeconds: 30,
      skipBackSeconds: 15,
      autoFinishNearEnd: true,
      autoDownloadNextOnWifi: false,
      autoRemoveFinishedDownload: false,
      adjustRemainingTimeForSpeed: true,
      updatedAt: 0,
    });
  });

  it('keeps existing preferences and enables auto-finish when upgrading a legacy database', async () => {
    const config = makeTestConfig();
    const directory = mkdtempSync(join(tmpdir(), 'audiostream-preferences-'));
    const dbPath = join(directory, 'db.sqlite');
    const oldDatabase = new DatabaseSync(dbPath);
    oldDatabase.exec(`
      CREATE TABLE user_preferences (
        user_id TEXT PRIMARY KEY,
        theme TEXT NOT NULL,
        default_speed REAL NOT NULL,
        skip_forward_seconds INTEGER NOT NULL,
        skip_back_seconds INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      INSERT INTO user_preferences VALUES ('user-1', 'light', 1.5, 45, 10, 1000);
    `);
    oldDatabase.close();

    const db = openDatabase(dbPath);
    const app = await buildApp({ config, db });
    try {
      const res = await app.inject({
        method: 'GET',
        url: '/api/preferences',
        headers: { cookie: authCookie(config, 'user-1') },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({
        preferences: {
          theme: 'light',
          defaultSpeed: 1.5,
          skipForwardSeconds: 45,
          skipBackSeconds: 10,
          autoFinishNearEnd: true,
          autoDownloadNextOnWifi: false,
          autoRemoveFinishedDownload: false,
          adjustRemainingTimeForSpeed: true,
          updatedAt: 1000,
        },
      });
    } finally {
      await app.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('validates and syncs sleep timer settings and preserves them through unrelated updates', async () => {
    const config = makeTestConfig();
    const db = openDatabase(':memory:');
    const app = await buildApp({ config, db });
    apps.push(app);
    const headers = { cookie: authCookie(config, 'user-1') };
    const sleepTimer = {
      presetsMinutes: [5, 25, 50],
      rewindSeconds: 45,
      shakeToReset: true,
      bedtime: { start: '22:00', end: '06:00', durationMinutes: 25 },
    };

    const saved = await app.inject({
      method: 'PUT', url: '/api/preferences', headers, payload: { sleepTimer },
    });
    expect(saved.statusCode).toBe(200);
    expect(saved.json().preferences.sleepTimer).toEqual(sleepTimer);
    const invalid = await app.inject({
      method: 'PUT', url: '/api/preferences', headers,
      payload: { sleepTimer: { ...sleepTimer, bedtime: { ...sleepTimer.bedtime, start: '24:00' } } },
    });
    expect(invalid.statusCode).toBe(400);

    const updated = await app.inject({
      method: 'PUT', url: '/api/preferences', headers, payload: { defaultSpeed: 1.5 },
    });
    expect(updated.json().preferences.sleepTimer).toEqual(sleepTimer);

    const changed = { ...sleepTimer, rewindSeconds: 0, bedtime: null };
    const synced = await app.inject({
      method: 'POST', url: '/api/sync', headers,
      payload: { preferences: {
        ...updated.json().preferences,
        sleepTimer: changed,
        updatedAt: updated.json().preferences.updatedAt + 1,
      } },
    });
    expect(synced.json().preferences.sleepTimer).toEqual(changed);
    const retrieved = await app.inject({ method: 'GET', url: '/api/preferences', headers });
    expect(retrieved.json().preferences.sleepTimer).toEqual(changed);
  });

  it('persists global audio processing and per-book overrides through partial updates and offline sync', async () => {
    const config = makeTestConfig();
    const app = await buildApp({ config, db: openDatabase(':memory:') });
    apps.push(app);
    const headers = { cookie: authCookie(config, 'user-1') };
    const defaults = { volumeBoost: true, loudnessLeveling: true, voiceEq: 'voice-clarity' };
    const audioProcessing = {
      defaults,
      overrides: { 'item-1': { volumeBoost: false, loudnessLeveling: false, voiceEq: 'off' } },
    };

    const saved = await app.inject({
      method: 'PUT', url: '/api/preferences', headers, payload: { audioProcessing },
    });
    expect(saved.statusCode).toBe(200);
    expect(saved.json().preferences.audioProcessing).toEqual(audioProcessing);

    const invalid = await app.inject({
      method: 'PUT', url: '/api/preferences', headers,
      payload: { audioProcessing: { ...audioProcessing, defaults: { ...defaults, voiceEq: 'unknown' } } },
    });
    expect(invalid.statusCode).toBe(400);

    const updated = await app.inject({
      method: 'PUT', url: '/api/preferences', headers, payload: { defaultSpeed: 1.5 },
    });
    expect(updated.json().preferences.audioProcessing).toEqual(audioProcessing);

    const withoutOverride = { defaults, overrides: {} };
    const synced = await app.inject({
      method: 'POST', url: '/api/sync', headers,
      payload: { preferences: {
        ...updated.json().preferences,
        audioProcessing: withoutOverride,
        updatedAt: updated.json().preferences.updatedAt + 1,
      } },
    });
    expect(synced.json().preferences.audioProcessing).toEqual(withoutOverride);

    const retrieved = await app.inject({ method: 'GET', url: '/api/preferences', headers });
    expect(retrieved.json().preferences.audioProcessing).toEqual(withoutOverride);

    const otherUser = await app.inject({
      method: 'GET', url: '/api/preferences', headers: { cookie: authCookie(config, 'user-2') },
    });
    expect(otherUser.json().preferences.audioProcessing).toBeUndefined();
  });

  it('validates, persists, and syncs customizable Now Playing toolbar shortcuts', async () => {
    const config = makeTestConfig();
    const app = await buildApp({ config, db: openDatabase(':memory:') });
    apps.push(app);
    const headers = { cookie: authCookie(config, 'user-1') };

    const toolbar = ['sleep', 'speed', 'bookmarks', 'characters'];
    const saved = await app.inject({
      method: 'PUT',
      url: '/api/preferences',
      headers,
      payload: { playerToolbarActions: toolbar },
    });
    expect(saved.statusCode).toBe(200);
    expect(saved.json().preferences.playerToolbarActions).toEqual(toolbar);

    const invalidAction = await app.inject({
      method: 'PUT',
      url: '/api/preferences',
      headers,
      payload: { playerToolbarActions: ['speed', 'bogus'] },
    });
    expect(invalidAction.statusCode).toBe(400);

    const duplicateAction = await app.inject({
      method: 'PUT',
      url: '/api/preferences',
      headers,
      payload: { playerToolbarActions: ['speed', 'speed'] },
    });
    expect(duplicateAction.statusCode).toBe(400);

    const emptyAction = await app.inject({
      method: 'PUT',
      url: '/api/preferences',
      headers,
      payload: { playerToolbarActions: [] },
    });
    expect(emptyAction.statusCode).toBe(400);

    // Unrelated update preserves playerToolbarActions
    const updated = await app.inject({
      method: 'PUT',
      url: '/api/preferences',
      headers,
      payload: { defaultSpeed: 1.25 },
    });
    expect(updated.json().preferences.playerToolbarActions).toEqual(toolbar);

    const syncedToolbar = ['chapters', 'queue', 'speed'];
    const synced = await app.inject({
      method: 'POST',
      url: '/api/sync',
      headers,
      payload: {
        preferences: {
          ...updated.json().preferences,
          playerToolbarActions: syncedToolbar,
          updatedAt: updated.json().preferences.updatedAt + 1,
        },
      },
    });
    expect(synced.json().preferences.playerToolbarActions).toEqual(syncedToolbar);
  });

  it('validates, persists, and syncs auto-rewind settings across devices', async () => {
    const config = makeTestConfig();
    const app = await buildApp({ config, db: openDatabase(':memory:') });
    apps.push(app);
    const headers = { cookie: authCookie(config, 'user-1') };
    const autoRewind = {
      enabled: true,
      minRewindSeconds: 3,
      maxRewindSeconds: 45,
      activationDelaySeconds: 10,
      chapterBarrier: false,
    };

    const saved = await app.inject({
      method: 'PUT',
      url: '/api/preferences',
      headers,
      payload: { autoRewind },
    });
    expect(saved.statusCode).toBe(200);
    expect(saved.json().preferences.autoRewind).toEqual(autoRewind);

    const invalidBounds = await app.inject({
      method: 'PUT',
      url: '/api/preferences',
      headers,
      payload: { autoRewind: { ...autoRewind, minRewindSeconds: 50, maxRewindSeconds: 30 } },
    });
    expect(invalidBounds.statusCode).toBe(400);

    const updated = await app.inject({
      method: 'PUT',
      url: '/api/preferences',
      headers,
      payload: { defaultSpeed: 1.25 },
    });
    expect(updated.json().preferences.autoRewind).toEqual(autoRewind);

    const syncedSettings = {
      ...autoRewind,
      enabled: false,
      chapterBarrier: true,
    };
    const synced = await app.inject({
      method: 'POST',
      url: '/api/sync',
      headers,
      payload: {
        preferences: {
          ...updated.json().preferences,
          autoRewind: syncedSettings,
          updatedAt: updated.json().preferences.updatedAt + 1,
        },
      },
    });
    expect(synced.statusCode).toBe(200);
    expect(synced.json().preferences.autoRewind).toEqual(syncedSettings);

    const retrieved = await app.inject({ method: 'GET', url: '/api/preferences', headers });
    expect(retrieved.json().preferences.autoRewind).toEqual(syncedSettings);
  });

  it('rejects invalid preference payloads with 400', async () => {
    const config = makeTestConfig();
    const db = openDatabase(':memory:');
    const app = await buildApp({ config, db });
    apps.push(app);

    const cookie = authCookie(config, 'user-1');

    const badTheme = await app.inject({
      method: 'PUT',
      url: '/api/preferences',
      headers: { cookie },
      payload: { theme: 'sepia' },
    });
    expect(badTheme.statusCode).toBe(400);

    const badSpeed = await app.inject({
      method: 'PUT',
      url: '/api/preferences',
      headers: { cookie },
      payload: { defaultSpeed: 10 },
    });
    expect(badSpeed.statusCode).toBe(400);

    const badSkip = await app.inject({
      method: 'PUT',
      url: '/api/preferences',
      headers: { cookie },
      payload: { skipBackSeconds: -5 },
    });
    expect(badSkip.statusCode).toBe(400);

    const badAutoDownload = await app.inject({
      method: 'PUT',
      url: '/api/preferences',
      headers: { cookie },
      payload: { autoDownloadNextOnWifi: 'wifi' },
    });
    expect(badAutoDownload.statusCode).toBe(400);

    const badAutoRemove = await app.inject({
      method: 'PUT',
      url: '/api/preferences',
      headers: { cookie },
      payload: { autoRemoveFinishedDownload: 1 },
    });
    expect(badAutoRemove.statusCode).toBe(400);
  });

  it('persists and syncs auto-download on Wi-Fi and auto-remove finished download preferences', async () => {
    const config = makeTestConfig();
    const app = await buildApp({ config, db: openDatabase(':memory:') });
    apps.push(app);
    const headers = { cookie: authCookie(config, 'user-1') };

    const saved = await app.inject({
      method: 'PUT',
      url: '/api/preferences',
      headers,
      payload: {
        autoDownloadNextOnWifi: true,
        autoRemoveFinishedDownload: true,
      },
    });
    expect(saved.statusCode).toBe(200);
    expect(saved.json().preferences).toMatchObject({
      autoDownloadNextOnWifi: true,
      autoRemoveFinishedDownload: true,
    });

    const unrelated = await app.inject({
      method: 'PUT',
      url: '/api/preferences',
      headers,
      payload: { defaultSpeed: 1.25 },
    });
    expect(unrelated.json().preferences).toMatchObject({
      defaultSpeed: 1.25,
      autoDownloadNextOnWifi: true,
      autoRemoveFinishedDownload: true,
    });

    const synced = await app.inject({
      method: 'POST',
      url: '/api/sync',
      headers,
      payload: {
        preferences: {
          ...unrelated.json().preferences,
          autoDownloadNextOnWifi: false,
          autoRemoveFinishedDownload: true,
          updatedAt: unrelated.json().preferences.updatedAt + 1,
        },
      },
    });
    expect(synced.statusCode).toBe(200);
    expect(synced.json().preferences).toMatchObject({
      autoDownloadNextOnWifi: false,
      autoRemoveFinishedDownload: true,
    });
  });
});
