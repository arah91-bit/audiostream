import cookie from '@fastify/cookie';
import Fastify from 'fastify';
import { expect, it } from 'vitest';
import { loadConfig } from '../config.js';
import { openDatabase } from '../db/sqlite.js';
import { sealSession, SESSION_COOKIE_NAME } from '../lib/cookie.js';
import { ListenerData } from './library.js';
import { replay, startJournal } from './replay.js';
import { registerStats } from './stats.js';

it('counts only the listener’s own intervals, handles retries and combines local-day audio and reading', async () => {
  const db = openDatabase(':memory:');
  // Existing servers keep separate per-device receipts for the owner dashboard.
  db.exec(`
    CREATE TABLE listening_events (
      user_id TEXT NOT NULL, session_id TEXT NOT NULL, changed_at INTEGER NOT NULL,
      item_id TEXT NOT NULL, seconds REAL NOT NULL, received_at INTEGER NOT NULL,
      PRIMARY KEY(user_id,session_id,changed_at)
    );
    CREATE INDEX listening_events_received ON listening_events(received_at);
    INSERT INTO listening_events VALUES ('alice','session',200000,'book',10,200001);
  `);
  const config = loadConfig();
  const data = new ListenerData(db);
  const app = Fastify();
  await app.register(cookie);
  registerStats(app, config, data);
  const cookies = (id: string) => ({ [SESSION_COOKIE_NAME]: sealSession({
    user: { id, username: id, type: 'user' }, absToken: 'test',
  }, config.sessionSecret) });
  const url = '/api/listener/stats';
  const post = (payload: object) => app.inject({ method: 'POST', url, cookies: cookies('alice'), payload });
  const get = async (id: string) =>
    (await app.inject({ url: url + '?dayStart=100000&dayEnd=86500000', cookies: cookies(id) })).json();
  try {
    expect((await app.inject({ url })).statusCode).toBe(401);
    const events = { intervals: [{ end: 30_000, seconds: 21 }, { end: 140_000, seconds: 5.5 }] };
    expect((await post(events)).statusCode).toBe(204);
    expect((await post(events)).statusCode).toBe(204);
    expect((await post({ goalMinutes: 30 })).statusCode).toBe(204);
    expect((await post({ intervals: [{ end: 150_000, seconds: 8000 }], goalMinutes: 50 })).statusCode).toBe(400);
    expect((await post({ goalMinutes: -10 })).statusCode).toBe(400);
    data.record('alice', 'book', 'activity', 200_000, 10);
    data.record('alice', 'book', 'activity', 200_000, 10);
    data.record('alice', 'book', 'tomorrow', 86_500_000, 13);
    expect(await get('alice')).toMatchObject({ seconds: 23, readingSeconds: 26.5, todaySeconds: 15.5, goalMinutes: 30 });
    expect(await get('bob')).toMatchObject({ seconds: 0, readingSeconds: 0, todaySeconds: 0, goalMinutes: 0 });
    expect(db.prepare('SELECT user_id,seconds FROM listening_events ORDER BY received_at').all())
      .toEqual([{ user_id: 'alice', seconds: 10 }]);
  } finally {
    await app.close();
    db.close();
  }
});

it('preserves early standalone history across restarts and replays a read-only legacy backup once', () => {
  const db = openDatabase(':memory:');
  const saved = openDatabase(':memory:');
  try {
    for (const source of [db, saved]) {
      source.exec(`
        CREATE TABLE listening_events (
          listener TEXT NOT NULL, item TEXT NOT NULL, event TEXT NOT NULL, changed INTEGER NOT NULL,
          listened REAL NOT NULL, PRIMARY KEY(listener,item,event)
        );
        CREATE INDEX activity_by_day ON listening_events(listener,changed);
        INSERT INTO listening_events VALUES ('alice','book','import:one',100,5);
        CREATE TABLE migration_source AS SELECT 1 AS id,'source' AS url,'library' AS library;
        CREATE TABLE installation_mode AS SELECT 1 AS id,'standalone' AS mode;
        CREATE TABLE listener_accounts AS SELECT 'alice' AS id,'alice' AS name_key,'source' AS source;
        CREATE TABLE migration_recordings AS SELECT 'book' AS item,'recording' AS fingerprint;
        CREATE TABLE reading_intervals (listener TEXT, end_ms INTEGER, seconds REAL);
      `);
    }
    saved.exec(`
      CREATE TABLE listening_positions (listener TEXT, item TEXT, changed INTEGER, data TEXT);
      CREATE TABLE audio_bookmarks (listener TEXT, item TEXT, seconds REAL, data TEXT);
      INSERT INTO listening_events VALUES ('alice','book','play:200',200,8);
    `);
    startJournal(saved);
    saved.exec('PRAGMA query_only=ON');
    expect(new ListenerData(db).stats('alice').seconds).toBe(5);
    expect(replay(db, saved).listened).toBe(1);
    expect(replay(db, saved).listened).toBe(0);
    expect(new ListenerData(db).stats('alice').seconds).toBe(13);
  } finally {
    saved.close();
    db.close();
  }
});
