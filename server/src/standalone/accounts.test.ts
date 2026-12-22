import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, expect, it, vi } from 'vitest';
import { buildApp } from '../app.js';
import { loadConfig } from '../config.js';
import { openDatabase } from '../db/sqlite.js';
import { sealSession, unsealSession } from '../lib/cookie.js';
import { OwnerAccess } from '../lib/owner-access.js';
import { Accounts } from './accounts.js';

const username = 'Alice';
const password = 'a good long passphrase';
const absUrl = 'http://books.example';
const alice = { id: 'existing-id', username, type: 'user' };
const setup = () => {
  const db = openDatabase(':memory:');
  return { db, accounts: new Accounts(db) };
};

afterEach(() => vi.restoreAllMocks());

it('reserves stable identities in the caller transaction and blocks collisions, merges and disabled users', async () => {
  const { db, accounts } = setup();
  db.exec('BEGIN');
  accounts.reserve(absUrl, alice.id, username);
  db.exec('ROLLBACK');
  expect(accounts.list()).toEqual([]);
  accounts.reserve(absUrl, alice.id, username);
  accounts.reserve(absUrl + '/', alice.id, username);
  expect(accounts.list()).toHaveLength(1);
  expect(() => accounts.reserve(absUrl, 'other-id', 'ALICE')).toThrow();
  expect(() => accounts.reserve('https://other.example', alice.id, username)).toThrow();
  expect(() => accounts.reserve(absUrl, alice.id, 'Other')).toThrow();
  expect(() => accounts.invite(' alice ')).toThrow();
  expect(await accounts.claim('https://other.example', alice, password)).toBe(false);
  expect(await accounts.claim(absUrl, alice, password)).toBe(true);
  expect(await accounts.claim(absUrl, alice, 'other')).toBe(false);
  const login = await accounts.login('alice', password);
  expect(login?.user).toEqual(alice);
  accounts.reserve(absUrl, alice.id, username, true);
  accounts.reserve(absUrl, alice.id, username);
  expect(accounts.resolve(login!.token)).toBeNull();
  expect(await accounts.login(username, password)).toBeNull();
  expect(() => accounts.recover(alice.id, true)).toThrow();
  db.close();
});

it('binds codes to one name, expiration and single use and revokes sessions after recovery and role changes', async () => {
  const { db, accounts } = setup();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(1000);
  const first = accounts.invite(username);
  const id = accounts.idFor(username);
  expect(await accounts.redeem('another', first, password)).toBe(false);
  clock.mockReturnValue(601000);
  expect(await accounts.redeem(username, first, password)).toBe(false);
  const code = accounts.recover(id);
  expect(await accounts.redeem(username, code, 'short')).toBe(false);
  const attempts = await Promise.all([accounts.redeem(username, code, password), accounts.redeem(username, code, password)]);
  expect(attempts.sort()).toEqual([false, true]);
  const active = await accounts.login(username, password);
  const stored = db.prepare('SELECT * FROM listener_accounts').get();
  expect(stored?.password_hash).toMatch(/^\$argon2id\$/);
  expect(stored?.code_hash).toBeNull();
  expect(JSON.stringify(db.prepare('SELECT * FROM listener_sessions').get())).not.toContain(active!.token);
  accounts.setAdmin(username, true);
  expect(accounts.resolve(active!.token)).toBeNull();
  expect(() => accounts.recover(id)).toThrow();
  const admin = await accounts.login(username, password);
  expect(admin?.user.type).toBe('admin');
  const reset = accounts.recover(id, true);
  expect(await accounts.redeem(username, reset, password + '2')).toBe(true);
  expect(accounts.resolve(admin!.token)).toBeNull();
  expect(await accounts.login(username, password)).toBeNull();
  const fresh = await accounts.login(username, password + '2');
  clock.mockReturnValue(Date.now() + 401 * 86_400_000);
  expect(accounts.resolve(fresh!.token)).toBeNull();
  db.close();
});

it('requires fresh ABS verification for the same reserved identity, keeping migration media access separate', async () => {
  const { db, accounts } = setup();
  accounts.reserve(absUrl, alice.id, username);
  let user = alice;
  vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({ user: { ...user, token: 'token' } }));
  const app = await buildApp({ config: { ...loadConfig(), dbPath: ':memory:', absUrl, mode: 'migration' }, db });
  try {
    const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username, password } });
    const headers = { cookie: String(login.headers['set-cookie']).split(';')[0] };
    const mode = async () => (await app.inject({ url: '/api/auth/mode', headers })).json();
    expect(await mode()).toEqual({ standalone: false, claimable: true });
    const claim = () => app.inject({ method: 'POST', url: '/api/auth/claim', headers, payload: { password } });
    user = { ...alice, id: 'different' };
    expect((await claim()).statusCode).toBe(401);
    expect(await accounts.login(username, password)).toBeNull();
    user = alice;
    expect((await claim()).json()).toEqual({ user: alice });
    expect((await claim()).statusCode).toBe(409);
    expect(await mode()).toEqual({ standalone: false, claimable: false });
    expect((await accounts.login(username, password))?.user).toEqual(alice);
  } finally {
    await app.close();
  }
});

