import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { migrateCatalogIdentities } from './catalog-identity.js';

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

    CREATE TABLE IF NOT EXISTS user_preferences (
      user_id TEXT PRIMARY KEY,
      theme TEXT NOT NULL DEFAULT 'dark',
      default_speed REAL NOT NULL DEFAULT 1,
      skip_forward_seconds INTEGER NOT NULL DEFAULT 30,
      skip_back_seconds INTEGER NOT NULL DEFAULT 15,
      updated_at INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS discovery_grouping_corrections (
      left_key TEXT NOT NULL,
      right_key TEXT NOT NULL,
      operation TEXT NOT NULL CHECK (operation IN ('combine', 'separate')),
      PRIMARY KEY (left_key, right_key)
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

    CREATE TABLE IF NOT EXISTS ready_notice_receipts (
      user_id TEXT NOT NULL,
      job_id TEXT NOT NULL,
      PRIMARY KEY (user_id, job_id)
    );

    CREATE TABLE IF NOT EXISTS torbox_account_grabs (
      job_id TEXT NOT NULL,
      scope TEXT NOT NULL,
      plan TEXT NOT NULL,
      PRIMARY KEY (job_id, scope)
    );

    CREATE TABLE IF NOT EXISTS torbox_public_grabs (
      job_id TEXT NOT NULL,
      scope TEXT NOT NULL,
      plan TEXT NOT NULL,
      PRIMARY KEY (job_id, scope)
    );

    CREATE TABLE IF NOT EXISTS torbox_recording_routes (
      recording_id TEXT PRIMARY KEY,
      job_id TEXT NOT NULL,
      scope TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS spokarr_manual_grabs (
      job_id TEXT NOT NULL,
      scope TEXT NOT NULL,
      recording TEXT NOT NULL,
      request_key TEXT NOT NULL,
      release_fingerprint TEXT,
      request_id TEXT,
      remote_id TEXT,
      PRIMARY KEY (job_id, scope),
      UNIQUE (scope, request_key)
    );

    CREATE TABLE IF NOT EXISTS personal_grabs (
      job_id TEXT NOT NULL,
      scope TEXT NOT NULL,
      recording TEXT NOT NULL,
      protocol TEXT,
      route_scope TEXT,
      release TEXT,
      payload TEXT,
      remote_id TEXT,
      PRIMARY KEY (job_id, scope)
    );

    CREATE TABLE IF NOT EXISTS personal_grab_fallbacks (
      job_id TEXT NOT NULL,
      scope TEXT NOT NULL,
      recording TEXT NOT NULL,
      cloud_allowed INTEGER NOT NULL DEFAULT 0,
      alternate_route TEXT,
      alternate_scope TEXT,
      PRIMARY KEY (job_id, scope)
    );

    CREATE TABLE IF NOT EXISTS recording_requests (
      id TEXT PRIMARY KEY,
      recording_key TEXT NOT NULL UNIQUE,
      metadata_key TEXT,
      query TEXT NOT NULL,
      title TEXT NOT NULL,
      author TEXT NOT NULL,
      performance TEXT NOT NULL,
      delivery_status TEXT NOT NULL DEFAULT 'pending',
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS saved_recording_requests (
      user_id TEXT NOT NULL,
      book_id TEXT NOT NULL,
      request_id TEXT NOT NULL REFERENCES recording_requests(id),
      PRIMARY KEY (user_id, book_id),
      FOREIGN KEY (user_id, book_id) REFERENCES saved_books(user_id, book_id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS recording_request_resolutions (
      request_id TEXT PRIMARY KEY REFERENCES recording_requests(id),
      library_item_id TEXT
    );

    CREATE TABLE IF NOT EXISTS recording_request_retry_targets (
      request_id TEXT PRIMARY KEY REFERENCES recording_requests(id),
      library_item_id TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS delivered_grab_failure_alerts (
      delivery_key TEXT PRIMARY KEY
    );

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

  migrateCatalogIdentities(db);
  return db;
}
