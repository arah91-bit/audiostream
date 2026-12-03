import type { DatabaseSync } from 'node:sqlite';
import type { BookSpeedSyncEntry } from '@audiostream/shared';

interface BookSettingsRow {
  library_item_id: string;
  playback_speed: number | null;
  updated_at: number;
}

/**
 * Per-user, per-LibraryItem settings persistence backed by SQLite (`user_book_settings`).
 */
export class BookSettingsStore {
  constructor(private readonly db: DatabaseSync) {}

  listSpeeds(userId: string): Record<string, number> {
    const rows = this.db
      .prepare(
        `SELECT library_item_id, playback_speed
         FROM user_book_settings
         WHERE user_id = ? AND playback_speed IS NOT NULL`
      )
      .all(userId) as Array<Pick<BookSettingsRow, 'library_item_id' | 'playback_speed'>>;

    const speeds: Record<string, number> = {};
    for (const row of rows) {
      if (row.playback_speed !== null) {
        speeds[row.library_item_id] = row.playback_speed;
      }
    }
    return speeds;
  }

  getSpeed(userId: string, libraryItemId: string): number | null {
    const row = this.db
      .prepare(
        `SELECT playback_speed
         FROM user_book_settings
         WHERE user_id = ? AND library_item_id = ?`
      )
      .get(userId, libraryItemId) as Pick<BookSettingsRow, 'playback_speed'> | undefined;
    return row?.playback_speed ?? null;
  }

  setSpeed(
    userId: string,
    libraryItemId: string,
    speed: number | null,
    updatedAt = Date.now()
  ): BookSpeedSyncEntry {
    this.db
      .prepare(
        `INSERT INTO user_book_settings (user_id, library_item_id, playback_speed, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(user_id, library_item_id) DO UPDATE SET
           playback_speed = excluded.playback_speed,
           updated_at = excluded.updated_at`
      )
      .run(userId, libraryItemId, speed, updatedAt);

    return { libraryItemId, speed, updatedAt };
  }

  reconcile(userId: string, incoming: BookSpeedSyncEntry[]): Record<string, number> {
    const getUpdatedAt = this.db.prepare(
      `SELECT updated_at FROM user_book_settings WHERE user_id = ? AND library_item_id = ?`
    );

    for (const entry of incoming) {
      const existing = getUpdatedAt.get(userId, entry.libraryItemId) as
        | { updated_at: number }
        | undefined;
      if (!existing || entry.updatedAt > existing.updated_at) {
        this.setSpeed(userId, entry.libraryItemId, entry.speed, entry.updatedAt);
      }
    }

    return this.listSpeeds(userId);
  }
}
