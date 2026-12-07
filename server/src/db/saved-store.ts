import type { DatabaseSync } from 'node:sqlite';
import { applyReadyGrabToBook, grabMatchesEdition, type CatalogBook, type GrabJob, type SavedBook, type RecordingRequestDelivery } from '@audiostream/shared';
import { upgradeCatalogBookId, withEditionIds } from '../services/grouping.js';
import { resolveLegacyCatalogId } from './catalog-identity.js';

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
  bookmark_updated_at: number | null;
  request_id: string | null;
  performance: string | null;
  delivery_status: RecordingRequestDelivery | null;
}

function rowToSavedBook(row: SavedBookRow): SavedBook {
  const book = JSON.parse(row.book_json) as CatalogBook;
  const unstartedGrab = row.grab_job_json
    ? (JSON.parse(row.grab_job_json) as GrabJob)
    : null;
  return {
    id: row.book_id,
    book: withEditionIds(applyReadyGrabToBook(book, unstartedGrab)),
    isBookmarked: row.is_bookmarked === 1,
    unstartedGrab,
    ...(row.request_id && row.delivery_status ? {
      recordingRequest: {
        id: row.request_id,
        performance: row.performance ?? '',
        deliveryStatus: row.delivery_status,
      },
    } : {}),
    savedAt: row.saved_at,
    updatedAt: row.updated_at,
    ...(row.bookmark_updated_at === null ? {} : { bookmarkUpdatedAt: row.bookmark_updated_at }),
  };
}

const savedBookSelection = `
  SELECT saved_books.*, bookmark_updated_at, request_id, performance, delivery_status
  FROM saved_books
  LEFT JOIN saved_bookmark_actions USING (user_id, book_id)
  LEFT JOIN saved_recording_requests USING (user_id, book_id)
  LEFT JOIN recording_requests ON recording_requests.id = request_id
`;

/**
 * Per-user Saved books and unstarted GrabJob persistence backed by SQLite.
 */
export class SavedStore {
  constructor(private readonly db: DatabaseSync) {}

  list(userId: string): SavedBook[] {
    const stmt = this.db.prepare(
      `${savedBookSelection}
       WHERE user_id = ?
       ORDER BY updated_at DESC, saved_at DESC`
    );
    const rows = stmt.all(userId) as unknown as SavedBookRow[];
    return rows.map(rowToSavedBook);
  }

  get(userId: string, bookId: string): SavedBook | null {
    const stmt = this.db.prepare(
      `${savedBookSelection}
       WHERE user_id = ? AND book_id = ?`
    );
    const row = stmt.get(userId, bookId) as unknown as SavedBookRow | undefined;
    return row ? rowToSavedBook(row) : null;
  }

  getByJobId(userId: string, jobId: string): SavedBook | null {
    const stmt = this.db.prepare(
      `${savedBookSelection}
       WHERE user_id = ? AND grab_job_id = ?
       LIMIT 1`
    );
    const row = stmt.get(userId, jobId) as unknown as SavedBookRow | undefined;
    return row ? rowToSavedBook(row) : null;
  }

  listByJobId(jobId: string): { userId: string; item: SavedBook }[] {
    const rows = this.db.prepare(
      `${savedBookSelection} WHERE grab_job_id = ?`
    ).all(jobId) as unknown as SavedBookRow[];
    return rows.map((row) => ({ userId: row.user_id, item: rowToSavedBook(row) }));
  }

  pendingPersonalGrabs(): GrabJob[] {
    return this.pendingGrabs('grab-personal-%');
  }

  pendingTorboxGrabs(): GrabJob[] {
    return this.pendingGrabs('grab-torbox-%');
  }

  private pendingGrabs(pattern: string): GrabJob[] {
    const rows = this.db.prepare(`
      SELECT DISTINCT grab_job_json FROM saved_books
      WHERE grab_job_id LIKE ? AND grab_job_json IS NOT NULL
    `).all(pattern) as { grab_job_json: string }[];
    return rows.map(({ grab_job_json }) => JSON.parse(grab_job_json) as GrabJob)
      .filter(({ status }) => status === 'searching' || status === 'downloading' || status === 'processing');
  }

