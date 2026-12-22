import type { DatabaseSync } from 'node:sqlite';
import { applyReadyGrabToBook, type CatalogBook, type GrabJob, type SavedBook } from '@audiostream/shared';

import type { QueueStore } from './queue-store.js';
import type { Edition } from '@audiostream/shared';

interface SavedBookRow {
  release_at?: number | null;
  user_id: string;
  book_id: string;
  book_json: string;
  is_bookmarked: number;
  grab_job_id: string | null;
  grab_job_json: string | null;
  grab_library_item_id: string | null;
  saved_at: number;
  updated_at: number;
  bookmark_updated_at: number | null;
}

function rowToSavedBook(row: SavedBookRow): SavedBook {
  const book = JSON.parse(row.book_json) as CatalogBook;
  const unstartedGrab = row.grab_job_json
    ? (JSON.parse(row.grab_job_json) as GrabJob)
    : null;
  return {
    id: row.book_id,
    ...(row.release_at != null ? { queueOnReleaseAt: row.release_at } : {}),
    book: applyReadyGrabToBook(book, unstartedGrab),
    isBookmarked: row.is_bookmarked === 1,
    unstartedGrab,
    savedAt: row.saved_at,
    updatedAt: row.updated_at,
    ...(row.bookmark_updated_at === null ? {} : { bookmarkUpdatedAt: row.bookmark_updated_at }),
  };
}

/**
 * Per-user Saved books and unstarted GrabJob persistence backed by SQLite.
 */
export class SavedStore {
  constructor(private readonly db: DatabaseSync) {}

  list(userId: string): SavedBook[] {
    const stmt = this.db.prepare(
      `SELECT saved_books.*, bookmark_updated_at, release_at
       FROM saved_books LEFT JOIN saved_bookmark_actions USING (user_id, book_id)
       LEFT JOIN scheduled_queue USING (user_id, book_id)
       WHERE user_id = ?
       ORDER BY updated_at DESC, saved_at DESC`
    );
    const rows = stmt.all(userId) as unknown as SavedBookRow[];
    return rows.map(rowToSavedBook);
  }

  get(userId: string, bookId: string): SavedBook | null {
    const stmt = this.db.prepare(
      `SELECT saved_books.*, bookmark_updated_at, release_at
       FROM saved_books LEFT JOIN saved_bookmark_actions USING (user_id, book_id)
       LEFT JOIN scheduled_queue USING (user_id, book_id)
       WHERE user_id = ? AND book_id = ?`
    );
    const row = stmt.get(userId, bookId) as unknown as SavedBookRow | undefined;
    return row ? rowToSavedBook(row) : null;
  }

  getByJobId(userId: string, jobId: string): SavedBook | null {
    const stmt = this.db.prepare(
      `SELECT saved_books.*, bookmark_updated_at, release_at
       FROM saved_books LEFT JOIN saved_bookmark_actions USING (user_id, book_id)
       LEFT JOIN scheduled_queue USING (user_id, book_id)
       WHERE user_id = ? AND grab_job_id = ?
       LIMIT 1`
    );
    const row = stmt.get(userId, jobId) as unknown as SavedBookRow | undefined;
    return row ? rowToSavedBook(row) : null;
  }

  bookmark(
    userId: string,
    book: CatalogBook,
    now = Date.now(),
    schedule?: { edition: Edition; releaseAt: number }
  ): SavedBook {
    return this.transaction(() => {
      const lastActionAt = this.bookmarkUpdatedAt(userId, book.id);
      const bookmarkAt = lastActionAt === null ? now : Math.max(now, lastActionAt + 1);
      this.recordBookmarkAction(userId, book.id, bookmarkAt);
      this.db.prepare(
        `INSERT INTO saved_books (
           user_id, book_id, book_json, is_bookmarked, saved_at, updated_at
         ) VALUES (?, ?, ?, 1, ?, ?)
         ON CONFLICT(user_id, book_id) DO UPDATE SET
           book_json = excluded.book_json,
           is_bookmarked = 1,
           updated_at = MAX(saved_books.updated_at, excluded.updated_at)`
      ).run(userId, book.id, JSON.stringify(book), bookmarkAt, bookmarkAt);
      if (schedule) {
        this.db.prepare(`INSERT INTO scheduled_queue VALUES (?, ?, ?, ?)
          ON CONFLICT(user_id, book_id) DO UPDATE SET release_at = excluded.release_at,
          edition_json = excluded.edition_json`)
          .run(userId, book.id, schedule.releaseAt, JSON.stringify(schedule.edition));
      }
      return this.get(userId, book.id)!;
    });
  }

