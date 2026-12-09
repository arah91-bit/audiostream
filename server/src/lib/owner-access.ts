import { createHash, randomBytes } from 'node:crypto';
import { closeSync, mkdirSync, openSync, writeFileSync, rmSync, renameSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isAudiobookshelfAdmin } from '@audiostream/shared';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { AbsClient } from '../clients/abs.js';
import type { AppConfig } from '../config.js';
import { makeAuthGuard } from './auth-guard.js';
import { SESSION_COOKIE_NAME } from './cookie.js';

export const OWNER_COOKIE_NAME = 'audiostream_owner';
const CODE_LIFETIME_MS = 10 * 60 * 1000;

function hash(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export class OwnerAccess {
  private readonly db: DatabaseSync;

  constructor(listenerDbPath: string) {
    const directory = dirname(listenerDbPath);
    const path = listenerDbPath === ':memory:' ? ':memory:' : join(directory, 'owner-access.db');
    if (path !== ':memory:') {
      mkdirSync(directory, { recursive: true });
      closeSync(openSync(path, 'a', 0o600));
    }
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS owner_access (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        code_hash TEXT,
        code_expires_at INTEGER,
        token_hash TEXT
      );
    `);
    this.db.prepare('INSERT OR IGNORE INTO owner_access (id) VALUES (1)').run();
  }

  /** Only Docker host users can read this first-run code. Existing owners use normal recovery. */
  prepareFirstRunFile(path: string): void {
    const code = randomBytes(18).toString('base64url');
    const result = this.db.prepare(`
      UPDATE owner_access SET code_hash = ?, code_expires_at = ?
      WHERE id = 1 AND token_hash IS NULL
    `).run(hash(code), Date.now() + CODE_LIFETIME_MS);
    if (!result.changes) {
      rmSync(path, { force: true });
      return;
    }
    const temporary = path + '.' + randomBytes(12).toString('hex');
    try {
      writeFileSync(temporary, code + '\n', { mode: 0o600, flag: 'wx' });
      renameSync(temporary, path);
    } finally {
      rmSync(temporary, { force: true });
    }
  }

  issueCode(): string {
    const code = randomBytes(18).toString('base64url');
    this.db.prepare(`
      UPDATE owner_access SET code_hash = ?, code_expires_at = ? WHERE id = 1
    `).run(hash(code), Date.now() + CODE_LIFETIME_MS);
    return code;
  }

  claim(code: string): string | undefined {
    const token = randomBytes(32).toString('base64url');
    const result = this.db.prepare(`
      UPDATE owner_access
      SET code_hash = NULL, code_expires_at = NULL, token_hash = ?
      WHERE id = 1 AND code_hash = ? AND code_expires_at > ?
    `).run(hash(token), hash(code), Date.now());
    if (result.changes === 1) return token;
  }

  establish(): string {
    const token = randomBytes(32).toString('base64url');
    this.db.prepare(`
      UPDATE owner_access SET code_hash = NULL, code_expires_at = NULL, token_hash = ?
      WHERE id = 1
    `).run(hash(token));
    return token;
  }

  hasAccess(token: string | undefined): boolean {
    if (!token || !/^[A-Za-z0-9_-]{43}$/.test(token)) return false;
    return Boolean(this.db.prepare(
      'SELECT id FROM owner_access WHERE id = 1 AND token_hash = ?'
    ).get(hash(token)));
  }

  close(): void {
    this.db.close();
  }
}

export function makeOwnerGuard(ownerAccess: OwnerAccess, abs: AbsClient, config: AppConfig) {
  const requireAuth = makeAuthGuard(config);
  return async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    reply.header('Cache-Control', 'no-store');
    const authorization = request.headers.authorization;
    const bearer = authorization?.match(/^Bearer ([A-Za-z0-9_-]+)$/i)?.[1];
    const token = authorization === undefined ? request.cookies[OWNER_COOKIE_NAME] : bearer;
    if (ownerAccess.hasAccess(token)) return;

    if (authorization === undefined && request.cookies[SESSION_COOKIE_NAME]) {
      await requireAuth(request, reply);
      if (reply.sent) return;
      const session = request.session!;
      if (isAudiobookshelfAdmin(session.user.type)) {
        try {
          if (await abs.sessionIsAdmin(session.absToken, session.user.id)) return;
        } catch {
          reply.code(503).send({ error: 'Audiobookshelf is unavailable' });
          return;
        }
      }
    }
    reply.code(401).send({ error: 'Owner access required' });
  };
}
