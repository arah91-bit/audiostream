import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { Algorithm, hash, verify } from '@node-rs/argon2';
import bcrypt from 'bcrypt';
import type { AuthUser } from '@audiostream/shared';
import { SESSION_MAX_AGE_SECONDS } from '../lib/cookie.js';

const passwordOptions = { algorithm: Algorithm.Argon2id, memoryCost: 32768, timeCost: 3, parallelism: 1 };
const maxAge = SESSION_MAX_AGE_SECONDS * 1000;
const codeLifetime = 10 * 60 * 1000;
const digest = (secret: string) => createHash('sha256').update(secret).digest('hex');
const canonical = (name: string) => name.trim().normalize('NFKC').toLowerCase();
const source = (url: string) => url.trim().replace(/\/+$/, '');
export { canonical as accountNameKey, source as accountSource };

// Audiobookshelf uses cost 8. Bound work on imported records, including
// malformed ones, and accept only canonical bcrypt encodings.
export function supportedBcrypt(value: unknown): value is `$2${string}` {
  return typeof value === 'string' && value.length === 60 &&
    /^\$2[ab]\$(?:0[89]|1[012])\$[./A-Za-z0-9]{21}[.Oeu][./A-Za-z0-9]{30}[.CGKOSWaeimquy26]$/.test(value);
}

export interface ListenerAccount {
  id: string;
  username: string;
  status: 'active' | 'pending' | 'disabled';
  admin: boolean;
  allowExplicit: boolean;
}

export class AccountConflict extends Error {}

function checkName(name: string) {
  if (!canonical(name) || name.length > 128 || /[\x00-\x1f\x7f]/.test(name)) {
    throw new AccountConflict('Enter a username of 1–128 characters without control characters.');
  }
}

export function validNewPassword(value: unknown): value is string {
  return typeof value === 'string' && value.length >= 12 && value.length <= 1024;
}

