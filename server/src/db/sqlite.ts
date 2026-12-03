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
