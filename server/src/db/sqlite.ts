import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/**
 * Opens a SQLite database at `dbPath` (or `:memory:`) and ensures the schema
 * is initialized.
 */
export function openDatabase(dbPath: string): DatabaseSync {
  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }

  const db = new DatabaseSync(dbPath);
  if (dbPath !== ':memory:') {
    db.exec('PRAGMA journal_mode = WAL;');
  }
  db.exec('PRAGMA foreign_keys = ON;');

  db.exec(`
    CREATE TABLE IF NOT EXISTS excluded_search_sources (
      route TEXT NOT NULL, indexer_id INTEGER NOT NULL, PRIMARY KEY(route,indexer_id)
    );
    CREATE TABLE IF NOT EXISTS indexer_priorities (
      route TEXT NOT NULL CHECK(route IN ('public','personal')),
      indexer_id INTEGER NOT NULL CHECK(indexer_id > 0),
      priority INTEGER NOT NULL CHECK(priority BETWEEN 1 AND 50),
      PRIMARY KEY(route,indexer_id)
    );

    CREATE TABLE IF NOT EXISTS playback_changes (
      user_id TEXT NOT NULL,
      item_id TEXT NOT NULL,
      changed_at INTEGER NOT NULL,
      upstream_version TEXT NOT NULL,
      PRIMARY KEY (user_id, item_id)
    );

    CREATE TABLE IF NOT EXISTS pending_playback_changes (
      user_id TEXT NOT NULL,
      item_id TEXT NOT NULL,
      intent TEXT NOT NULL,
      PRIMARY KEY (user_id, item_id)
    );

    CREATE TABLE IF NOT EXISTS ebook_assets (
      revision TEXT PRIMARY KEY,
      format TEXT NOT NULL,
      bytes BLOB NOT NULL,
      chapters_json TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS reading_positions (
      user_id TEXT NOT NULL,
      book_id TEXT NOT NULL,
      revision TEXT NOT NULL,
      changed_at INTEGER NOT NULL,
      point_json TEXT NOT NULL,
      PRIMARY KEY (user_id, book_id, revision)
    );

    CREATE TABLE IF NOT EXISTS ebook_imports (
      user_id TEXT NOT NULL,
      book_id TEXT NOT NULL,
      book_json TEXT NOT NULL,
      edition_json TEXT NOT NULL,
      status TEXT NOT NULL,
      source TEXT,
      revision TEXT REFERENCES ebook_assets(revision),
      attached_item_id TEXT,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (user_id, book_id)
    );

    CREATE TABLE IF NOT EXISTS user_preferences (
      user_id TEXT PRIMARY KEY,
      theme TEXT NOT NULL DEFAULT 'dark',
      default_speed REAL NOT NULL DEFAULT 1,
      skip_forward_seconds INTEGER NOT NULL DEFAULT 30,
      skip_back_seconds INTEGER NOT NULL DEFAULT 15,
      updated_at INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS saved_books (
      user_id TEXT NOT NULL,
      book_id TEXT NOT NULL,
      book_json TEXT NOT NULL,
      is_bookmarked INTEGER NOT NULL DEFAULT 0,
      grab_job_id TEXT,
      grab_job_json TEXT,
      grab_library_item_id TEXT,
      saved_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (user_id, book_id)
    );

    CREATE INDEX IF NOT EXISTS idx_saved_books_user_grab_item
      ON saved_books (user_id, grab_library_item_id);

    CREATE TABLE IF NOT EXISTS saved_bookmark_actions (
      user_id TEXT NOT NULL,
      book_id TEXT NOT NULL,
      bookmark_updated_at INTEGER NOT NULL,
      PRIMARY KEY (user_id, book_id)
    );

    INSERT OR IGNORE INTO saved_bookmark_actions (user_id, book_id, bookmark_updated_at)
      SELECT user_id, book_id, updated_at FROM saved_books WHERE is_bookmarked = 1;

    CREATE TABLE IF NOT EXISTS dismissed_grabs (
      user_id TEXT NOT NULL,
      book_id TEXT NOT NULL,
      job_id TEXT NOT NULL,
      PRIMARY KEY (user_id, book_id, job_id)
    );

    CREATE TABLE IF NOT EXISTS delivered_grab_failure_alerts (
      delivery_key TEXT PRIMARY KEY
    );

    CREATE TABLE IF NOT EXISTS scheduled_queue (
      user_id TEXT NOT NULL,
      book_id TEXT NOT NULL,
      release_at INTEGER NOT NULL,
      edition_json TEXT NOT NULL,
      PRIMARY KEY (user_id, book_id),
      FOREIGN KEY (user_id, book_id) REFERENCES saved_books(user_id, book_id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_scheduled_queue_release ON scheduled_queue(release_at);

    CREATE TABLE IF NOT EXISTS play_queue (
      user_id TEXT NOT NULL,
      book_id TEXT NOT NULL,
      position INTEGER NOT NULL,
      book_json TEXT NOT NULL,
      edition_json TEXT NOT NULL,
      source TEXT NOT NULL DEFAULT 'manual',
      added_at INTEGER NOT NULL,
      PRIMARY KEY (user_id, book_id)
    );

    CREATE INDEX IF NOT EXISTS idx_play_queue_user_pos
      ON play_queue (user_id, position);

    CREATE TABLE IF NOT EXISTS play_queue_meta (
      user_id TEXT PRIMARY KEY,
      overridden INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL DEFAULT 0
    );
  `);

  return db;
}
