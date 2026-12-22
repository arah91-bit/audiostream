import type { DatabaseSync } from 'node:sqlite';
import type { FastifyRequest } from 'fastify';
import type { CatalogBook, Edition, GrabJob, PlayQueueState } from '@audiostream/shared';
import type { SpokarrClient } from '../clients/spokarr.js';
import type { SessionPayload } from '../lib/cookie.js';
import type { Accounts } from './accounts.js';
import type { LocalMedia } from './media.js';

declare module 'fastify' {
  interface FastifyInstance {
    localAccess?: LocalAccess;
  }
  interface FastifyRequest {
    visibleItems?: ReadonlySet<string>;
  }
}

// Never trust a client-supplied "safe" label or an old saved title. For a
// restricted account only the server's current local inventory can grant access.
export class LocalAccess {
  constructor(
    private readonly accounts: Accounts,
    private readonly media: LocalMedia,
    private readonly db: DatabaseSync,
  ) {}

  async authorize(request: FastifyRequest, session: SessionPayload) {
    const listener = session.user.id;
    if (this.accounts.allowsExplicit(listener)) return true;
    const path = request.routeOptions.url ?? '';
    if (path.startsWith('/api/owner/') || path.startsWith('/api/auth/')) return true;
    if (path.startsWith('/api/jobs/')) return false; // External results have no reliable rating.
    const visible = await this.media.nonExplicitIds();
    request.visibleItems = visible;
    const { itemId, sessionId } = request.params as { itemId?: string; sessionId?: string };
    if (itemId !== undefined) return visible.has(itemId);
    if (sessionId !== undefined && path.startsWith('/api/player/session/')) {
      const row = this.db.prepare('SELECT item FROM playback_sessions WHERE listener=? AND id=?').get(listener, sessionId);
      return typeof row?.item === 'string' && visible.has(row.item);
    }
    if (path.startsWith('/api/ebooks/')) {
      const { id } = request.query as { id?: string };
      if (typeof id !== 'string') return false;
      const row = this.db.prepare('SELECT attached_item_id FROM ebook_imports WHERE user_id=? AND book_id=?')
        .get(listener, id);
      return typeof row?.attached_item_id === 'string' && visible.has(row.attached_item_id);
    }
    return true;
  }
}

type BookReference = { book: CatalogBook; edition?: Edition; unstartedGrab?: GrabJob | null };
export function visibleBook(request: FastifyRequest, entry: BookReference): boolean {
  const allowed = request.visibleItems;
  if (!allowed) return true;
  const { book, edition, unstartedGrab } = entry;
  const ids = [book?.libraryItemId, book?.defaultEdition?.libraryItemId, edition?.libraryItemId,
    unstartedGrab?.libraryItemId,
    ...(Array.isArray(book?.editions) ? book.editions.map(e => e?.libraryItemId) : [])].filter(Boolean);
  return ids.length > 0 && ids.every(id => typeof id === 'string' && allowed.has(id));
}

export function visibleQueue(request: FastifyRequest, state: PlayQueueState): PlayQueueState {
  return request.visibleItems ? { ...state, items: state.items.filter(row => visibleBook(request, row)) } : state;
}

export type Discovery = Pick<SpokarrClient, 'discover' | 'search'>;
const localOnly: Discovery = { discover: async () => [], search: async () => [] };
export function discoveryFor(request: FastifyRequest, spokarr: SpokarrClient): Discovery {
  return request.visibleItems ? localOnly : spokarr;
}
