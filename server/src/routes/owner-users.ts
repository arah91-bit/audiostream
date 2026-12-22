import type { FastifyInstance, FastifyRequest, preHandlerHookHandler } from 'fastify';
import type { DatabaseSync } from 'node:sqlite';
import { startRollout, type SourceListener } from '../lib/session-rollout.js';

type User = SourceListener & { type: string; lastSeen?: number };
type Book = { id: string; title: string; author: string };
type PlayedBook = Book & { seconds: number; lastPlayed: number | null };
export type Listener = {
  id: string;
  username: string;
  disabled: boolean;
  allowExplicit: boolean;
  canEditExplicit: boolean;
  lastSeen: number | null;
};
type LocalOverview = {
  listeners(): Listener[];
  books(): Promise<Book[]>;
  setAccess(id: string, allowed: boolean): void;
};
type Session = {
  id: string;
  userId: string;
  libraryId: string;
  libraryItemId: string;
  displayTitle?: string;
  displayAuthor?: string;
  mediaType: string;
  startedAt: number;
  updatedAt: number;
  timeListening: number;
};

const month = 30 * 86400_000;
const validId = (id: unknown): id is string => typeof id === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(id);
const timestamp = (ms: unknown) =>
  typeof ms === 'number' && Number.isSafeInteger(ms) && ms > 0 && ms <= 8_640_000_000_000_000 ? ms : 0;

export class ListeningSummary {
  private books = new Map<string, PlayedBook>();
  private seconds = 0;
  private recent = 0;
  private last = 0;
  constructor(private readonly since: number) {}

  record(book: Book, seconds: number, changed: number, recent?: number) {
    if (!Number.isFinite(seconds) || seconds <= 0) return;
    const last = timestamp(changed);
    const previous = this.books.get(book.id);
    this.books.set(book.id, {
      ...(previous && (previous.lastPlayed ?? 0) > last ? previous : book),
      seconds: (previous?.seconds ?? 0) + seconds,
      lastPlayed: Math.max(last, previous?.lastPlayed ?? 0) || null,
    });
    this.seconds += seconds;
    this.recent += recent ?? (last >= this.since ? seconds : 0);
    this.last = Math.max(this.last, last);
  }

  view(listener: Listener) {
    const books = Array.from(this.books.values()).sort((a, b) => (b.lastPlayed ?? 0) - (a.lastPlayed ?? 0));
    return {
      ...listener,
      lastSeen: Math.max(listener.lastSeen ?? 0, this.last) || null,
      seconds: this.seconds,
      seconds30d: this.recent,
      bookCount: books.length,
      books,
    };
  }
}

function localListeners(db: DatabaseSync, local: LocalOverview) {
  return async () => {
    const since = Date.now() - month;
    const books = new Map((await local.books()).map((book) => [book.id, book]));
    const entries = db.prepare(`
      SELECT listener, item, sum(listened) AS seconds, max(changed) AS played,
        sum(CASE WHEN changed >= ? THEN listened ELSE 0 END) AS recent
      FROM local_listening_events WHERE listened > 0 GROUP BY listener, item
    `);
    const summaries = new Map<string, ListeningSummary>();
    for (const row of entries.iterate(since)) {
      const id = String(row.listener);
      const summary = summaries.get(id) ?? new ListeningSummary(since);
      const item = String(row.item);
      summary.record(
        books.get(item) ?? { id: item, title: 'Unavailable audiobook', author: '' },
        Number(row.seconds),
        Number(row.played),
        Number(row.recent),
      );
      summaries.set(id, summary);
    }
    return {
      source: 'audiostream',
      canCreate: false,
      users: local
        .listeners()
        .map((listener) => (summaries.get(listener.id) ?? new ListeningSummary(since)).view(listener)),
    };
  };
}

class SourceError extends Error {
  constructor(readonly status = 502) {
    super('Listener source unavailable');
  }
}

// Only the server talks to the installation API. Project users and sessions onto
// an explicit allowlist before any data leaves the owner route.
class Source {
  constructor(private readonly settings: Readonly<Record<string, string>>) {
    if (!settings.absUrl || !settings.absApiKey || !validId(settings.absLibraryId))
      throw new SourceError(503);
  }