  enqueueReleased(queue: QueueStore, now = Date.now()): void {
    this.transaction(() => {
      const due = this.db.prepare(`SELECT user_id, book_id, book_json, edition_json
        FROM scheduled_queue JOIN saved_books USING (user_id, book_id)
        WHERE release_at <= ? ORDER BY release_at, saved_at, book_id`).all(now);
      for (const row of due) {
        const userId = String(row.user_id);
        queue.append(userId, JSON.parse(String(row.book_json)), JSON.parse(String(row.edition_json)));
        this.db.prepare('DELETE FROM scheduled_queue WHERE user_id = ? AND book_id = ?')
          .run(userId, row.book_id);
      }
    });
  }

  reconcileUpsert(userId: string, item: SavedBook): void {
    this.transaction(() => this.applySnapshot(userId, item));
  }

  private applySnapshot(userId: string, item: SavedBook): void {
    const existing = this.get(userId, item.id);
    const lastActionAt = existing?.bookmarkUpdatedAt ?? this.bookmarkUpdatedAt(userId, item.id);
    // Older clients used the SavedBook timestamp for bookmark edits.
    const bookmarkAt = item.bookmarkUpdatedAt ?? item.updatedAt;
    const acceptsBookmark = item.isBookmarked && Number.isFinite(bookmarkAt) &&
      (lastActionAt === null || bookmarkAt > lastActionAt);
    const acceptsSnapshot = Number.isFinite(item.updatedAt) &&
      (!existing || item.updatedAt > existing.updatedAt);
    if (!acceptsBookmark && !acceptsSnapshot) return;

    const isBookmarked = acceptsBookmark || existing?.isBookmarked === true;
    const existingGrab = existing?.unstartedGrab ?? null;
    let incomingGrab = acceptsSnapshot ? item.unstartedGrab : null;
    if (incomingGrab) {
      const dismissed = this.db.prepare(
        'SELECT 1 FROM dismissed_grabs WHERE user_id = ? AND book_id = ? AND job_id = ?'
      ).get(userId, item.id, incomingGrab.id);
      if (dismissed) {
        if (!isBookmarked) return;
        incomingGrab = null;
      }
    }

    // Never regress a server-resolved 'ready' grab back to a non-terminal client snapshot
    const preserveReadyGrab =
      existingGrab?.status === 'ready' &&
      Boolean(existingGrab.libraryItemId) &&
      incomingGrab !== null &&
      incomingGrab.status !== 'ready';

    const effectiveGrab = preserveReadyGrab
      ? existingGrab
      : (incomingGrab ?? existingGrab);
    if (!isBookmarked && !effectiveGrab) return;
    const book = acceptsSnapshot || !existing ? item.book : existing.book;
    const effectiveBook = applyReadyGrabToBook(book, effectiveGrab);

    this.db
      .prepare(
        `INSERT INTO saved_books (
           user_id, book_id, book_json, is_bookmarked, grab_job_id, grab_job_json, grab_library_item_id, saved_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(user_id, book_id) DO UPDATE SET
           book_json = excluded.book_json,
           is_bookmarked = excluded.is_bookmarked,
           grab_job_id = COALESCE(excluded.grab_job_id, saved_books.grab_job_id),
           grab_job_json = COALESCE(excluded.grab_job_json, saved_books.grab_job_json),
           grab_library_item_id = COALESCE(excluded.grab_library_item_id, saved_books.grab_library_item_id),
           updated_at = excluded.updated_at`
      )
      .run(
        userId,
        item.id,
        JSON.stringify(effectiveBook),
        isBookmarked ? 1 : 0,
        effectiveGrab?.id ?? null,
        effectiveGrab ? JSON.stringify(effectiveGrab) : null,
        effectiveGrab?.libraryItemId ?? null,
        item.savedAt,
        acceptsSnapshot ? item.updatedAt : existing?.updatedAt ?? bookmarkAt
      );
    if (acceptsBookmark) this.recordBookmarkAction(userId, item.id, bookmarkAt);
  }

