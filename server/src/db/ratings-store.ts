import type { DatabaseSync } from 'node:sqlite';
import type { BookRating } from '@audiostream/shared';

interface BookRatingRow {
  book_id: string;
  rating: number;
  updated_at: number;
}

function rowToRating(row: BookRatingRow): BookRating {
  return {
    bookId: row.book_id,
    rating: row.rating,
    updatedAt: row.updated_at,
  };
}

/**
 * Per-user personal 1-5 star ratings backed by SQLite.
 */
export class RatingsStore {
  constructor(private readonly db: DatabaseSync) {}

  list(userId: string): BookRating[] {
    const rows = this.db
      .prepare(
        `SELECT book_id, rating, updated_at
         FROM book_ratings
         WHERE user_id = ?
         ORDER BY updated_at DESC`
      )
      .all(userId) as unknown as BookRatingRow[];
    return rows.map(rowToRating);
  }

  get(userId: string, bookId: string): BookRating | null {
    const row = this.db
      .prepare(
        `SELECT book_id, rating, updated_at
         FROM book_ratings
         WHERE user_id = ? AND book_id = ?`
      )
      .get(userId, bookId) as unknown as BookRatingRow | undefined;
    return row ? rowToRating(row) : null;
  }

  set(userId: string, bookId: string, rating: number, updatedAt = Date.now()): BookRating {
    this.db
      .prepare(
        `INSERT INTO book_ratings (user_id, book_id, rating, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(user_id, book_id) DO UPDATE SET
           rating = excluded.rating,
           updated_at = excluded.updated_at`
      )
      .run(userId, bookId, rating, updatedAt);
    return { bookId, rating, updatedAt };
  }

  remove(userId: string, bookId: string): boolean {
    const result = this.db
      .prepare(`DELETE FROM book_ratings WHERE user_id = ? AND book_id = ?`)
      .run(userId, bookId);
    return Number(result.changes) > 0;
  }

  replaceAll(userId: string, ratings: BookRating[]): BookRating[] {
    const deduped = new Map<string, BookRating>();
    for (const entry of ratings) {
      deduped.set(entry.bookId, entry);
    }
    this.db.prepare(`DELETE FROM book_ratings WHERE user_id = ?`).run(userId);
    const insert = this.db.prepare(
      `INSERT INTO book_ratings (user_id, book_id, rating, updated_at)
       VALUES (?, ?, ?, ?)`
    );
    for (const entry of deduped.values()) {
      insert.run(userId, entry.bookId, entry.rating, entry.updatedAt);
    }
    return this.list(userId);
  }
}
