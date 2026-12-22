import { createHash, createHmac } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { SessionPayload } from './cookie.js';

const day = 86_400_000;
export type Source = { absUrl: string; absLibraryId: string };
export type SourceListener = {
  id: string; username: string; isActive: boolean; isLocked: boolean;
  permissions: { accessAllLibraries: boolean; accessAllTags: boolean; accessExplicitContent: boolean; download: boolean };
  librariesAccessible?: string[];
};

export function startRollout(db: DatabaseSync, source: Source, users: SourceListener[]) {
  if (!source.absUrl || !source.absLibraryId || !Array.isArray(users) || !users.length) {
    throw new Error('Missing source or listener inventory.');
  }
  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS rollout_source (
        id INTEGER PRIMARY KEY CHECK(id=1), url TEXT NOT NULL, library TEXT NOT NULL,
        started INTEGER NOT NULL, review INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS rollout_listeners (
        id TEXT PRIMARY KEY NOT NULL, username TEXT UNIQUE NOT NULL,
        restricted INTEGER NOT NULL, disabled INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS rollout_sessions (
        proof TEXT PRIMARY KEY NOT NULL, listener TEXT NOT NULL REFERENCES rollout_listeners(id),
        verified INTEGER NOT NULL, renewable INTEGER NOT NULL
      );
    `);
    const now = Date.now();
    db.prepare('INSERT OR IGNORE INTO rollout_source VALUES(1,?,?,?,?)')
      .run(source.absUrl, source.absLibraryId, now, now + 30 * day);
    const row = db.prepare('SELECT url,library FROM rollout_source').get()!;
    if (row.url !== source.absUrl || row.library !== source.absLibraryId) {
      throw new Error('The original source or library has changed.');
    }
    const ids = new Set<string>();
    const keys = new Set<string>();
    const add = db.prepare(`INSERT INTO rollout_listeners VALUES(?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET disabled=excluded.disabled, restricted=excluded.restricted
      WHERE username=excluded.username`);
    for (const u of users) {
      const key = u.username?.trim().normalize('NFKC').toLowerCase();
      if (!u.id || !key || keys.has(key) || ids.has(u.id) || typeof u.isActive !== 'boolean' ||
          typeof u.isLocked !== 'boolean') throw new Error('Incomplete or ambiguous listener identity.');
      ids.add(u.id);
      keys.add(key);
      const p = u.permissions;
      const restricted = !(p?.accessAllTags && p.download && typeof p.accessExplicitContent === 'boolean' &&
        (p.accessAllLibraries || u.librariesAccessible?.includes(source.absLibraryId)));
      if (!add.run(u.id, u.username, Number(restricted), Number(!u.isActive || u.isLocked)).changes) {
        throw new Error('Review a renamed listener before continuing.');
      }
    }
    for (const { id } of db.prepare('SELECT id FROM rollout_listeners').all()) {
      if (!ids.has(String(id))) db.prepare('UPDATE rollout_listeners SET disabled=1 WHERE id=?').run(id);
    }
    db.exec('DELETE FROM rollout_sessions WHERE listener IN (SELECT id FROM rollout_listeners WHERE disabled=1)');
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

// Derive a separate opaque local credential. During the observation window
// only its digest is stored, and nothing in these tables authorizes a request.
export function handoffKey(secret: string, source: Source, id: string, token: string, renewable: boolean) {
  return createHmac('sha256', secret).update(JSON.stringify([
    'audiostream/handoff/v1', source.absUrl, source.absLibraryId, id, renewable, token,
  ])).digest('base64url');
}

export function proofOf(key: string) {
  return createHash('sha256').update(key).digest('hex');
}

export class SessionRollout {
  private readonly origin;
  private readonly verifying = new Map<string, Promise<boolean>>();
  constructor(private readonly db: DatabaseSync, private readonly settings: () => Source,
    private readonly secret: string) {
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='rollout_source'").get()) {
      this.origin = db.prepare('SELECT * FROM rollout_source WHERE id=1').get();
    }
  }

  get enabled() { return !!this.origin; }

  private matches() {
    const { absUrl, absLibraryId } = this.settings();
    return this.origin?.url === absUrl && this.origin?.library === absLibraryId;
  }

  report() {
    if (!this.origin) return null;
    const sourceMatches = this.matches();
    const listeners = !sourceMatches ? [] : this.db.prepare(`
      SELECT username, restricted, disabled, count(s.proof) AS devices, max(s.verified) AS lastSeen
      FROM rollout_listeners l LEFT JOIN rollout_sessions s ON s.listener=l.id
      GROUP BY l.id ORDER BY username COLLATE NOCASE
    `).all().map(row => ({ ...row, restricted: !!row.restricted, disabled: !!row.disabled }));
    return { startedAt: this.origin.started, reviewAt: this.origin.review, sourceMatches, listeners };
  }

  private proof(session: SessionPayload) {
    return proofOf(handoffKey(this.secret, this.settings(), session.user.id,
      session.refreshToken || session.absToken, Boolean(session.refreshToken)));
  }

  forget(session: SessionPayload) {
    if (this.enabled && this.matches()) {
      this.db.prepare('DELETE FROM rollout_sessions WHERE proof=?').run(this.proof(session));
    }
  }

  // Call only after the existing cookie, source and requested listener have
  // been checked, or immediately after a successful upstream login.
  async observe(session: SessionPayload, previous?: SessionPayload): Promise<void> {
    if (!this.enabled || !this.matches()) return;
    const { id, username } = session.user;
    const proof = this.proof(session);
    if (previous && proof !== this.proof(previous)) this.forget(previous);
    if (this.db.prepare('SELECT 1 FROM rollout_sessions WHERE proof=? AND verified>?')
      .get(proof, Date.now() - 6 * 3600_000)) return;
    if (!this.db.prepare('SELECT 1 FROM rollout_listeners WHERE id=? AND username=? AND disabled=0')
      .get(id, username)) return;
    let check = this.verifying.get(proof);
    if (!check) {
      check = this.verify(session);
      this.verifying.set(proof, check);
      void check.finally(() => this.verifying.delete(proof)).catch(() => {});
    }
    if (!await check) {
      this.forget(session);
      return;
    }
    this.db.prepare(`INSERT OR REPLACE INTO rollout_sessions
      SELECT ?,id,?,? FROM rollout_listeners WHERE id=? AND username=? AND disabled=0`)
      .run(proof, Date.now(), Number(!!session.refreshToken), id, username);
  }

  private async verify(session: SessionPayload): Promise<boolean> {
    const response = await fetch(this.settings().absUrl + '/api/me', {
      headers: { Authorization: 'Bearer ' + session.absToken },
      signal: AbortSignal.timeout(3500), redirect: 'error',
    });
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 401 || response.status === 403) return false;
      throw new Error('Source verification unavailable.');
    }
    const user = await response.json() as SourceListener;
    return user.id === session.user.id && user.username === session.user.username &&
      user.isActive === true && user.isLocked === false;
  }
}