  async fetch<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
    const response = await fetch(this.settings.absUrl + '/api/' + path, {
      method,
      redirect: 'error',
      signal: AbortSignal.timeout(12_000),
      headers: {
        Authorization: 'Bearer ' + this.settings.absApiKey,
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new SourceError(response.status);
    }
    return response.json() as Promise<T>;
  }

  async roster() {
    const { users } = await this.fetch<{ users: User[] }>('users');
    if (
      !Array.isArray(users) ||
      users.some(
        (u) =>
          !validId(u.id) ||
          typeof u.username !== 'string' ||
          typeof u.type !== 'string' ||
          typeof u.isActive !== 'boolean' ||
          typeof u.isLocked !== 'boolean' ||
          typeof u.permissions?.accessExplicitContent !== 'boolean',
      )
    )
      throw new SourceError();
    return users;
  }

  async history(id: string) {
    const sessions = new Map<string, { book: Book; seconds: number; played: number }>();
    for (let page = 0; ; page++) {
      const data = await this.fetch<{ total: number; page: number; sessions: Session[]; numPages: number }>(
        'users/' + id + '/listening-sessions?itemsPerPage=500&page=' + page,
      );
      if (
        !Array.isArray(data.sessions) ||
        data.page !== page ||
        !Number.isSafeInteger(data.numPages) ||
        data.numPages < 0 ||
        data.numPages > 10000 ||
        (page + 1 < data.numPages && !data.sessions.length)
      ) {
        throw new SourceError();
      }
      for (const s of data.sessions) {
        if (
          s.userId !== id ||
          s.mediaType !== 'book' ||
          s.libraryId !== this.settings.absLibraryId ||
          !s.id ||
          !s.libraryItemId ||
          !Number.isFinite(s.timeListening) ||
          s.timeListening <= 0
        )
          continue;
        const prev = sessions.get(s.id);
        // A reported session is cumulative and can occur on two pages during live playback.
        if (!prev || s.timeListening >= prev.seconds) {
          sessions.set(s.id, {
            book: {
              id: s.libraryItemId,
              title: s.displayTitle || 'Unavailable audiobook',
              author: s.displayAuthor || '',
            },
            seconds: s.timeListening,
            played: timestamp(s.updatedAt) || timestamp(s.startedAt),
          });
        }
      }
      if (page + 1 >= data.numPages) return sessions;
    }
  }

  async book(id: string): Promise<Book | undefined> {
    if (!validId(id)) return;
    try {
      const item = await this.fetch<{
        id: string;
        libraryId: string;
        mediaType: string;
        media: { metadata: { title: string; authorName?: string } };
      }>('items/' + id + '?expanded=1');
      if (item.id === id && item.mediaType === 'book' && item.libraryId === this.settings.absLibraryId) {
        return { id, title: item.media.metadata.title, author: item.media.metadata.authorName ?? '' };
      }
    } catch (error) {
      if (!(error instanceof SourceError && error.status === 404)) throw error;
    }
  }
}

async function sourceOverview(db: DatabaseSync, source: Source, request: FastifyRequest) {
  const [users, key] = await Promise.all([source.roster(), source.fetch<{ type: string }>('me')]);
  const since = Date.now() - month;
  const receipts =
    db.prepare("SELECT 1 FROM sqlite_master WHERE name='listening_events' AND type='table'").get() &&
    db
      .prepare('PRAGMA table_info(listening_events)')
      .all()
      .some((col) => col.name === 'session_id')
      ? db.prepare(`SELECT session_id, item_id, sum(seconds) AS seconds, max(changed_at) AS played,
        sum(CASE WHEN changed_at>=? THEN seconds ELSE 0 END) AS recent
        FROM listening_events WHERE user_id=? AND seconds>0 GROUP BY session_id,item_id`)
      : undefined;
  const canCreate = key.type === 'root' || key.type === 'admin';
  const titles = new Map<string, Book>();
  const results = [];
  let combined = false;
  for (const u of users) {
    const listener: Listener = {
      id: u.id,
      username: u.username,
      disabled: !u.isActive || u.isLocked,
      allowExplicit: u.permissions.accessExplicitContent,
      lastSeen: timestamp(u.lastSeen) || null,
      canEditExplicit:
        canCreate && (u.type !== 'root' || (canManageRoot(request, u.id) && key.type === 'root')),
    };
    const summary = new ListeningSummary(since);
    try {
      const sessions = await source.history(u.id);
      for (const { book } of sessions.values()) titles.set(book.id, book);
      for (const row of receipts?.all(since, u.id) ?? []) {
        const session = sessions.get(String(row.session_id));
        const id = String(row.item_id);
        if (session) {
          // Receipts are deltas for the same session. Keep the larger measured
          // total if the most recent sync has yet to reach the source history.
          if (session.book.id === id && Number(row.seconds) > session.seconds) {
            session.seconds = Number(row.seconds);
            session.played = Math.max(session.played, Number(row.played));
            combined = true;
          }
          continue;
        }
        const book = titles.get(id) ?? (await source.book(id));
        if (!book) continue;
        titles.set(id, book);
        summary.record(book, Number(row.seconds), Number(row.played), Number(row.recent));
        combined = true;
      }
      for (const { book, seconds, played } of sessions.values()) summary.record(book, seconds, played);
      results.push(summary.view(listener));
    } catch {
      results.push({ ...new ListeningSummary(since).view(listener), historyUnavailable: true });
    }
  }
  return { users: results, source: combined ? 'both' : 'audiobookshelf', canCreate };
}

function canManageRoot(request: FastifyRequest, id: string) {
  // An installation owner may administer the source. For an ABS session
  // check the live root ID instead of trusting a role cached in the cookie.
  return !request.session || request.session.user.id === id;
}

export function registerOwnerUsers(
  app: FastifyInstance,
  preHandler: preHandlerHookHandler,
  db: DatabaseSync,
  settings: () => Readonly<Record<string, string>>,
  local?: LocalOverview,
) {
  const loadLocal = local && localListeners(db, local);
  const connected = () => {
    const config = settings();
    const pinned =
      db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='rollout_source'").get() &&
      db.prepare('SELECT url,library FROM rollout_source WHERE id=1').get();
    if (pinned && (pinned.url !== config.absUrl || pinned.library !== config.absLibraryId))
      throw new SourceError(409);
    return new Source(config);
  };
  app.get('/api/owner/users', { preHandler }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    try {
      return loadLocal ? await loadLocal() : await sourceOverview(db, connected(), request);
    } catch {
      return reply
        .code(503)
        .send({ error: 'Could not load users. Check the library connection and administrator key.' });
    }
  });

