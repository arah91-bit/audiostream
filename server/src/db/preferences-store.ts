import type { DatabaseSync } from 'node:sqlite';
import type {
  ThemeMode,
  UserPreferences,
  UserPreferencesPatch,
} from '@audiostream/shared';

export const DEFAULT_USER_PREFERENCES: UserPreferences = {
  theme: 'dark',
  defaultSpeed: 1,
  skipForwardSeconds: 30,
  skipBackSeconds: 15,
  updatedAt: 0,
};

interface PreferencesRow {
  user_id: string;
  theme: string;
  default_speed: number;
  skip_forward_seconds: number;
  skip_back_seconds: number;
  updated_at: number;
}

/**
 * Per-user preferences persistence backed by SQLite, scoped by authenticated user ID.
 */
export class PreferencesStore {
  constructor(private readonly db: DatabaseSync) {}

  get(userId: string): UserPreferences {
    const stmt = this.db.prepare(
      `SELECT user_id, theme, default_speed, skip_forward_seconds, skip_back_seconds, updated_at
       FROM user_preferences
       WHERE user_id = ?`
    );
    const row = stmt.get(userId) as PreferencesRow | undefined;
    if (!row) {
      return { ...DEFAULT_USER_PREFERENCES };
    }
    return {
      theme: (row.theme === 'light' ? 'light' : 'dark') as ThemeMode,
      defaultSpeed: row.default_speed,
      skipForwardSeconds: row.skip_forward_seconds,
      skipBackSeconds: row.skip_back_seconds,
      updatedAt: row.updated_at,
    };
  }

  upsert(
    userId: string,
    patch: UserPreferencesPatch,
    updatedAt?: number
  ): UserPreferences {
    const current = this.get(userId);
    const next: UserPreferences = {
      theme: patch.theme ?? current.theme,
      defaultSpeed: patch.defaultSpeed ?? current.defaultSpeed,
      skipForwardSeconds: patch.skipForwardSeconds ?? current.skipForwardSeconds,
      skipBackSeconds: patch.skipBackSeconds ?? current.skipBackSeconds,
      // A synced snapshot may have come from a device whose clock runs ahead.
      updatedAt: updatedAt ?? Math.max(Date.now(), current.updatedAt + 1),
    };

    const stmt = this.db.prepare(
      `INSERT INTO user_preferences (
         user_id, theme, default_speed, skip_forward_seconds, skip_back_seconds, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET
         theme = excluded.theme,
         default_speed = excluded.default_speed,
         skip_forward_seconds = excluded.skip_forward_seconds,
         skip_back_seconds = excluded.skip_back_seconds,
         updated_at = excluded.updated_at`
    );
    stmt.run(
      userId,
      next.theme,
      next.defaultSpeed,
      next.skipForwardSeconds,
      next.skipBackSeconds,
      next.updatedAt
    );

    return next;
  }
}