it('activates an owner-invited listener, survives restart, enforces identity and revokes on sign-out without ABS', async () => {
  const root = mkdtempSync(join(tmpdir(), 'local-accounts-'));
  const config = { ...loadConfig(), mode: 'standalone' as const, dbPath: join(root, 'library.db'), mediaDir: join(root, 'audio') };
  const owner = new OwnerAccess(config.dbPath);
  const authorization = 'Bearer ' + owner.establish();
  owner.close();
  const upstream = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('No external service'));
  let app = await buildApp({ config });
  try {
    const ownerRoute = '/api/owner/accounts';
    const invite = await app.inject({ method: 'POST', url: ownerRoute, headers: { authorization }, payload: { username } });
    expect(invite.statusCode).toBe(200);
    const { code } = invite.json();
    const activate = () => app.inject({ method: 'POST', url: '/api/auth/recover', payload: { username, password, code } });
    const created = await activate();
    expect(created.json().user.username).toBe(username);
    expect((await activate()).statusCode).toBe(401);
    const cookie = String(created.headers['set-cookie']).split(';')[0];
    expect((await app.inject({ url: ownerRoute, headers: { cookie } })).statusCode).toBe(401);
    await app.close();
    app = await buildApp({ config });
    const me = (listener?: string) => app.inject({ url: '/api/auth/me', headers: listener ? { cookie, 'x-audiostream-listener': listener } : { cookie } });
    expect((await me('other')).statusCode).toBe(409);
    expect((await me()).json()).toEqual(created.json());
    await app.inject({ method: 'POST', url: '/api/auth/logout', headers: { cookie } });
    expect((await me()).statusCode).toBe(401);
    const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username, password } });
    expect(login.json()).toEqual(created.json());
    expect(upstream).not.toHaveBeenCalled();
    for (let i = 0; i < 10; i++) await activate();
    expect((await activate()).statusCode).toBe(429);
  } finally {
    await app.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it('separates local and migration cookie keys even when a rollback restores the same installation secret', () => {
  const cookie = { user: alice, absToken: 'session' };
  const legacy = sealSession(cookie, 'secret');
  const local = sealSession({ ...cookie, local: true }, 'secret');
  expect(unsealSession(legacy, 'secret')).toEqual(cookie);
  expect(unsealSession(local, 'secret')?.local).toBe(true);
  expect(unsealSession(local.slice('local.'.length), 'secret')).toBeNull();
  expect(unsealSession('local.' + legacy, 'secret')).toBeNull();
});

it('prevents the listener CLI from seeding a database before startup or changing a migration inventory', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'audiostream-command-'));
  const dbPath = join(directory, 'test.db');
  const host = (...args: string[]) => execFileSync(process.execPath, ['--import', 'tsx', 'src/owner-cli.ts', ...args], {
    cwd: new URL('../../', import.meta.url),
    env: { ...process.env, DB_PATH: dbPath },
    encoding: 'utf8', stdio: 'pipe',
  }).trim();
  try {
    expect(() => host('invite', username)).toThrow(/Start AudioStream/);
    expect(existsSync(dbPath)).toBe(false);
    const app = await buildApp({ config: { ...loadConfig(), dbPath, absUrl, mode: 'migration' } });
    await app.close();
    expect(() => host('invite', username)).toThrow(/During migration/);
    expect(host('list')).toBe('[]');
    const db = openDatabase(dbPath);
    try {
      db.exec("UPDATE installation_mode SET mode='standalone'");
      expect(host('invite', username)).toHaveLength(24);
      const code = host('recover', username);
      const accounts = new Accounts(db);
      expect(await accounts.redeem(username, code, password)).toBe(true);
      host('grant-admin', username);
      expect(accounts.list()[0].admin).toBe(true);
    } finally {
      db.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it('upgrades older listener databases, defaults new accounts to allow and persists a chosen restriction', () => {
  const db = openDatabase(':memory:');
  try {
    new Accounts(db).invite('Existing');
    db.exec('ALTER TABLE listener_accounts DROP COLUMN allow_explicit');
    const upgraded = new Accounts(db);
    upgraded.invite('New');
    expect(upgraded.list().map(a => a.allowExplicit)).toEqual([true,true]);
    upgraded.setAllowExplicit(upgraded.idFor('New'), false);
    expect(new Accounts(db).list().map(a => a.allowExplicit)).toEqual([true,false]);
    expect(() => upgraded.setAllowExplicit('missing', true)).toThrow();
  } finally {
    db.close();
  }
});
