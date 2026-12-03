import type { FastifyInstance } from 'fastify';
import { isThemeMode, type UserPreferencesPatch } from '@audiostream/shared';
import type { AppConfig } from '../config.js';
import type { PreferencesStore } from '../db/preferences-store.js';
import { makeAuthGuard } from '../lib/auth-guard.js';
import { parseAudioProcessingPreferences } from '../lib/audio-processing-preferences.js';
import { parseAutoRewindPreferences } from '../lib/auto-rewind-preferences.js';
import { parsePlayerToolbarActions } from '../lib/player-toolbar-preferences.js';
import { parseSleepTimerPreferences } from '../lib/sleep-timer-preferences.js';

function parsePatch(body: unknown): { patch?: UserPreferencesPatch; error?: string } {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { error: 'Request body must be a JSON object' };
  }

  const raw = body as Record<string, unknown>;
  const patch: UserPreferencesPatch = {};

  if (raw.theme !== undefined) {
    if (!isThemeMode(raw.theme)) {
      return { error: 'theme must be "dark", "light", or "system"' };
    }
    patch.theme = raw.theme;
  }

  if (raw.defaultSpeed !== undefined) {
    if (
      typeof raw.defaultSpeed !== 'number' ||
      !Number.isFinite(raw.defaultSpeed) ||
      raw.defaultSpeed < 0.5 ||
      raw.defaultSpeed > 3
    ) {
      return { error: 'defaultSpeed must be a number between 0.5 and 3' };
    }
    patch.defaultSpeed = raw.defaultSpeed;
  }

  if (raw.skipForwardSeconds !== undefined) {
    if (
      typeof raw.skipForwardSeconds !== 'number' ||
      !Number.isInteger(raw.skipForwardSeconds) ||
      raw.skipForwardSeconds < 5 ||
      raw.skipForwardSeconds > 120
    ) {
      return { error: 'skipForwardSeconds must be an integer between 5 and 120' };
    }
    patch.skipForwardSeconds = raw.skipForwardSeconds;
  }

  if (raw.skipBackSeconds !== undefined) {
    if (
      typeof raw.skipBackSeconds !== 'number' ||
      !Number.isInteger(raw.skipBackSeconds) ||
      raw.skipBackSeconds < 5 ||
      raw.skipBackSeconds > 120
    ) {
      return { error: 'skipBackSeconds must be an integer between 5 and 120' };
    }
    patch.skipBackSeconds = raw.skipBackSeconds;
  }

  for (const key of [
    'autoFinishNearEnd',
    'autoDownloadNextOnWifi',
    'autoRemoveFinishedDownload',
  ] as const) {
    if (raw[key] !== undefined) {
      if (typeof raw[key] !== 'boolean') {
        return { error: `${key} must be a boolean` };
      }
      patch[key] = raw[key];
    }
  }

  if (raw.adjustRemainingTimeForSpeed !== undefined) {
    if (typeof raw.adjustRemainingTimeForSpeed !== 'boolean') {
      return { error: 'adjustRemainingTimeForSpeed must be a boolean' };
    }
    patch.adjustRemainingTimeForSpeed = raw.adjustRemainingTimeForSpeed;
  }

  if (raw.sleepTimer !== undefined) {
    const sleepTimer = parseSleepTimerPreferences(raw.sleepTimer);
    if (!sleepTimer) return { error: 'Invalid sleep timer settings' };
    patch.sleepTimer = sleepTimer;
  }

  if (raw.audioProcessing !== undefined) {
    const audioProcessing = parseAudioProcessingPreferences(raw.audioProcessing);
    if (!audioProcessing) return { error: 'Invalid audio processing settings' };
    patch.audioProcessing = audioProcessing;
  }

  if (raw.playerToolbarActions !== undefined) {
    const playerToolbarActions = parsePlayerToolbarActions(raw.playerToolbarActions);
    if (!playerToolbarActions) return { error: 'Invalid player toolbar shortcuts' };
    patch.playerToolbarActions = playerToolbarActions;
  }

  if (raw.autoRewind !== undefined) {
    const autoRewind = parseAutoRewindPreferences(raw.autoRewind);
    if (!autoRewind) return { error: 'Invalid auto-rewind settings' };
    patch.autoRewind = autoRewind;
  }

  return { patch };
}

/**
 * Registers per-user preferences endpoints backed by SQLite.
 */
export function registerPreferencesRoutes(
  app: FastifyInstance,
  store: PreferencesStore,
  config: AppConfig
): void {
  const requireAuth = makeAuthGuard(config);

  app.get(
    '/api/preferences',
    { preHandler: requireAuth },
    async (request) => {
      const userId = request.session!.user.id;
      return { preferences: store.get(userId) };
    }
  );

  app.put(
    '/api/preferences',
    { preHandler: requireAuth },
    async (request, reply) => {
      const { patch, error } = parsePatch(request.body);
      if (error || !patch) {
        return reply.code(400).send({ error: error ?? 'Invalid preferences' });
      }
      const userId = request.session!.user.id;
      const preferences = store.upsert(userId, patch);
      return { preferences };
    }
  );
}
