import type { DatabaseSync } from 'node:sqlite';
import type { CatalogBook } from '@audiostream/shared';
import { upgradeCatalogBookId } from '../services/grouping.js';

type Collection = 'saved_books' | 'play_queue';

export function migrateCatalogIdentities(db: DatabaseSync): void {
  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS legacy_catalog_ids (
        collection TEXT NOT NULL,
        user_id TEXT NOT NULL,
        legacy_id TEXT NOT NULL,
        catalog_id TEXT NOT NULL,
        PRIMARY KEY (collection, user_id, legacy_id)
      )
    `);

    const saveAlias = db.prepare(
      'INSERT OR IGNORE INTO legacy_catalog_ids VALUES (?, ?, ?, ?)'
    );
    for (const collection of ['saved_books', 'play_queue'] as const) {
      const rows = db.prepare(
        `SELECT user_id, book_id, book_json FROM ${collection}
         WHERE book_id NOT GLOB '*[^a-z0-9:]*' AND instr(book_id, '::') > 0`
      ).all();
      const update = db.prepare(
        `UPDATE ${collection} SET book_id = ?, book_json = ? WHERE user_id = ? AND book_id = ?`
      );
      for (const row of rows) {
        const book = JSON.parse(String(row.book_json)) as CatalogBook;
        const upgraded = upgradeCatalogBookId(book);
        if (upgraded.id === book.id || row.book_id !== book.id) continue;

        update.run(upgraded.id, JSON.stringify(upgraded), row.user_id, book.id);
        saveAlias.run(collection, row.user_id, book.id, upgraded.id);
        if (collection === 'saved_books') {
          db.prepare(
            'UPDATE saved_bookmark_actions SET book_id = ? WHERE user_id = ? AND book_id = ?'
          ).run(upgraded.id, row.user_id, book.id);
          db.prepare(
            'UPDATE dismissed_grabs SET book_id = ? WHERE user_id = ? AND book_id = ?'
          ).run(upgraded.id, row.user_id, book.id);
        }
      }
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function resolveLegacyCatalogId(
  db: DatabaseSync,
  collection: Collection,
  userId: string,
  bookId: string
): string {
  const alias = db.prepare(
    `SELECT catalog_id FROM legacy_catalog_ids
     WHERE collection = ? AND user_id = ? AND legacy_id = ?
       AND NOT EXISTS (SELECT 1 FROM ${collection} WHERE user_id = ? AND book_id = ?)`
  ).get(collection, userId, bookId, userId, bookId);
  return alias ? String(alias.catalog_id) : bookId;
}
