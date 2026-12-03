import type { DatabaseSync } from 'node:sqlite';
import {
  isThemeMode,
  type SleepTimerPreferences,
  type AudioProcessingPreferences,
  type UserPreferences,
  type UserPreferencesPatch,
} from '@audiostream/shared';

export const DEFAULT_USER_PREFERENCES: UserPreferences = {
  theme: 'dark',
  defaultSpeed: 1,
  skipForwardSeconds: 30,
  skipBackSeconds: 15,
  autoFinishNearEnd: true,
  adjustRemainingTimeForSpeed: true,
  updatedAt: 0,
};

interface PreferencesRow {
  user_id: string;
  theme: string;
  default_speed: number;
  skip_forward_seconds: number;
  skip_back_seconds: number;
  auto_finish_near_end: number;
  adjust_remaining_time_for_speed: number;
  sleep_timer_json: string | null;
  audio_processing_json: string | null;
  updated_at: number;
}

/**
 * Per-user preferences persistence backed by SQLite, scoped by authenticated user ID.
 */
export class PreferencesStore {
  constructor(private readonly db: DatabaseSync) {}

  get(userId: string): UserPreferences {
    const stmt = this.db.prepare(
      `SELECT user_id, theme, default_speed, skip_forward_seconds, skip_back_seconds, auto_finish_near_end, adjust_remaining_time_for_speed, sleep_timer_json, audio_processing_json, updated_at
       FROM user_preferences
       WHERE user_id = ?`
    );
    const row = stmt.get(userId) as PreferencesRow | undefined;
    if (!row) {
      return { ...DEFAULT_USER_PREFERENCES };
    }
    return {
      theme: isThemeMode(row.theme) ? row.theme : DEFAULT_USER_PREFERENCES.theme,
      defaultSpeed: row.default_speed,
      skipForwardSeconds: row.skip_forward_seconds,
      skipBackSeconds: row.skip_back_seconds,
      autoFinishNearEnd: row.auto_finish_near_end === 1,
      adjustRemainingTimeForSpeed: row.adjust_remaining_time_for_speed === 1,
      ...(row.sleep_timer_json && {
        sleepTimer: JSON.parse(row.sleep_timer_json) as SleepTimerPreferences,
      }),
      ...(row.audio_processing_json && {
        audioProcessing: JSON.parse(row.audio_processing_json) as AudioProcessingPreferences,
      }),
      updatedAt: row.updated_at,
    };
  }

  upsert(
    userId: string,
    patch: UserPreferencesPatch,
    updatedAt = Date.now()
  ): UserPreferences {
    const current = this.get(userId);
    const next: UserPreferences = {
      theme: isThemeMode(patch.theme) ? patch.theme : current.theme,
      defaultSpeed: patch.defaultSpeed ?? current.defaultSpeed,
      skipForwardSeconds: patch.skipForwardSeconds ?? current.skipForwardSeconds,
      skipBackSeconds: patch.skipBackSeconds ?? current.skipBackSeconds,
      autoFinishNearEnd: patch.autoFinishNearEnd ?? current.autoFinishNearEnd,
      adjustRemainingTimeForSpeed:
        patch.adjustRemainingTimeForSpeed ?? current.adjustRemainingTimeForSpeed,
      sleepTimer: patch.sleepTimer ?? current.sleepTimer,
      audioProcessing: patch.audioProcessing ?? current.audioProcessing,
      updatedAt,
    };

    const stmt = this.db.prepare(
      `INSERT INTO user_preferences (
         user_id, theme, default_speed, skip_forward_seconds, skip_back_seconds, auto_finish_near_end, adjust_remaining_time_for_speed, sleep_timer_json, audio_processing_json, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET
         theme = excluded.theme,
         default_speed = excluded.default_speed,
         skip_forward_seconds = excluded.skip_forward_seconds,
         skip_back_seconds = excluded.skip_back_seconds,
         auto_finish_near_end = excluded.auto_finish_near_end,
         adjust_remaining_time_for_speed = excluded.adjust_remaining_time_for_speed,
         sleep_timer_json = excluded.sleep_timer_json,
         audio_processing_json = excluded.audio_processing_json,
         updated_at = excluded.updated_at`
    );
    stmt.run(
      userId,
      next.theme,
      next.defaultSpeed,
      next.skipForwardSeconds,
      next.skipBackSeconds,
      next.autoFinishNearEnd === false ? 0 : 1,
      next.adjustRemainingTimeForSpeed === false ? 0 : 1,
      next.sleepTimer ? JSON.stringify(next.sleepTimer) : null,
      next.audioProcessing ? JSON.stringify(next.audioProcessing) : null,
      next.updatedAt
    );

    return next;
  }
}
