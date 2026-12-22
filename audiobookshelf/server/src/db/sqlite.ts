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
    CREATE TABLE IF NOT EXISTS browse_feeds (
      listener TEXT PRIMARY KEY, baseline REAL NOT NULL, revision INTEGER NOT NULL, sections TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS listening_events (
      user_id TEXT NOT NULL, session_id TEXT NOT NULL, changed_at INTEGER NOT NULL,
      item_id TEXT NOT NULL, seconds REAL NOT NULL, received_at INTEGER NOT NULL,
      PRIMARY KEY(user_id,session_id,changed_at)
    );
    CREATE INDEX IF NOT EXISTS listening_events_received ON listening_events(received_at);
    CREATE TABLE IF NOT EXISTS acquisition_history (
      id TEXT NOT NULL, status TEXT NOT NULL, title TEXT NOT NULL, message TEXT, updated INTEGER NOT NULL,
      PRIMARY KEY(id,status)
    );

    CREATE TABLE IF NOT EXISTS listener_reports (
      id INTEGER PRIMARY KEY, user_id TEXT NOT NULL, title TEXT NOT NULL, recording TEXT NOT NULL,
      position REAL, message TEXT NOT NULL, version TEXT NOT NULL, created_at INTEGER NOT NULL,
      resolved_at INTEGER
    );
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

    CREATE TABLE IF NOT EXISTS attached_ebooks (
      item_id TEXT PRIMARY KEY,
      revision TEXT NOT NULL REFERENCES ebook_assets(revision)
    );

    CREATE TABLE IF NOT EXISTS passage_maps (
      item_id TEXT NOT NULL,
      ebook_revision TEXT NOT NULL,
      audio_revision TEXT NOT NULL,
      anchors_json TEXT NOT NULL,
      PRIMARY KEY (item_id, ebook_revision, audio_revision)
    );

    CREATE TABLE IF NOT EXISTS passage_positions (
      user_id TEXT NOT NULL,
      book_id TEXT NOT NULL,
      ebook_revision TEXT NOT NULL,
      kind TEXT NOT NULL,
      value REAL NOT NULL,
      changed_at INTEGER NOT NULL,
      PRIMARY KEY (user_id, book_id, ebook_revision)
    );

    CREATE TABLE IF NOT EXISTS user_preferences (
      user_id TEXT PRIMARY KEY,
      theme TEXT NOT NULL DEFAULT 'dark',
      default_speed REAL NOT NULL DEFAULT 1,
      skip_forward_seconds INTEGER NOT NULL DEFAULT 30,
      skip_back_seconds INTEGER NOT NULL DEFAULT 15,
      auto_finish_near_end INTEGER NOT NULL DEFAULT 1,
      auto_download_next_on_wifi INTEGER NOT NULL DEFAULT 0,
      auto_remove_finished_download INTEGER NOT NULL DEFAULT 0,
      adjust_remaining_time_for_speed INTEGER NOT NULL DEFAULT 1,
      sleep_timer_json TEXT,
      audio_processing_json TEXT,
      player_toolbar_json TEXT,
      auto_rewind_json TEXT,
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
      is_pinned INTEGER NOT NULL DEFAULT 0,
      pinned_at INTEGER,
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

    CREATE TABLE IF NOT EXISTS recording_request_schedule (
      request_id TEXT PRIMARY KEY REFERENCES recording_requests(id),
      release_at INTEGER,
      next_attempt_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS recording_request_retry_targets (
      request_id TEXT PRIMARY KEY REFERENCES recording_requests(id),
      library_item_id TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS delivered_grab_failure_alerts (
      delivery_key TEXT PRIMARY KEY
    );

    CREATE TABLE IF NOT EXISTS book_notes (
      user_id TEXT NOT NULL,
      book_id TEXT NOT NULL,
      text TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      deleted INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (user_id, book_id)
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

    CREATE TABLE IF NOT EXISTS user_book_settings (
      user_id TEXT NOT NULL,
      library_item_id TEXT NOT NULL,
      playback_speed REAL,
      updated_at INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (user_id, library_item_id)
    );

    CREATE TABLE IF NOT EXISTS book_ratings (
      user_id TEXT NOT NULL,
      book_id TEXT NOT NULL,
      rating INTEGER NOT NULL CHECK (rating >= 1 AND rating <= 5),
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (user_id, book_id)
    );

    CREATE TABLE IF NOT EXISTS series_character_notes (
      user_id TEXT NOT NULL,
      id TEXT NOT NULL,
      series_key TEXT NOT NULL,
      series_name TEXT NOT NULL,
      character_name TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT '',
      notes TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (user_id, id)
    );

    CREATE INDEX IF NOT EXISTS idx_series_notes_user_series
      ON series_character_notes (user_id, series_key, updated_at DESC);
  `);

  if (!db.prepare("SELECT 1 FROM pragma_table_info('saved_recording_requests') WHERE name='hidden'").get()) {
    db.exec('ALTER TABLE saved_recording_requests ADD COLUMN hidden INTEGER NOT NULL DEFAULT 0');
  }
  if (!db.prepare("SELECT 1 FROM pragma_table_info('personal_grabs') WHERE name='verify_narrators'").get()) {
    db.exec('ALTER TABLE personal_grabs ADD COLUMN verify_narrators INTEGER NOT NULL DEFAULT 0');
  }
  if (!db.prepare("SELECT 1 FROM pragma_table_info('personal_grabs') WHERE name='rejected_releases'").get()) {
    db.exec("ALTER TABLE personal_grabs ADD COLUMN rejected_releases TEXT NOT NULL DEFAULT '[]'");
  }
  migrateCatalogIdentities(db);
  const terminal = "json_extract(grab_job_json, '$.status') IN ('ready','failed')";
  const select = `SELECT grab_job_id,json_extract(grab_job_json,'$.status'),
    COALESCE(json_extract(grab_job_json,'$.title'),''),json_extract(grab_job_json,'$.message'),updated_at
    FROM saved_books WHERE grab_job_id IS NOT NULL AND json_valid(grab_job_json) AND ${terminal}
    AND NOT EXISTS (SELECT 1 FROM acquisition_history h WHERE h.id=saved_books.grab_job_id
      AND h.status=json_extract(saved_books.grab_job_json,'$.status'))`;
  db.exec(`INSERT OR IGNORE INTO acquisition_history ${select}`);
  for (const operation of ['INSERT', 'UPDATE OF grab_job_json']) {
    const trigger = operation.startsWith('UPDATE') ? 'update' : 'insert';
    db.exec(`CREATE TRIGGER IF NOT EXISTS history_on_${trigger} AFTER ${operation} ON saved_books
      BEGIN INSERT OR IGNORE INTO acquisition_history ${select} AND user_id=NEW.user_id AND book_id=NEW.book_id; END`);
  }
  ensureEbookVolumes(db);
  const preferenceColumns = db.prepare('PRAGMA table_info(user_preferences)').all();
  if (!preferenceColumns.some((column) => column.name === 'auto_finish_near_end')) {
    db.exec('ALTER TABLE user_preferences ADD COLUMN auto_finish_near_end INTEGER NOT NULL DEFAULT 1');
  }

  if (!preferenceColumns.some((column) => column.name === 'auto_download_next_on_wifi')) {
    db.exec('ALTER TABLE user_preferences ADD COLUMN auto_download_next_on_wifi INTEGER NOT NULL DEFAULT 0');
  }

  if (!preferenceColumns.some((column) => column.name === 'auto_remove_finished_download')) {
    db.exec('ALTER TABLE user_preferences ADD COLUMN auto_remove_finished_download INTEGER NOT NULL DEFAULT 0');
  }

  if (!preferenceColumns.some((column) => column.name === 'adjust_remaining_time_for_speed')) {
    db.exec('ALTER TABLE user_preferences ADD COLUMN adjust_remaining_time_for_speed INTEGER NOT NULL DEFAULT 1');
  }

  if (!preferenceColumns.some((column) => column.name === 'sleep_timer_json')) {
    db.exec('ALTER TABLE user_preferences ADD COLUMN sleep_timer_json TEXT');
  }

  if (!preferenceColumns.some((column) => column.name === 'audio_processing_json')) {
    db.exec('ALTER TABLE user_preferences ADD COLUMN audio_processing_json TEXT');
  }

  if (!preferenceColumns.some((column) => column.name === 'player_toolbar_json')) {
    db.exec('ALTER TABLE user_preferences ADD COLUMN player_toolbar_json TEXT');
  }

  if (!preferenceColumns.some((column) => column.name === 'auto_rewind_json')) {
    db.exec('ALTER TABLE user_preferences ADD COLUMN auto_rewind_json TEXT');
  }

  const savedColumns = db.prepare('PRAGMA table_info(saved_books)').all();
  if (!savedColumns.some((column) => column.name === 'is_pinned')) {
    db.exec('ALTER TABLE saved_books ADD COLUMN is_pinned INTEGER NOT NULL DEFAULT 0');
  }
  if (!savedColumns.some((column) => column.name === 'pinned_at')) {
    db.exec('ALTER TABLE saved_books ADD COLUMN pinned_at INTEGER');
  }

  const noteColumns = db.prepare('PRAGMA table_info(book_notes)').all();
  if (!noteColumns.some((column) => column.name === 'deleted')) {
    db.exec('ALTER TABLE book_notes ADD COLUMN deleted INTEGER NOT NULL DEFAULT 0');
  }

  return db;
}

export function ensureEbookVolumes(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ebook_volumes (
      user_id TEXT NOT NULL,
      book_id TEXT NOT NULL,
      parent_id TEXT NOT NULL,
      ordinal INTEGER NOT NULL,
      total INTEGER NOT NULL,
      start_seconds REAL NOT NULL,
      end_seconds REAL NOT NULL,
      PRIMARY KEY(user_id, book_id),
      UNIQUE(user_id, parent_id, ordinal),
      FOREIGN KEY(user_id, book_id) REFERENCES ebook_imports(user_id, book_id) ON DELETE CASCADE,
      CHECK (ordinal > 0 AND total >= ordinal AND end_seconds > start_seconds AND start_seconds >= 0)
    );
  `);
}
