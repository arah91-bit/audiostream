import type { DatabaseSync } from 'node:sqlite';
import type { AudioBookmark } from '@audiostream/shared';
import {
  mapAbsItem,
  type AbsProgressUpdate,
  type AbsUserProgress,
  type ListenerLibrary,
} from '../clients/abs.js';
import type { Accounts } from './accounts.js';
import type { LocalMedia } from './media.js';

// Early standalone builds used the same name as the deployed server's six-column
// owner dashboard receipts. Never rename or count those receipts as playback.
export function hasLegacyStandaloneEvents(db: DatabaseSync) {
  const columns = db.prepare('PRAGMA table_info(listening_events)').all();
  return columns.map((row) => row.name).join(',') === 'listener,item,event,changed,listened';
}

export class ListenerData {
  constructor(readonly db: DatabaseSync) {
    if (hasLegacyStandaloneEvents(db)) {
      db.exec('ALTER TABLE listening_events RENAME TO local_listening_events');
    }
    db.exec(`
      CREATE TABLE IF NOT EXISTS listening_positions (
        listener TEXT NOT NULL, item TEXT NOT NULL, changed INTEGER NOT NULL, data TEXT NOT NULL,
        PRIMARY KEY(listener,item)
      );
      CREATE TABLE IF NOT EXISTS audio_bookmarks (
        listener TEXT NOT NULL, item TEXT NOT NULL, seconds REAL NOT NULL, data TEXT NOT NULL,
        PRIMARY KEY(listener,item,seconds)
      );
      CREATE TABLE IF NOT EXISTS playback_sessions (
        id TEXT PRIMARY KEY, listener TEXT NOT NULL, item TEXT NOT NULL, started INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS local_listening_events (
        listener TEXT NOT NULL, item TEXT NOT NULL, event TEXT NOT NULL, changed INTEGER NOT NULL,
        listened REAL NOT NULL, PRIMARY KEY(listener,item,event)
      );
    `);
  }

  position(listener: string, item: string): AbsUserProgress | null {
    const row = this.db
      .prepare('SELECT data FROM listening_positions WHERE listener=? AND item=?')
      .get(listener, item);
    return row ? JSON.parse(String(row.data)) : null;
  }

  save(listener: string, position: AbsUserProgress) {
    return (
      this.db
        .prepare(
          `INSERT INTO listening_positions VALUES(?,?,?,?)
      ON CONFLICT(listener,item) DO UPDATE SET changed=excluded.changed,data=excluded.data
      WHERE excluded.changed > listening_positions.changed`,
        )
        .run(listener, position.libraryItemId, position.lastUpdate, JSON.stringify(position)).changes === 1
    );
  }

  bookmark(listener: string, bookmark: AudioBookmark) {
    this.db
      .prepare('INSERT OR REPLACE INTO audio_bookmarks VALUES(?,?,?,?)')
      .run(listener, bookmark.libraryItemId, bookmark.time, JSON.stringify(bookmark));
  }

  record(listener: string, item: string, event: string, changed: number, seconds: number) {
    this.db
      .prepare('INSERT OR IGNORE INTO local_listening_events VALUES(?,?,?,?,?)')
      .run(listener, item, event, changed, seconds);
  }

  stats(listener: string) {
    const totals = this.db
      .prepare(
        `SELECT COALESCE(SUM(listened),0) AS seconds,
      COUNT(DISTINCT date(changed/1000,'unixepoch')) AS activeDays FROM local_listening_events WHERE listener=?`,
      )
      .get(listener);
    const counts = this.db
      .prepare(
        `SELECT COUNT(*) AS completed FROM listening_positions
      WHERE listener=? AND json_extract(data,'$.isFinished')=1`,
      )
      .get(listener);
    return { ...totals, ...counts };
  }
}