  const resync = async (source: Source) => {
    if (!app.sessionRollout) return;
    const { absUrl, absLibraryId } = settings();
    startRollout(db, { absUrl, absLibraryId }, await source.roster());
  };

  app.patch<{ Params: { id: string }; Body: { allowExplicit?: unknown } }>(
    '/api/owner/users/:id/explicit',
    { preHandler, bodyLimit: 1024 },
    async (request, reply) => {
      const { id } = request.params;
      const allowExplicit = request.body?.allowExplicit;
      if (!validId(id) || typeof allowExplicit !== 'boolean' || Object.keys(request.body).length !== 1) {
        return reply.code(400).send({ error: 'Choose whether to allow explicit content.' });
      }
      try {
        if (local) {
          if (!local.listeners().some((listener) => listener.id === id))
            return reply.code(404).send({ error: 'Unknown user.' });
          local.setAccess(id, allowExplicit);
        } else {
          const source = connected();
          const user = (await source.roster()).find((u) => u.id === id);
          if (!user) return reply.code(404).send({ error: 'Unknown user.' });
          if (user.type === 'root' && !canManageRoot(request, id))
            return reply.code(403).send({ error: 'Owner access required.' });
          if (user.permissions.accessExplicitContent !== allowExplicit) {
            const updated = await source.fetch<{ user: User }>('users/' + id, 'PATCH', {
              permissions: { accessExplicitContent: allowExplicit },
            });
            if (
              updated.user?.id !== id ||
              updated.user.permissions?.accessExplicitContent !== allowExplicit
            ) {
              throw new SourceError();
            }
          }
          await resync(source);
        }
        return { allowExplicit };
      } catch (error) {
        if (error instanceof SourceError && error.status === 403)
          return reply.code(403).send({ error: 'Permission denied.' });
        return reply.code(502).send({ error: 'Could not confirm this change. Refresh the users list.' });
      }
    },
  );

  if (!local)
    app.post<{ Body: { username?: unknown; password?: unknown; allowExplicit?: unknown } }>(
      '/api/owner/users',
      { preHandler, bodyLimit: 4096 },
      async (request, reply) => {
        const username = typeof request.body?.username === 'string' ? request.body.username.trim() : '';
        const password = request.body?.password;
        const allowExplicit = request.body?.allowExplicit === undefined ? true : request.body.allowExplicit;
        if (
          !username ||
          username.length > 128 ||
          /[\x00-\x1f\x7f]/.test(username) ||
          typeof password !== 'string' ||
          password.length < 12 ||
          Buffer.byteLength(password) > 72 ||
          password.includes('\0') ||
          typeof allowExplicit !== 'boolean' ||
          Object.keys(request.body).some((key) => !['username', 'password', 'allowExplicit'].includes(key))
        ) {
          return reply
            .code(400)
            .send({ error: 'Check the username, password and explicit content setting.' });
        }
        try {
          const source = connected();
          const normalized = (value: string) => value.normalize('NFKC').toLowerCase();
          if ((await source.roster()).some((u) => normalized(u.username) === normalized(username))) {
            return reply.code(409).send({ error: 'That username is already in use.' });
          }
          const { user } = await source.fetch<{ user: User }>('users', 'POST', {
            username,
            password,
            type: 'user',
            isActive: true,
            permissions: { accessExplicitContent: allowExplicit, accessAllLibraries: false },
            librariesAccessible: [settings().absLibraryId],
          });
          if (
            !validId(user?.id) ||
            user.type !== 'user' ||
            user.username !== username ||
            user.permissions.accessExplicitContent !== allowExplicit ||
            user.permissions.accessAllLibraries !== false ||
            user.librariesAccessible?.length !== 1 ||
            user.librariesAccessible[0] !== settings().absLibraryId
          ) {
            throw new SourceError();
          }
          await resync(source);
          return { ok: true };
        } catch {
          return reply
            .code(502)
            .send({ error: 'Could not confirm account creation. Refresh the users list before retrying.' });
        }
      },
    );
}