  pendingLibrivoxGrabs(): GrabJob[] {
    const rows = this.db.prepare(`
      SELECT DISTINCT grab_job_json FROM saved_books
      WHERE grab_job_id LIKE 'grab-librivox-%' AND grab_job_json IS NOT NULL
    `).all() as { grab_job_json: string }[];
    return rows.map(({ grab_job_json }) => JSON.parse(grab_job_json) as GrabJob).filter(({ id, source, status }) =>
      source?.provider === 'librivox' && /^\d{1,16}$/.test(source.recordingId) &&
      id === `grab-librivox-${source.recordingId}` &&
      (status === 'searching' || status === 'downloading' || status === 'processing'));
  }

  bookmark(
    userId: string,
    incomingBook: CatalogBook,
    now = Date.now()
  ): SavedBook {
    const book = upgradeCatalogBookId(incomingBook);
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
      return this.get(userId, book.id)!;
    });
  }

  reconcileUpsert(userId: string, item: SavedBook): void {
    const book = upgradeCatalogBookId(item.book);
    const snapshot = book === item.book ? item : { ...item, id: book.id, book };
    this.transaction(() => {
      // An orphaned tombstone can predate the identity migration and have no alias.
      let tombstoneId = snapshot.id;
      if (book !== item.book && item.id === item.book.id) {
        const resolved = resolveLegacyCatalogId(this.db, 'saved_books', userId, item.id);
        if (resolved === item.id || resolved === snapshot.id) tombstoneId = item.id;
      }
      this.applySnapshot(userId, snapshot, tombstoneId);
    });
  }

  private applySnapshot(userId: string, item: SavedBook, tombstoneId: string): void {
    const existing = this.get(userId, item.id);
    const lastActionAt = Math.max(
      existing?.bookmarkUpdatedAt ?? this.bookmarkUpdatedAt(userId, item.id) ?? -Infinity,
      tombstoneId === item.id ? -Infinity : this.bookmarkUpdatedAt(userId, tombstoneId) ?? -Infinity
    );
    // Older clients used the SavedBook timestamp for bookmark edits.
    const bookmarkAt = item.bookmarkUpdatedAt ?? item.updatedAt;
    const acceptsBookmark = item.isBookmarked && Number.isFinite(bookmarkAt) &&
      bookmarkAt > lastActionAt;
    const acceptsSnapshot = Number.isFinite(item.updatedAt) &&
      (!existing || item.updatedAt > existing.updatedAt);
    if (!acceptsBookmark && !acceptsSnapshot) return;

    const isBookmarked = acceptsBookmark || existing?.isBookmarked === true;
    const existingGrab = existing?.unstartedGrab ?? null;
    let incomingGrab = acceptsSnapshot ? item.unstartedGrab : null;
    if (incomingGrab) {
      const dismissed = this.db.prepare(
        'SELECT 1 FROM dismissed_grabs WHERE user_id = ? AND book_id IN (?, ?) AND job_id = ?'
      ).get(userId, item.id, tombstoneId, incomingGrab.id);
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
    incomingId: string,
    now?: number
  ): SavedBook | null {
    return this.transaction(() => {
      const bookId = resolveLegacyCatalogId(this.db, 'saved_books', userId, incomingId);
      const lastActionAt = this.bookmarkUpdatedAt(userId, bookId);
      const removedAt = now ?? Math.max(Date.now(), lastActionAt ?? 0);
      if (!Number.isFinite(removedAt) || (lastActionAt !== null && removedAt < lastActionAt)) {
        return this.get(userId, bookId);
      }

      this.recordBookmarkAction(userId, bookId, removedAt);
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

  upsertGrab(userId: string, incomingBook: CatalogBook, job: GrabJob): SavedBook {
    const book = upgradeCatalogBookId(incomingBook);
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
    const saved = this.upsertGrab(userId, book, job);
    this.db.prepare(
      'DELETE FROM dismissed_grabs WHERE user_id = ? AND book_id = ? AND job_id = ?'
    ).run(userId, saved.id, job.id);
  }

  updateGrab(userId: string, book: CatalogBook, job: GrabJob): boolean {
    const currentBook = upgradeCatalogBookId(book);
    const previous = this.get(userId, currentBook.id)?.unstartedGrab;
    if (previous?.id !== job.id) return false;
    if (previous.source?.provider === 'audiobookdb' && previous.status === 'ready' &&
        previous.libraryItemId && job.status !== 'ready') {
      const clearLink = (edition: CatalogBook['defaultEdition']) =>
        edition.libraryItemId === previous.libraryItemId && grabMatchesEdition(previous, edition)
          ? { ...edition, libraryItemId: null } : edition;
      const defaultEdition = clearLink(currentBook.defaultEdition);
      const editions = currentBook.editions.map(clearLink);
      const libraryItemId = currentBook.libraryItemId !== previous.libraryItemId ? currentBook.libraryItemId
        : defaultEdition.libraryItemId ?? editions.find((edition) => edition.libraryItemId)?.libraryItemId ?? null;
      this.upsertGrab(userId, { ...currentBook, defaultEdition, editions, libraryItemId, inLibrary: Boolean(libraryItemId) }, job);
    } else {
      this.upsertGrab(userId, currentBook, job);
    }
    return true;
  }

  claimReadyNotice(userId: string, incomingId: string, jobId: string, started = false): boolean {
    return this.transaction(() => {
      const bookId = resolveLegacyCatalogId(this.db, 'saved_books', userId, incomingId);
      const item = this.get(userId, bookId);
      const job = item?.unstartedGrab;
      if (!item || job?.id !== jobId || job.status !== 'ready' || !job.libraryItemId) return false;
      const claimed = this.recordReadyNotice(userId, jobId);
      if (started) this.finishGrab(userId, bookId, jobId, item.isBookmarked);
      return claimed;
    });
  }

  private recordReadyNotice(userId: string, jobId: string): boolean {
    const result = this.db.prepare(
      'INSERT OR IGNORE INTO ready_notice_receipts (user_id, job_id) VALUES (?, ?)'
    ).run(userId, jobId);
    return Number(result.changes) > 0;
  }

  dismissGrab(userId: string, incomingId: string, jobId: string): void {
    this.transaction(() => {
      const bookId = resolveLegacyCatalogId(this.db, 'saved_books', userId, incomingId);
      const existing = this.get(userId, bookId);
      if (existing?.unstartedGrab?.id === jobId) {
        this.finishGrab(userId, bookId, jobId, existing.isBookmarked);
      }
    });
  }

  private finishGrab(userId: string, bookId: string, jobId: string, bookmarked: boolean): void {
    this.db.prepare(
      'INSERT OR IGNORE INTO dismissed_grabs (user_id, book_id, job_id) VALUES (?, ?, ?)'
    ).run(userId, bookId, jobId);
    this.clearUnstartedGrab(userId, bookId, bookmarked);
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
        `SELECT user_id, book_id, is_bookmarked, grab_job_id
         FROM saved_books
         WHERE user_id = ? AND grab_library_item_id = ?`
      )
      .all(userId, libraryItemId) as unknown as Pick<
      SavedBookRow,
      'user_id' | 'book_id' | 'is_bookmarked' | 'grab_job_id'
    >[];

    this.transaction(() => {
      for (const row of rows) {
        if (!row.grab_job_id) continue;
        this.recordReadyNotice(userId, row.grab_job_id);
        this.finishGrab(userId, row.book_id, row.grab_job_id, row.is_bookmarked === 1);
      }
    });
  }
}
