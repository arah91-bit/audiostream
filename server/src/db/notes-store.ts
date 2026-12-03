import type { DatabaseSync } from 'node:sqlite';
import type { BookNote } from '@audiostream/shared';

export class NotesStore {
  constructor(private readonly db: DatabaseSync) {}

  list(userId: string): BookNote[] {
    return this.db.prepare(`
      SELECT book_id AS bookId, text, updated_at AS updatedAt
      FROM book_notes WHERE user_id = ? ORDER BY book_id
    `).all(userId) as unknown as BookNote[];
  }

  get(userId: string, bookId: string): BookNote | null {
    const row = this.db.prepare(`
      SELECT book_id AS bookId, text, updated_at AS updatedAt
      FROM book_notes WHERE user_id = ? AND book_id = ?
    `).get(userId, bookId);
    return row as BookNote | undefined ?? null;
  }

  save(userId: string, bookId: string, text: string, updatedAt = Date.now()): BookNote {
    this.db.prepare(`
      INSERT INTO book_notes (user_id, book_id, text, updated_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(user_id, book_id) DO UPDATE SET text = excluded.text, updated_at = excluded.updated_at
    `).run(userId, bookId, text, updatedAt);
    return { bookId, text, updatedAt };
  }

  remove(userId: string, bookId: string): void {
    this.db.prepare('DELETE FROM book_notes WHERE user_id = ? AND book_id = ?').run(userId, bookId);
  }
}
