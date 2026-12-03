import type { DatabaseSync } from 'node:sqlite';
import type { CatalogBook, GrabJob, SavedBook } from '@audiostream/shared';

interface SavedBookRow {
  user_id: string;
  book_id: string;
  book_json: string;
  is_bookmarked: number;
  grab_job_id: string | null;
  grab_job_json: string | null;
  grab_library_item_id: string | null;
  saved_at: number;
  updated_at: number;
}

function rowToSavedBook(row: SavedBookRow): SavedBook {
  const book = JSON.parse(row.book_json) as CatalogBook;
  const unstartedGrab = row.grab_job_json
    ? (JSON.parse(row.grab_job_json) as GrabJob)
    : null;
  return {
    id: row.book_id,
    book,
    isBookmarked: row.is_bookmarked === 1,
    unstartedGrab,
    savedAt: row.saved_at,
    updatedAt: row.updated_at,
  };
}

/**
 * Per-user Saved books and unstarted GrabJob persistence backed by SQLite.
 */
export class SavedStore {
  constructor(private readonly db: DatabaseSync) {}

  list(userId: string): SavedBook[] {
    const stmt = this.db.prepare(
      `SELECT user_id, book_id, book_json, is_bookmarked, grab_job_id, grab_job_json, grab_library_item_id, saved_at, updated_at
       FROM saved_books
       WHERE user_id = ?
       ORDER BY updated_at DESC, saved_at DESC`
    );
    const rows = stmt.all(userId) as unknown as SavedBookRow[];
    return rows.map(rowToSavedBook);
  }

  get(userId: string, bookId: string): SavedBook | null {
    const stmt = this.db.prepare(
      `SELECT user_id, book_id, book_json, is_bookmarked, grab_job_id, grab_job_json, grab_library_item_id, saved_at, updated_at
       FROM saved_books
       WHERE user_id = ? AND book_id = ?`
    );
    const row = stmt.get(userId, bookId) as unknown as SavedBookRow | undefined;
    return row ? rowToSavedBook(row) : null;
  }

  getByJobId(userId: string, jobId: string): SavedBook | null {
    const stmt = this.db.prepare(
      `SELECT user_id, book_id, book_json, is_bookmarked, grab_job_id, grab_job_json, grab_library_item_id, saved_at, updated_at
       FROM saved_books
       WHERE user_id = ? AND grab_job_id = ?
       LIMIT 1`
    );
    const row = stmt.get(userId, jobId) as unknown as SavedBookRow | undefined;
    return row ? rowToSavedBook(row) : null;
  }

  bookmark(
    userId: string,
    book: CatalogBook,
    now = Date.now()
  ): SavedBook {
    const stmt = this.db.prepare(
      `INSERT INTO saved_books (
         user_id, book_id, book_json, is_bookmarked, saved_at, updated_at
       ) VALUES (?, ?, ?, 1, ?, ?)
       ON CONFLICT(user_id, book_id) DO UPDATE SET
         book_json = excluded.book_json,
         is_bookmarked = 1,
         updated_at = excluded.updated_at`
    );
    stmt.run(userId, book.id, JSON.stringify(book), now, now);
    return this.get(userId, book.id)!;
  }

  reconcileUpsert(userId: string, item: SavedBook): void {
    const existing = this.get(userId, item.id);
    const existingGrab = existing?.unstartedGrab ?? null;
    let incomingGrab = item.unstartedGrab;
    if (incomingGrab) {
      const dismissed = this.db.prepare(
        'SELECT 1 FROM dismissed_grabs WHERE user_id = ? AND book_id = ? AND job_id = ?'
      ).get(userId, item.id, incomingGrab.id);
      if (dismissed) {
        if (!item.isBookmarked) return;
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
    const effectiveBook: CatalogBook =
      effectiveGrab?.libraryItemId && !item.book.libraryItemId
        ? {
            ...item.book,
            inLibrary: true,
            libraryItemId: effectiveGrab.libraryItemId,
          }
        : item.book;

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
        item.isBookmarked ? 1 : 0,
        effectiveGrab?.id ?? null,
        effectiveGrab ? JSON.stringify(effectiveGrab) : null,
        effectiveGrab?.libraryItemId ?? null,
        item.savedAt,
        item.updatedAt
      );
  }

  unbookmark(
    userId: string,
    bookId: string,
    now = Date.now()
  ): SavedBook | null {
    const existing = this.get(userId, bookId);
    if (!existing) return null;

    if (existing.unstartedGrab) {
      this.db
        .prepare(
          `UPDATE saved_books
           SET is_bookmarked = 0, updated_at = ?
           WHERE user_id = ? AND book_id = ?`
        )
        .run(now, userId, bookId);
      return this.get(userId, bookId);
    }

    this.db
      .prepare(`DELETE FROM saved_books WHERE user_id = ? AND book_id = ?`)
      .run(userId, bookId);
    return null;
  }

  upsertGrab(userId: string, book: CatalogBook, job: GrabJob): SavedBook {
    const now = Date.now();
    const nextBook: CatalogBook =
      job.libraryItemId && !book.libraryItemId
        ? { ...book, inLibrary: true, libraryItemId: job.libraryItemId }
        : book;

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
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const existing = this.get(userId, bookId);
      if (existing?.unstartedGrab?.id === jobId) {
        this.db.prepare(
          'INSERT OR IGNORE INTO dismissed_grabs (user_id, book_id, job_id) VALUES (?, ?, ?)'
        ).run(userId, bookId, jobId);
        this.clearUnstartedGrab(userId, bookId, existing.isBookmarked);
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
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
    const rows = this.db
      .prepare(
        `SELECT user_id, book_id, is_bookmarked
         FROM saved_books
         WHERE user_id = ? AND grab_library_item_id = ?`
      )
      .all(userId, libraryItemId) as unknown as Pick<
      SavedBookRow,
      'user_id' | 'book_id' | 'is_bookmarked'
    >[];

    for (const row of rows) {
      this.clearUnstartedGrab(userId, row.book_id, row.is_bookmarked === 1);
    }
  }
}