export function localLibrary(media: LocalMedia, accounts: Accounts, data: ListenerData): ListenerLibrary {
  const { db } = data;
  function user(token: string) {
    const listener = accounts.resolve(token);
    if (!listener) throw new Error('Session expired');
    return listener.id;
  }
  function allowed(token: string) {
    return accounts.allowsExplicit(user(token));
  }
  async function saveProgress(
    token: string,
    item: string,
    change: AbsProgressUpdate,
    listened = change.timeListened ?? 0,
  ) {
    const timeline = await media.audioTimeline(token, item, allowed(token));
    if (!timeline) throw new Error('Unknown item');
    const listener = user(token);
    const previous = data.position(listener, item);
    const duration = timeline.duration;
    const seconds = change.currentTime ?? previous?.currentTime ?? 0;
    if (
      !Number.isFinite(seconds) ||
      seconds < 0 ||
      (change.isFinished !== undefined && typeof change.isFinished !== 'boolean')
    )
      throw new Error('Invalid position');
    const currentTime = Math.min(seconds, duration);
    const lastUpdate = change.lastUpdate ?? Math.max(Date.now(), (previous?.lastUpdate ?? 0) + 1);
    const isFinished = change.isFinished ?? currentTime >= duration;
    db.exec('BEGIN IMMEDIATE');
    try {
      const applied = data.save(listener, {
        libraryItemId: item,
        duration,
        currentTime,
        lastUpdate,
        isFinished,
        progress: isFinished ? 1 : currentTime / duration,
      });
      if (applied && listened > 0) data.record(listener, item, 'play:' + lastUpdate, lastUpdate, listened);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  return {
    local: true,
    // Local account routes own login and revocation. No fallback to the former identity service.
    async login() {
      throw new Error('Use local sign-in');
    },
    async refreshSession() {
      return null;
    },
    async logout() {},
    async sessionIsValid(token) {
      return !!accounts.resolve(token);
    },
    async sessionIsAdmin(token, id) {
      const listener = accounts.resolve(token);
      return listener?.id === id && listener.type === 'admin';
    },
    async getMeProgress(token) {
      const result = new Map<string, AbsUserProgress>();
      const visible = allowed(token) ? undefined : await media.nonExplicitIds();
      for (const row of db
        .prepare('SELECT item,data FROM listening_positions WHERE listener=?')
        .all(user(token))) {
        if (!visible || visible.has(String(row.item))) result.set(String(row.item), JSON.parse(String(row.data)));
      }
      return result;
    },
    async getHomeShelves(token) {
      const progress = await this.getMeProgress(token);
      const all = await media.getLibraryItems(token, 0, allowed(token));
      const items = all.filter((raw) => progress.has(raw.id)).map((raw) => mapAbsItem(raw, progress));
      const continueListening = items
        .filter((i) => i.progress && i.progress.currentTime > 0 && !i.progress.isFinished)
        .sort((a, b) => b.progress!.lastUpdate - a.progress!.lastUpdate);
      for (const item of continueListening) {
        const timeline = await media.audioTimeline(token, item.id, allowed(token));
        if (timeline?.chapters.length) item.chapters = timeline.chapters;
      }
      return { continueListening, recentlyAdded: all.slice(0, 24).map((raw) => mapAbsItem(raw, progress)) };
    },
    getLibraryItems(token, limit = 0) {
      return media.getLibraryItems(token, limit, allowed(token));
    },
    searchLibrary(token, query, options) {
      return media.searchLibrary(token, query, options, allowed(token));
    },
    triggerScan(token) {
      user(token);
      return media.triggerScan(token);
    },
    findItemByAsinOrTitle(token, asin, title, authors, requirePartOne, signal) {
      return media.findItemByAsinOrTitle(token, asin, title, authors, requirePartOne, signal, allowed(token));
    },
    audioTimeline(token, id) {
      return media.audioTimeline(token, id, allowed(token));
    },
    fetchCover(token, id) {
      return media.fetchCover(token, id, allowed(token));
    },
    fetchAudioStream(token, id, ino, range, ifRange) {
      return media.fetchAudioStream(token, id, ino, range, ifRange, allowed(token));
    },
    fetchAttachedEbook(token, id, title) {
      return media.fetchAttachedEbook(token, id, title, allowed(token));
    },
    async getItem(token, id) {
      const item = await media.getItem(token, id, allowed(token));
      if (item) item.progress = data.position(user(token), id);
      return item;
    },
    async startPlayback(token, id, options) {
      const session = await media.startPlayback(token, id, options, allowed(token));
      const listener = user(token);
      const position = data.position(listener, id);
      session.currentTime = position?.currentTime ?? 0;
      session.positionChangedAt = session.positionLastUpdate = position?.lastUpdate;
      db.prepare('INSERT INTO playback_sessions VALUES(?,?,?,?)').run(
        session.sessionId,
        listener,
        id,
        Date.now(),
      );
      return session;
    },
    async getItemProgress(token, id) {
      return await media.canAccess(id, allowed(token)) ? data.position(user(token), id) : null;
    },
    updateProgress: saveProgress,
    async recordListening(token, item, changedAt, seconds) {
      if (
        seconds > 0 &&
        Number.isFinite(seconds) &&
        Number.isSafeInteger(changedAt) &&
        (await media.audioTimeline(token, item, allowed(token)))
      ) {
        data.record(user(token), item, 'play:' + changedAt, changedAt, seconds);
      }
    },
    async syncSession(token, session, currentTime, timeListened, _duration, item, lastUpdate) {
      const row = db
        .prepare('SELECT item FROM playback_sessions WHERE listener=? AND id=?')
        .get(user(token), session);
      if (!row || (item && row.item !== item)) throw new Error('Unknown playback session');
      await saveProgress(token, String(row.item), { currentTime, lastUpdate }, timeListened);
    },
    async listBookmarks(token, item) {
      if (!await media.canAccess(item, allowed(token))) return [];
      return db
        .prepare('SELECT data FROM audio_bookmarks WHERE listener=? AND item=? ORDER BY seconds')
        .all(user(token), item)
        .map((row) => JSON.parse(String(row.data)));
    },
    async createBookmark(token, item, title, time) {
      const timeline = await media.audioTimeline(token, item, allowed(token));
      if (!timeline || time > timeline.duration) throw new Error('Invalid bookmark position');
      const bookmark = { libraryItemId: item, title, time, createdAt: Date.now() };
      data.bookmark(user(token), bookmark);
      return bookmark;
    },
    async deleteBookmark(token, item, time) {
      if (!await media.canAccess(item, allowed(token))) throw new Error('Unknown library item');
      db.prepare('DELETE FROM audio_bookmarks WHERE listener=? AND item=? AND seconds=?').run(
        user(token),
        item,
        time,
      );
    },
  };
}
