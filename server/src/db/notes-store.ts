import type { DatabaseSync } from 'node:sqlite';
import type { BookNote, BookNoteSyncEntry } from '@audiostream/shared';

export class NotesStore {
  constructor(private readonly db: DatabaseSync) {}

  list(userId: string): BookNote[] {
    return this.db.prepare(`
      SELECT book_id AS bookId, text, updated_at AS updatedAt
      FROM book_notes WHERE user_id = ? AND deleted = 0 ORDER BY book_id
    `).all(userId) as unknown as BookNote[];
  }

  get(userId: string, bookId: string): BookNote | null {
    const row = this.db.prepare(`
      SELECT book_id AS bookId, text, updated_at AS updatedAt
      FROM book_notes WHERE user_id = ? AND book_id = ? AND deleted = 0
    `).get(userId, bookId);
    return row as BookNote | undefined ?? null;
  }

  save(userId: string, bookId: string, text: string, updatedAt = Date.now()): BookNote {
    const revision = this.write(userId, { bookId, text, updatedAt });
    return { bookId, text, updatedAt: revision };
  }

  remove(userId: string, bookId: string, updatedAt = Date.now()): void {
    this.write(userId, { bookId, text: null, updatedAt });
  }

  replaceAll(userId: string, notes: BookNote[], importedAt: number): BookNote[] {
    this.db.prepare(`
      UPDATE book_notes SET text = '', deleted = 1, updated_at = MAX(updated_at, ?)
      WHERE user_id = ?
    `).run(importedAt, userId);
    for (const note of notes) {
      this.write(userId, { ...note, updatedAt: Math.max(note.updatedAt, importedAt) });
    }
    return this.list(userId);
  }

  reconcile(userId: string, entries: BookNoteSyncEntry[]): BookNoteSyncEntry[] {
    const current = this.db.prepare(`
      SELECT book_id AS bookId, CASE WHEN deleted = 1 THEN NULL ELSE text END AS text,
        updated_at AS updatedAt
      FROM book_notes WHERE user_id = ? AND book_id = ?
    `);
    for (const entry of entries) {
      const existing = current.get(userId, entry.bookId) as BookNoteSyncEntry | undefined;
      if (!existing || entry.updatedAt > existing.updatedAt) this.write(userId, entry);
    }
    return [...new Set(entries.map(({ bookId }) => bookId))]
      .map((bookId) => current.get(userId, bookId) as BookNoteSyncEntry);
  }

  private write(userId: string, { bookId, text, updatedAt }: BookNoteSyncEntry): number {
    const row = this.db.prepare(`
      INSERT INTO book_notes (user_id, book_id, text, updated_at, deleted)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(user_id, book_id) DO UPDATE SET
        text = excluded.text, updated_at = MAX(book_notes.updated_at, excluded.updated_at),
        deleted = excluded.deleted
      RETURNING updated_at AS updatedAt
    `).get(userId, bookId, text ?? '', updatedAt, text === null ? 1 : 0) as { updatedAt: number };
    return row.updatedAt;
  }
}
