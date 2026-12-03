import type { DatabaseSync } from 'node:sqlite';
import type { CatalogBook, GrabJob, SavedBook } from '@audiostream/shared';

interface SavedBookRow {
  user_id: string;
  book_id: string;
  book_json: string;
  is_bookmarked: number;
  is_pinned: number;
  pinned_at: number | null;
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
    isPinned: row.is_pinned === 1,
    pinnedAt: row.pinned_at ?? null,
    unstartedGrab,
    savedAt: row.saved_at,
    updatedAt: row.updated_at,
  };
}

const SAVED_COLUMNS =
  'user_id, book_id, book_json, is_bookmarked, is_pinned, pinned_at, grab_job_id, grab_job_json, grab_library_item_id, saved_at, updated_at';

/**
 * Per-user Saved books and unstarted GrabJob persistence backed by SQLite.
 */
export class SavedStore {
  constructor(private readonly db: DatabaseSync) {}

  list(userId: string): SavedBook[] {
    const stmt = this.db.prepare(
      `SELECT ${SAVED_COLUMNS}
       FROM saved_books
       WHERE user_id = ?
       ORDER BY is_pinned DESC, COALESCE(pinned_at, 0) DESC, updated_at DESC, saved_at DESC`
    );
    const rows = stmt.all(userId) as unknown as SavedBookRow[];
    return rows.map(rowToSavedBook);
  }

  get(userId: string, bookId: string): SavedBook | null {
    const stmt = this.db.prepare(
      `SELECT ${SAVED_COLUMNS}
       FROM saved_books
       WHERE user_id = ? AND book_id = ?`
    );
    const row = stmt.get(userId, bookId) as unknown as SavedBookRow | undefined;
    return row ? rowToSavedBook(row) : null;
  }

  getByJobId(userId: string, jobId: string): SavedBook | null {
    const stmt = this.db.prepare(
      `SELECT ${SAVED_COLUMNS}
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

  reconcileUpsert(userId: string, item: SavedBook): SavedBook {
    const existing = this.get(userId, item.id);
    const existingGrab = existing?.unstartedGrab ?? null;
    const incomingGrab = item.unstartedGrab;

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

    const isPinned = item.isPinned ? 1 : 0;
    const pinnedAt = item.isPinned ? (item.pinnedAt ?? item.updatedAt) : null;

    this.db
      .prepare(
        `INSERT INTO saved_books (
           user_id, book_id, book_json, is_bookmarked, is_pinned, pinned_at, grab_job_id, grab_job_json, grab_library_item_id, saved_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(user_id, book_id) DO UPDATE SET
           book_json = excluded.book_json,
           is_bookmarked = excluded.is_bookmarked,
           is_pinned = excluded.is_pinned,
           pinned_at = excluded.pinned_at,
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
        isPinned,
        pinnedAt,
        effectiveGrab?.id ?? null,
        effectiveGrab ? JSON.stringify(effectiveGrab) : null,
        effectiveGrab?.libraryItemId ?? null,
        item.savedAt,
        item.updatedAt
      );
    return this.get(userId, item.id)!;
  }

  setPinned(
    userId: string,
    bookId: string,
    pinned: boolean,
    now = Date.now()
  ): SavedBook | null {
    const existing = this.get(userId, bookId);
    if (!existing) return null;

    this.db
      .prepare(
        `UPDATE saved_books
         SET is_pinned = ?, pinned_at = ?, updated_at = ?
         WHERE user_id = ? AND book_id = ?`
      )
      .run(pinned ? 1 : 0, pinned ? now : null, now, userId, bookId);
    return this.get(userId, bookId);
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
           SET is_bookmarked = 0, is_pinned = 0, pinned_at = NULL, updated_at = ?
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

    if (rows.length === 0) return;

    const now = Date.now();
    for (const row of rows) {
      if (row.is_bookmarked === 1) {
        this.db
          .prepare(
            `UPDATE saved_books
             SET grab_job_id = NULL, grab_job_json = NULL, grab_library_item_id = NULL, updated_at = ?
             WHERE user_id = ? AND book_id = ?`
          )
          .run(now, userId, row.book_id);
      } else {
        this.db
          .prepare(`DELETE FROM saved_books WHERE user_id = ? AND book_id = ?`)
          .run(userId, row.book_id);
      }
    }
  }

  replaceAll(userId: string, items: SavedBook[]): SavedBook[] {
    const deduped = new Map<string, SavedBook>();
    for (const item of items) {
      deduped.set(item.id, item);
    }
    this.db.prepare(`DELETE FROM saved_books WHERE user_id = ?`).run(userId);
    const insert = this.db.prepare(
      `INSERT INTO saved_books (
         user_id, book_id, book_json, is_bookmarked, is_pinned, pinned_at, grab_job_id, grab_job_json, grab_library_item_id, saved_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    for (const item of deduped.values()) {
      insert.run(
        userId,
        item.id,
        JSON.stringify(item.book),
        item.isBookmarked ? 1 : 0,
        item.isPinned ? 1 : 0,
        item.pinnedAt ?? null,
        item.unstartedGrab?.id ?? null,
        item.unstartedGrab ? JSON.stringify(item.unstartedGrab) : null,
        item.unstartedGrab?.libraryItemId ?? null,
        item.savedAt,
        item.updatedAt
      );
    }
    return this.list(userId);
  }
}
