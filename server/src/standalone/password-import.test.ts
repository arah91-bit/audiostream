import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import bcrypt from 'bcrypt';
import { expect, it, onTestFinished } from 'vitest';
import { Accounts } from './accounts.js';
import type { Snapshot } from './import-source.js';
import { importPasswords } from './password-import.js';

const url = 'https://abs.example';
const password = 'é'.repeat(36);
const synthetic = bcrypt.hashSync(password, 8);
function fixture(change = '') {
  const directory = mkdtempSync(join(tmpdir(), 'password-snapshot-'));
  const file = join(directory, 'backup.sqlite');
  const seed = new DatabaseSync(file);
  seed.exec(`
    CREATE TABLE libraries (id TEXT PRIMARY KEY, mediaType TEXT);
    INSERT INTO libraries VALUES ('books', 'book');
    CREATE TABLE users (id TEXT PRIMARY KEY, username TEXT, isActive INTEGER, isLocked INTEGER, pash TEXT, type TEXT);
    INSERT INTO users VALUES ('1','Alex',1,0,NULL,'root'),('2','Sam',1,0,NULL,'user'),
      ('3','Lee',0,0,NULL,'user'),('4','Kay',1,1,NULL,'user'),('5','Ron',1,0,NULL,'user');
  `);
  seed.prepare('UPDATE users SET pash = ? WHERE id != ?').run(synthetic, '5');
  seed.prepare('UPDATE users SET pash = ? WHERE id = ?').run(synthetic.replace('$2b$', '$2a$'), '2');
  seed.exec(`ALTER TABLE users ADD COLUMN permissions TEXT NOT NULL DEFAULT '{"accessExplicitContent":true}'`);
  if (change) seed.exec(change);
  seed.close();
  const snapshot = new DatabaseSync(file, { readOnly: true });
  const db = new DatabaseSync(':memory:');
  onTestFinished(() => {
    db.close();
    snapshot.close();
    rmSync(directory, { force: true, recursive: true });
  });
  const accounts = new Accounts(db);
  db.exec(`
    CREATE TABLE migration_source (id INTEGER, url TEXT, library TEXT);
    CREATE TABLE installation_mode (id INTEGER, mode TEXT);
    INSERT INTO installation_mode VALUES (1, 'migration');
  `);
  db.prepare('INSERT INTO migration_source VALUES (1, ?, ?)').run(url, 'books');
  const source: Snapshot = {
    url, libraryId: 'books', books: [],
    listeners: ['Alex', 'Sam', 'Lee', 'Kay', 'Ron'].map((username, index) => ({
      id: String(index + 1), username, disabled: index === 2 || index === 3,
      restricted: false, history: [], positions: [], bookmarks: [],
    })),
  };
  for (const listener of source.listeners) accounts.reserve(url, listener.id, listener.username, listener.disabled);
  db.exec('BEGIN');
  return { accounts, source, snapshot, db, run: () => importPasswords(db, snapshot, source) };
}

it('keeps pending and blocked records separate, upgrades after successful login and retains concurrent sessions', async () => {
  const { db, run, accounts } = fixture();
  expect(run()).toBe(2);
  expect(run()).toBe(0);
  db.exec('COMMIT');
  expect(accounts.list().filter(user => user.status === 'active').map(user => user.username)).toEqual(['Alex', 'Sam']);
  expect(accounts.list().some(user => user.admin)).toBe(false);
  expect(await accounts.login('Alex', password + 'x')).toBeNull();
  expect(await accounts.login('Alex', 'incorrect')).toBeNull();
  const counts = () => db.prepare(`
    SELECT sum(password_hash LIKE '$2%') AS legacy, sum(password_hash LIKE '$argon2id$%') AS upgraded,
      sum(generation) AS generations FROM listener_accounts
  `).get();
  expect(counts()).toEqual({ legacy: 2, upgraded: 0, generations: 0 });
  const sessions = await Promise.all([accounts.login('Alex', password), accounts.login('alex', password)]);
  for (const session of sessions) expect(accounts.resolve(session!.token)).toEqual({ id: '1', username: 'Alex', type: 'user' });
  expect((await accounts.login('Sam', password))?.user.id).toBe('2');
  expect(counts()).toEqual({ legacy: 0, upgraded: 2, generations: 0 });
  expect((await accounts.login('Alex', password))?.user.id).toBe('1');
});

it('does not overwrite local credentials or create logins for malformed or unbounded work factors', async () => {
  const { run, accounts } = fixture("UPDATE users SET pash = replace(pash, '$08$', '$31$') WHERE id = '2'; UPDATE users SET pash='invalid' WHERE id='5'");
  expect(await accounts.claim(url, { id: '1', username: 'Alex', type: 'user' }, 'local password')).toBe(true);
  expect(run()).toBe(0);
  expect(await accounts.login('Alex', password)).toBeNull();
  expect((await accounts.login('Alex', 'local password'))?.user.id).toBe('1');
});

it.each([
  "UPDATE libraries SET id = 'wrong'",
  "UPDATE users SET username = 'renamed' WHERE id = '5'",
  "UPDATE users SET id = 'different' WHERE id = '2'",
  "UPDATE users SET isLocked = 1 WHERE id = '2'",
  "UPDATE users SET isActive = 0 WHERE id = '2'",
  "DELETE FROM users WHERE id = '3'",
  `UPDATE users SET permissions='{"accessExplicitContent":false}' WHERE id='1'`,
])('rejects changed snapshot data before copying any credential (%s)', change => {
  const { run, accounts } = fixture(change);
  expect(run).toThrow();
  expect(accounts.list().some(user => user.status === 'active')).toBe(false);
});

it('requires the prepared source, transaction and unambiguous local mapping', () => {
  const { run, db, source } = fixture();
  source.url = 'https://other.example';
  expect(run).toThrow();
  source.url = url;
  db.exec("UPDATE listener_accounts SET source='https://other.example' WHERE id='1'");
  expect(run).toThrow();
  db.exec('ROLLBACK');
  expect(run).toThrow();
});

it('rolls back with the caller and never reactivates a listener disabled during verification', async () => {
  const { run, db, accounts } = fixture();
  expect(run()).toBe(2);
  db.exec('ROLLBACK');
  expect(accounts.list().some(user => user.status === 'active')).toBe(false);
  db.exec('BEGIN');
  expect(run()).toBe(2);
  db.exec('COMMIT');
  const attempt = accounts.login('Alex', password);
  accounts.disable('Alex');
  expect(await attempt).toBeNull();
  expect(db.prepare("SELECT count(*) AS n FROM listener_sessions").get()?.n).toBe(0);
});
