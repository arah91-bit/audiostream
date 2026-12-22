import type { DatabaseSync } from 'node:sqlite';
import type {
  CatalogBook,
  Edition,
  PlayQueueItem,
  PlayQueueSource,
  PlayQueueState,
} from '@audiostream/shared';

import { upgradeCatalogBookId } from '../services/grouping.js';
import { resolveLegacyCatalogId } from './catalog-identity.js';

interface PlayQueueRow {
  book_id: string;
  position: number;
  book_json: string;
  edition_json: string;
  source: string;
  added_at: number;
}

interface PlayQueueMetaRow {
  overridden: number;
  updated_at: number;
}

function rowToItem(row: PlayQueueRow): PlayQueueItem {
  return {
    book: JSON.parse(row.book_json) as CatalogBook,
    edition: JSON.parse(row.edition_json) as Edition,
    addedAt: row.added_at,
    source: row.source === 'series' ? 'series' : 'manual',
  };
}

/**
 * Per-user Play Queue persistence backed by SQLite.
 */
export class QueueStore {
  constructor(private readonly db: DatabaseSync) {}

  getState(userId: string): PlayQueueState {
    const rows = this.db
      .prepare(
        `SELECT book_id, position, book_json, edition_json, source, added_at
         FROM play_queue
         WHERE user_id = ?
         ORDER BY position ASC`
      )
      .all(userId) as unknown as PlayQueueRow[];

    const meta = this.db
      .prepare(
        `SELECT overridden, updated_at
         FROM play_queue_meta
         WHERE user_id = ?`
      )
      .get(userId) as unknown as PlayQueueMetaRow | undefined;

    return {
      items: rows.map(rowToItem),
      overridden: meta?.overridden === 1,
      updatedAt: meta?.updated_at ?? 0,
    };
  }

  private setMeta(userId: string, overridden: boolean, now = Date.now()): void {
    this.db
      .prepare(
        `INSERT INTO play_queue_meta (user_id, overridden, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(user_id) DO UPDATE SET
           overridden = excluded.overridden,
           updated_at = MAX(play_queue_meta.updated_at + 1, excluded.updated_at)`
      )
      .run(userId, overridden ? 1 : 0, now);
  }

  append(
    userId: string,
    incomingBook: CatalogBook,
    edition: Edition = incomingBook.defaultEdition,
    source: PlayQueueSource = 'manual'
  ): PlayQueueState {
    const book = upgradeCatalogBookId(incomingBook);
    const existing = this.db
      .prepare(
        `SELECT book_id FROM play_queue WHERE user_id = ? AND book_id = ?`
      )
      .get(userId, book.id);

    const now = Date.now();
    if (!existing) {
      const maxRow = this.db
        .prepare(
          `SELECT COALESCE(MAX(position), -1) AS max_pos
           FROM play_queue
           WHERE user_id = ?`
        )
        .get(userId) as unknown as { max_pos: number };

      this.db
        .prepare(
          `INSERT INTO play_queue (
             user_id, book_id, position, book_json, edition_json, source, added_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          userId,
          book.id,
          maxRow.max_pos + 1,
          JSON.stringify(book),
          JSON.stringify(edition),
          source,
          now
        );
    }

    if (source === 'manual') {
      this.setMeta(userId, true, now);
    } else {
      const current = this.getState(userId);
      this.setMeta(userId, current.overridden, now);
    }

    return this.getState(userId);
  }

  replace(
    userId: string,
    items: PlayQueueItem[],
    overridden: boolean,
    now = Date.now()
  ): PlayQueueState {
    const seen = new Set<string>();
    const deduped: PlayQueueItem[] = [];
    for (const item of items) {
      const book = upgradeCatalogBookId(item.book);
      if (seen.has(book.id)) continue;
      seen.add(book.id);
      deduped.push({ ...item, book });
    }

    this.db.exec('SAVEPOINT queue_replace');
    try {
      this.db
        .prepare(`DELETE FROM play_queue WHERE user_id = ?`)
        .run(userId);

      const insert = this.db.prepare(
        `INSERT INTO play_queue (
           user_id, book_id, position, book_json, edition_json, source, added_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?)`
      );

      deduped.forEach((item, index) => {
        insert.run(
          userId,
          item.book.id,
          index,
          JSON.stringify(item.book),
          JSON.stringify(item.edition ?? item.book.defaultEdition),
          item.source === 'series' ? 'series' : 'manual',
          item.addedAt || now
        );
      });

      this.setMeta(userId, overridden, now);
      this.db.exec('RELEASE SAVEPOINT queue_replace');
    } catch (err) {
      this.db.exec('ROLLBACK TO SAVEPOINT queue_replace');
      this.db.exec('RELEASE SAVEPOINT queue_replace');
      throw err;
    }

    return this.getState(userId);
  }

  remove(
    userId: string,
    incomingId: string,
    markOverridden = true
  ): PlayQueueState {
    const now = Date.now();
    const bookId = resolveLegacyCatalogId(this.db, 'play_queue', userId, incomingId);
    this.db
      .prepare(`DELETE FROM play_queue WHERE user_id = ? AND book_id = ?`)
      .run(userId, bookId);

    const remaining = this.db
      .prepare(
        `SELECT book_id FROM play_queue WHERE user_id = ? ORDER BY position ASC`
      )
      .all(userId) as unknown as { book_id: string }[];

    const updatePos = this.db.prepare(
      `UPDATE play_queue SET position = ? WHERE user_id = ? AND book_id = ?`
    );
    remaining.forEach((row, index) => {
      updatePos.run(index, userId, row.book_id);
    });

    if (markOverridden) {
      this.setMeta(userId, true, now);
    } else {
      const current = this.getState(userId);
      this.setMeta(userId, current.overridden, now);
    }

    return this.getState(userId);
  }

  clear(userId: string, overridden = true): PlayQueueState {
    const now = Date.now();
    this.db.prepare(`DELETE FROM play_queue WHERE user_id = ?`).run(userId);
    this.setMeta(userId, overridden, now);
    return this.getState(userId);
  }
}
