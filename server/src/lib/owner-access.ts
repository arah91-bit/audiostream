import { createHash, randomBytes } from 'node:crypto';
import { closeSync, mkdirSync, openSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { FastifyReply, FastifyRequest } from 'fastify';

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

export function makeOwnerGuard(ownerAccess: OwnerAccess) {
  return async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    reply.header('Cache-Control', 'no-store');
    const authorization = request.headers.authorization;
    const bearer = authorization?.match(/^Bearer ([A-Za-z0-9_-]+)$/i)?.[1];
    const token = authorization === undefined ? request.cookies[OWNER_COOKIE_NAME] : bearer;
    if (!ownerAccess.hasAccess(token)) {
      reply.code(401).send({ error: 'Owner access required' });
    }
  };
}