  unbookmark(
    userId: string,
    bookId: string,
    now?: number
  ): SavedBook | null {
    return this.transaction(() => {
      const lastActionAt = this.bookmarkUpdatedAt(userId, bookId);
      const removedAt = now ?? Math.max(Date.now(), lastActionAt ?? 0);
      if (!Number.isFinite(removedAt) || (lastActionAt !== null && removedAt < lastActionAt)) {
        return this.get(userId, bookId);
      }

      this.recordBookmarkAction(userId, bookId, removedAt);
      this.db.prepare('DELETE FROM scheduled_queue WHERE user_id = ? AND book_id = ?').run(userId, bookId);
      this.db.prepare(
        `UPDATE saved_books SET is_bookmarked = 0, updated_at = MAX(updated_at, ?)
         WHERE user_id = ? AND book_id = ? AND grab_job_id IS NOT NULL`
      ).run(removedAt, userId, bookId);
      this.db.prepare(
        'DELETE FROM saved_books WHERE user_id = ? AND book_id = ? AND grab_job_id IS NULL'
      ).run(userId, bookId);
      return this.get(userId, bookId);
    });
  }

  private bookmarkUpdatedAt(userId: string, bookId: string): number | null {
    const action = this.db.prepare(
      'SELECT bookmark_updated_at FROM saved_bookmark_actions WHERE user_id = ? AND book_id = ?'
    ).get(userId, bookId);
    return action ? Number(action.bookmark_updated_at) : null;
  }

  private recordBookmarkAction(userId: string, bookId: string, timestamp: number): void {
    this.db.prepare(
      `INSERT INTO saved_bookmark_actions (user_id, book_id, bookmark_updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(user_id, book_id) DO UPDATE SET
         bookmark_updated_at = excluded.bookmark_updated_at`
    ).run(userId, bookId, timestamp);
  }

  private transaction<T>(operation: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = operation();
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  upsertGrab(userId: string, book: CatalogBook, job: GrabJob): SavedBook {
    const now = Date.now();
    const nextBook = applyReadyGrabToBook(book, job);

    this.db
      .prepare(
        `INSERT INTO saved_books (
           user_id, book_id, book_json, is_bookmarked, grab_job_id, grab_job_json, grab_library_item_id, saved_at, updated_at
         ) VALUES (?, ?, ?, 0, ?, ?, ?, ?, ?)
         ON CONFLICT(user_id, book_id) DO UPDATE SET
           book_json = excluded.book_json,
           grab_job_id = excluded.grab_job_id,
           grab_job_json = excluded.grab_job_json,
           grab_library_item_id = excluded.grab_library_item_id,
           updated_at = excluded.updated_at`
      )
      .run(
        userId,
        book.id,
        JSON.stringify(nextBook),
        job.id,
        JSON.stringify(job),
        job.libraryItemId,
        now,
        now
      );

    return this.get(userId, book.id)!;
  }

  startGrab(userId: string, book: CatalogBook, job: GrabJob): void {
    this.upsertGrab(userId, book, job);
    this.db.prepare(
      'DELETE FROM dismissed_grabs WHERE user_id = ? AND book_id = ? AND job_id = ?'
    ).run(userId, book.id, job.id);
  }

  updateGrab(userId: string, book: CatalogBook, job: GrabJob): boolean {
    if (this.get(userId, book.id)?.unstartedGrab?.id !== job.id) return false;
    this.upsertGrab(userId, book, job);
    return true;
  }

  dismissGrab(userId: string, bookId: string, jobId: string): void {
    this.transaction(() => {
      const existing = this.get(userId, bookId);
      if (existing?.unstartedGrab?.id === jobId) {
        this.db.prepare(
          'INSERT OR IGNORE INTO dismissed_grabs (user_id, book_id, job_id) VALUES (?, ?, ?)'
        ).run(userId, bookId, jobId);
        this.clearUnstartedGrab(userId, bookId, existing.isBookmarked);
      }
    });
  }

  private clearUnstartedGrab(userId: string, bookId: string, bookmarked: boolean): void {
    if (bookmarked) {
      this.db
        .prepare(
          `UPDATE saved_books
           SET grab_job_id = NULL, grab_job_json = NULL, grab_library_item_id = NULL, updated_at = ?
           WHERE user_id = ? AND book_id = ?`
        )
        .run(Date.now(), userId, bookId);
    } else {
      this.db
        .prepare('DELETE FROM saved_books WHERE user_id = ? AND book_id = ?')
        .run(userId, bookId);
    }
  }

  clearUnstartedGrabByLibraryItemId(
    userId: string,
    libraryItemId: string
  ): void {
    const rows = this.db.prepare(
      `SELECT book_id, grab_job_id FROM saved_books
       WHERE user_id = ? AND grab_library_item_id = ? AND grab_job_id IS NOT NULL`
    ).all(userId, libraryItemId);

    // Starting playback must also suppress stale offline snapshots of this job.
    for (const row of rows) this.dismissGrab(userId, String(row.book_id), String(row.grab_job_id));
  }
}