export class Accounts {
  constructor(private readonly db: DatabaseSync) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS listener_accounts (
        id TEXT PRIMARY KEY NOT NULL,
        username TEXT NOT NULL,
        name_key TEXT NOT NULL UNIQUE,
        source TEXT,
        disabled INTEGER NOT NULL DEFAULT 0,
        admin INTEGER NOT NULL DEFAULT 0,
        allow_explicit INTEGER NOT NULL DEFAULT 1 CHECK(allow_explicit IN (0,1)),
        password_hash TEXT,
        code_hash TEXT,
        code_expiry INTEGER,
        generation INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS listener_sessions (
        token_hash TEXT PRIMARY KEY NOT NULL,
        listener_id TEXT NOT NULL REFERENCES listener_accounts(id) ON DELETE CASCADE,
        generation INTEGER NOT NULL,
        expires INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS listener_sessions_expiry ON listener_sessions(expires);
    `);
    if (!db.prepare('PRAGMA table_info(listener_accounts)').all().some(row => row.name === 'allow_explicit')) {
      db.exec('ALTER TABLE listener_accounts ADD COLUMN allow_explicit INTEGER NOT NULL DEFAULT 1 CHECK(allow_explicit IN (0,1))');
    }
  }

  list(): ListenerAccount[] {
    const rows = this.db.prepare(`
      SELECT id, username, admin, allow_explicit, CASE WHEN disabled THEN 'disabled'
        WHEN password_hash IS NULL THEN 'pending' ELSE 'active' END AS status
      FROM listener_accounts ORDER BY name_key
    `).all();
    return rows.map(row => ({
      id: String(row.id), username: String(row.username), admin: Boolean(row.admin),
      allowExplicit: row.allow_explicit === 1,
      status: row.status as ListenerAccount['status'],
    }));
  }

  // Read on each request so changing the policy does not require signing out.
  allowsExplicit(id: string): boolean {
    return this.db.prepare('SELECT allow_explicit FROM listener_accounts WHERE id=? AND disabled=0')
      .get(id)?.allow_explicit === 1;
  }

  setAllowExplicit(id: string, allowed: boolean): void {
    if (typeof allowed !== 'boolean') throw new AccountConflict('Choose whether explicit content is allowed.');
    const row = this.db.prepare('UPDATE listener_accounts SET allow_explicit=? WHERE id=?')
      .run(Number(allowed), id);
    if (!row.changes) throw new AccountConflict('Unknown account.');
  }

  // Never merge identities by name, or reactivate a disabled listener.
  reserve(absUrl: string, id: string, username: string, disabled = false, allowExplicit?: boolean): void {
    checkName(username);
    if (!source(absUrl) || !id.trim() || /[\x00-\x1f\x7f]/.test(id)) {
      throw new AccountConflict('Missing or invalid source identity.');
    }
    const key = canonical(username);
    const result = this.db.prepare(`
      INSERT OR IGNORE INTO listener_accounts (id, username, name_key, source, disabled, allow_explicit)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(id, username.trim(), key, source(absUrl), Number(disabled), Number(allowExplicit ?? true));
    if (result.changes) return;
    const match = this.db.prepare(`
      SELECT id FROM listener_accounts WHERE id = ? AND source = ? AND name_key = ?
    `).get(id, source(absUrl), key);
    if (!match) throw new AccountConflict('This listener ID or username belongs to a different account.');
    if (allowExplicit !== undefined) this.setAllowExplicit(id, allowExplicit);
    if (disabled) this.disable(username);
  }

  claimable(absUrl: string, user: AuthUser): boolean {
    return Boolean(this.db.prepare(`
      SELECT 1 FROM listener_accounts WHERE source = ? AND id = ? AND name_key = ?
        AND disabled = 0 AND password_hash IS NULL
    `).get(source(absUrl), user.id, canonical(user.username)));
  }

  // Only call after a fresh password check against the original ABS installation.
  async claim(absUrl: string, user: AuthUser, password: string): Promise<boolean> {
    if (!password || !this.claimable(absUrl, user)) return false;
    const passwordHash = await hash(password, passwordOptions);
    return this.db.prepare(`
      UPDATE listener_accounts SET password_hash = ?, code_hash = NULL, code_expiry = NULL
      WHERE source = ? AND id = ? AND name_key = ? AND password_hash IS NULL AND disabled = 0
    `).run(passwordHash, source(absUrl), user.id, canonical(user.username)).changes === 1;
  }

  invite(username: string): string {
    checkName(username);
    const code = randomBytes(18).toString('base64url');
    const result = this.db.prepare(`
      INSERT OR IGNORE INTO listener_accounts (id, username, name_key, code_hash, code_expiry)
      VALUES (?, ?, ?, ?, ?)
    `).run(randomUUID(), username.trim(), canonical(username), digest(code), Date.now() + codeLifetime);
    if (!result.changes) throw new AccountConflict('That username is already reserved.');
    return code;
  }

  recover(id: string, fromHost = false): string {
    const code = randomBytes(18).toString('base64url');
    const result = this.db.prepare(`
      UPDATE listener_accounts SET code_hash = ?, code_expiry = ?
      WHERE id = ? AND disabled = 0 AND (admin = 0 OR ?)
    `).run(digest(code), Date.now() + codeLifetime, id, Number(fromHost));
    if (!result.changes) throw new AccountConflict('Account unavailable. Recover administrator access on the host.');
    return code;
  }

  async redeem(username: string, code: string, password: string): Promise<boolean> {
    if (!validNewPassword(password)) return false;
    const name = canonical(username);
    const hashedCode = digest(code);
    const eligible = 'name_key = ? AND code_hash = ? AND code_expiry > ? AND disabled = 0';
    if (!this.db.prepare('SELECT 1 FROM listener_accounts WHERE ' + eligible).get(name, hashedCode, Date.now())) {
      return false;
    }
    // Recheck all predicates after hashing so two concurrent claims cannot both win.
    const passwordHash = await hash(password, passwordOptions);
    return this.db.prepare(`
      UPDATE listener_accounts SET password_hash = ?, code_hash = NULL, code_expiry = NULL,
        generation = generation + 1 WHERE ${eligible}
    `).run(passwordHash, name, hashedCode, Date.now()).changes === 1;
  }

  async login(username: string, password: string): Promise<{user: AuthUser; token: string} | null> {
    const account = this.db.prepare(`
      SELECT id, username, admin, generation, password_hash FROM listener_accounts
      WHERE name_key = ? AND disabled = 0 AND password_hash IS NOT NULL
    `).get(canonical(username));
    if (!account) {
      // Do comparable work for unknown, disabled and pending accounts.
      await hash(password, passwordOptions);
      return null;
    }
    const stored = String(account.password_hash);
    if (supportedBcrypt(stored)) {
      // bcrypt silently ignores everything past 72 bytes. Never upgrade an
      // unverified suffix to a new Argon2id password.
      if (!password || password.includes('\0') || Buffer.byteLength(password) > 72 ||
          !await bcrypt.compare(password, stored)) return null;
      const upgraded = await hash(password, passwordOptions);
      // Concurrent logins may both verify. Only the first writes. Recovery,
      // role changes and disabling increment generation and block both writes
      // and session issuance below. A hash upgrade preserves active sessions.
      this.db.prepare(`
        UPDATE listener_accounts SET password_hash = ?
        WHERE id = ? AND generation = ? AND disabled = 0 AND password_hash = ?
      `).run(upgraded, account.id, account.generation, stored);
    } else if (!stored.startsWith('$argon2id$') || !await verify(stored, password)) return null;
    const token = randomBytes(32).toString('base64url');
    const now = Date.now();
    this.db.prepare('DELETE FROM listener_sessions WHERE expires <= ?').run(now);
    const result = this.db.prepare(`
      INSERT INTO listener_sessions (token_hash, listener_id, generation, expires)
      SELECT ?, id, generation, ? FROM listener_accounts
      WHERE id = ? AND generation = ? AND disabled = 0
    `).run(digest(token), now + maxAge, account.id, account.generation);
    if (!result.changes) return null;
    return { user: this.user(account), token };
  }

  private user(row: Record<string, unknown>): AuthUser {
    return { id: String(row.id), username: String(row.username), type: row.admin ? 'admin' : 'user' };
  }

  resolve(token: string): AuthUser | null {
    const key = digest(token);
    const now = Date.now();
    const session = this.db.prepare(`
      SELECT id, username, admin, expires FROM listener_sessions s
      JOIN listener_accounts a ON a.id = s.listener_id AND a.generation = s.generation
      WHERE s.token_hash = ? AND s.expires > ? AND a.disabled = 0
    `).get(key, now);
    if (!session) return null;
    if (Number(session.expires) < now + maxAge - 86_400_000) {
      this.db.prepare('UPDATE listener_sessions SET expires = ? WHERE token_hash = ?').run(now + maxAge, key);
    }
    return this.user(session);
  }

  logout(token: string): void {
    this.db.prepare('DELETE FROM listener_sessions WHERE token_hash = ?').run(digest(token));
  }

  disable(username: string): void {
    const row = this.db.prepare(`
      UPDATE listener_accounts SET disabled = 1, generation = generation + (disabled = 0),
        code_hash = NULL, code_expiry = NULL WHERE name_key = ?
    `).run(canonical(username));
    if (!row.changes) throw new AccountConflict('Unknown account.');
  }

  setAdmin(username: string, admin: boolean): void {
    const row = this.db.prepare(`
      UPDATE listener_accounts SET admin = ?, generation = generation + 1, code_hash = NULL, code_expiry = NULL
      WHERE name_key = ? AND disabled = 0 AND password_hash IS NOT NULL
    `).run(Number(admin), canonical(username));
    if (!row.changes) throw new AccountConflict('Select an active account.');
  }

  idFor(username: string): string {
    const row = this.db.prepare('SELECT id FROM listener_accounts WHERE name_key = ?').get(canonical(username));
    if (!row) throw new AccountConflict('Unknown account.');
    return String(row.id);
  }
}
