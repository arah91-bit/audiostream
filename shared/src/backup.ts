import {
  isPlayerToolbarAction,
  isThemeMode,
  isValidStarRating,
  isVoiceEqPreset,
  normalizeSeriesKey,
  PLAYER_TOOLBAR_ACTIONS,
  type AudioProcessingPreferences,
  type AudioProcessingSettings,
  type AutoRewindPreferences,
  type BedtimeSchedule,
  type BookRating,
  type CatalogBook,
  type Edition,
  type PlayerToolbarAction,
  type PlayQueueItem,
  type PlayQueueState,
  type SavedBook,
  type SeriesCharacterNote,
  type SleepTimerPreferences,
  type UserPreferences,
} from './index.js';

export const BACKUP_SCHEMA_VERSION = 1 as const;

export interface AudioStreamBackup {
  version: typeof BACKUP_SCHEMA_VERSION;
  exportedAt: string;
  preferences: UserPreferences;
  saved: SavedBook[];
  queue: PlayQueueState;
  ratings: BookRating[];
  notes: SeriesCharacterNote[];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function isValidCatalogBookShape(value: unknown): value is CatalogBook {
  if (!isPlainObject(value)) return false;
  return (
    typeof value.id === 'string' &&
    value.id.trim().length > 0 &&
    typeof value.title === 'string' &&
    value.title.trim().length > 0 &&
    Array.isArray(value.authors) &&
    Array.isArray(value.editions) &&
    isPlainObject(value.defaultEdition)
  );
}

function isValidEditionShape(value: unknown): value is Edition {
  if (!isPlainObject(value)) return false;
  return typeof value.primaryAsin === 'string' && Array.isArray(value.asins);
}

function validateSleepTimer(value: unknown): SleepTimerPreferences | undefined {
  if (!isPlainObject(value)) return undefined;
  const { presetsMinutes, rewindSeconds, shakeToReset } = value;
  const isIntInRange = (v: unknown, min: number, max: number): v is number =>
    typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max;
  if (
    !Array.isArray(presetsMinutes) ||
    presetsMinutes.length < 1 ||
    presetsMinutes.length > 6 ||
    !presetsMinutes.every((m) => isIntInRange(m, 1, 180)) ||
    new Set(presetsMinutes).size !== presetsMinutes.length ||
    !isIntInRange(rewindSeconds, 0, 120) ||
    typeof shakeToReset !== 'boolean'
  ) {
    return undefined;
  }

  let bedtime: BedtimeSchedule | null = null;
  if (value.bedtime !== null) {
    if (!isPlainObject(value.bedtime)) return undefined;
    const { start, end, durationMinutes } = value.bedtime;
    const isClock = (v: unknown): v is string =>
      typeof v === 'string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(v);
    if (!isClock(start) || !isClock(end) || start === end || !isIntInRange(durationMinutes, 1, 180)) {
      return undefined;
    }
    bedtime = { start, end, durationMinutes };
  }

  return { presetsMinutes, rewindSeconds, shakeToReset, bedtime };
}

function validateAudioProcessingSettings(value: unknown): AudioProcessingSettings | undefined {
  if (!isPlainObject(value)) return undefined;
  const { volumeBoost, loudnessLeveling, voiceEq } = value;
  if (
    typeof volumeBoost === 'boolean' &&
    typeof loudnessLeveling === 'boolean' &&
    isVoiceEqPreset(voiceEq)
  ) {
    return { volumeBoost, loudnessLeveling, voiceEq };
  }
  return undefined;
}

function validateAudioProcessing(value: unknown): AudioProcessingPreferences | undefined {
  if (!isPlainObject(value) || !isPlainObject(value.overrides)) return undefined;
  const defaults = validateAudioProcessingSettings(value.defaults);
  if (!defaults) return undefined;
  const overrides: [string, AudioProcessingSettings][] = [];
  for (const [id, entry] of Object.entries(value.overrides)) {
    const parsed = validateAudioProcessingSettings(entry);
    if (!id || !parsed) return undefined;
    overrides.push([id, parsed]);
  }
  return { defaults, overrides: Object.fromEntries(overrides) };
}

function validateToolbarActions(value: unknown): PlayerToolbarAction[] | undefined {
  if (!Array.isArray(value)) return undefined;
  if (value.length < 1 || value.length > PLAYER_TOOLBAR_ACTIONS.length) return undefined;
  const seen = new Set<PlayerToolbarAction>();
  const result: PlayerToolbarAction[] = [];
  for (const item of value) {
    if (!isPlayerToolbarAction(item) || seen.has(item)) return undefined;
    seen.add(item);
    result.push(item);
  }
  return result;
}

function validateAutoRewind(value: unknown): AutoRewindPreferences | undefined {
  if (!isPlainObject(value)) return undefined;
  const { enabled, minRewindSeconds, maxRewindSeconds, activationDelaySeconds, chapterBarrier } = value;
  const finiteBetween = (v: unknown, min: number, max: number): v is number =>
    typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max;
  if (
    typeof enabled !== 'boolean' ||
    typeof chapterBarrier !== 'boolean' ||
    !finiteBetween(minRewindSeconds, 0, 300) ||
    !finiteBetween(maxRewindSeconds, minRewindSeconds, 300) ||
    !finiteBetween(activationDelaySeconds, 0, 300)
  ) {
    return undefined;
  }
  return { enabled, minRewindSeconds, maxRewindSeconds, activationDelaySeconds, chapterBarrier };
}

function validatePreferences(raw: unknown): { preferences?: UserPreferences; error?: string } {
  if (!isPlainObject(raw)) {
    return { error: 'preferences must be an object' };
  }
  if (!isThemeMode(raw.theme)) {
    return { error: 'preferences.theme must be "dark", "light", or "system"' };
  }
  if (
    typeof raw.defaultSpeed !== 'number' ||
    !Number.isFinite(raw.defaultSpeed) ||
    raw.defaultSpeed < 0.5 ||
    raw.defaultSpeed > 3
  ) {
    return { error: 'preferences.defaultSpeed must be between 0.5 and 3' };
  }
  if (
    typeof raw.skipForwardSeconds !== 'number' ||
    !Number.isInteger(raw.skipForwardSeconds) ||
    raw.skipForwardSeconds < 5 ||
    raw.skipForwardSeconds > 120
  ) {
    return { error: 'preferences.skipForwardSeconds must be an integer between 5 and 120' };
  }
  if (
    typeof raw.skipBackSeconds !== 'number' ||
    !Number.isInteger(raw.skipBackSeconds) ||
    raw.skipBackSeconds < 5 ||
    raw.skipBackSeconds > 120
  ) {
    return { error: 'preferences.skipBackSeconds must be an integer between 5 and 120' };
  }
  if (typeof raw.updatedAt !== 'number' || !Number.isFinite(raw.updatedAt) || raw.updatedAt < 0) {
    return { error: 'preferences.updatedAt must be a non-negative number' };
  }
  if (raw.autoFinishNearEnd !== undefined && typeof raw.autoFinishNearEnd !== 'boolean') {
    return { error: 'preferences.autoFinishNearEnd must be a boolean' };
  }
  if (raw.autoDownloadNextOnWifi !== undefined && typeof raw.autoDownloadNextOnWifi !== 'boolean') {
    return { error: 'preferences.autoDownloadNextOnWifi must be a boolean' };
  }
  if (raw.autoRemoveFinishedDownload !== undefined && typeof raw.autoRemoveFinishedDownload !== 'boolean') {
    return { error: 'preferences.autoRemoveFinishedDownload must be a boolean' };
  }
  if (raw.adjustRemainingTimeForSpeed !== undefined && typeof raw.adjustRemainingTimeForSpeed !== 'boolean') {
    return { error: 'preferences.adjustRemainingTimeForSpeed must be a boolean' };
  }

  const sleepTimer =
    raw.sleepTimer !== undefined ? validateSleepTimer(raw.sleepTimer) : undefined;
  if (raw.sleepTimer !== undefined && !sleepTimer) {
    return { error: 'preferences.sleepTimer is invalid' };
  }

  const audioProcessing =
    raw.audioProcessing !== undefined ? validateAudioProcessing(raw.audioProcessing) : undefined;
  if (raw.audioProcessing !== undefined && !audioProcessing) {
    return { error: 'preferences.audioProcessing is invalid' };
  }

  const playerToolbarActions =
    raw.playerToolbarActions !== undefined
      ? validateToolbarActions(raw.playerToolbarActions)
      : undefined;
  if (raw.playerToolbarActions !== undefined && !playerToolbarActions) {
    return { error: 'preferences.playerToolbarActions is invalid' };
  }

  const autoRewind =
    raw.autoRewind !== undefined ? validateAutoRewind(raw.autoRewind) : undefined;
  if (raw.autoRewind !== undefined && !autoRewind) {
    return { error: 'preferences.autoRewind is invalid' };
  }

  return {
    preferences: {
      theme: raw.theme,
      defaultSpeed: raw.defaultSpeed,
      skipForwardSeconds: raw.skipForwardSeconds,
      skipBackSeconds: raw.skipBackSeconds,
      ...(raw.autoFinishNearEnd !== undefined
        ? { autoFinishNearEnd: raw.autoFinishNearEnd }
        : { autoFinishNearEnd: true }),
      ...(raw.autoDownloadNextOnWifi !== undefined
        ? { autoDownloadNextOnWifi: raw.autoDownloadNextOnWifi }
        : {}),
      ...(raw.autoRemoveFinishedDownload !== undefined
        ? { autoRemoveFinishedDownload: raw.autoRemoveFinishedDownload }
        : {}),
      ...(raw.adjustRemainingTimeForSpeed !== undefined
        ? { adjustRemainingTimeForSpeed: raw.adjustRemainingTimeForSpeed }
        : {}),
      ...(sleepTimer ? { sleepTimer } : {}),
      ...(audioProcessing ? { audioProcessing } : {}),
      ...(playerToolbarActions ? { playerToolbarActions } : {}),
      ...(autoRewind ? { autoRewind } : {}),
      updatedAt: raw.updatedAt,
    },
  };
}

/**
 * Validates an unknown JSON payload against the versioned AudioStreamBackup v1 schema.
 */
export function validateAudioStreamBackup(raw: unknown): {
  backup?: AudioStreamBackup;
  error?: string;
} {
  if (!isPlainObject(raw)) {
    return { error: 'Backup payload must be a JSON object' };
  }
  if (raw.version !== BACKUP_SCHEMA_VERSION) {
    return { error: `Unsupported backup version (expected ${BACKUP_SCHEMA_VERSION})` };
  }
  if (
    typeof raw.exportedAt !== 'string' ||
    !raw.exportedAt.trim() ||
    Number.isNaN(Date.parse(raw.exportedAt))
  ) {
    return { error: 'exportedAt must be a valid ISO timestamp string' };
  }

  const prefsResult = validatePreferences(raw.preferences);
  if (prefsResult.error || !prefsResult.preferences) {
    return { error: prefsResult.error ?? 'Invalid preferences in backup' };
  }

  if (!Array.isArray(raw.saved)) {
    return { error: 'saved must be an array' };
  }
  const saved: SavedBook[] = [];
  for (const entry of raw.saved) {
    if (!isPlainObject(entry)) {
      return { error: 'Each saved entry must be an object' };
    }
    if (
      typeof entry.id !== 'string' ||
      !entry.id.trim() ||
      !isValidCatalogBookShape(entry.book) ||
      typeof entry.isBookmarked !== 'boolean' ||
      typeof entry.savedAt !== 'number' ||
      !Number.isFinite(entry.savedAt) ||
      typeof entry.updatedAt !== 'number' ||
      !Number.isFinite(entry.updatedAt)
    ) {
      return { error: 'Invalid SavedBook entry in backup' };
    }
    if (entry.unstartedGrab !== null && entry.unstartedGrab !== undefined && !isPlainObject(entry.unstartedGrab)) {
      return { error: 'Invalid unstartedGrab in SavedBook entry' };
    }
    if (entry.isPinned !== undefined && typeof entry.isPinned !== 'boolean') {
      return { error: 'Invalid isPinned in SavedBook entry' };
    }
    if (
      entry.pinnedAt !== undefined &&
      entry.pinnedAt !== null &&
      (typeof entry.pinnedAt !== 'number' || !Number.isFinite(entry.pinnedAt))
    ) {
      return { error: 'Invalid pinnedAt in SavedBook entry' };
    }
    saved.push({
      id: entry.id,
      book: entry.book,
      isBookmarked: entry.isBookmarked,
      ...(entry.isPinned !== undefined ? { isPinned: entry.isPinned } : {}),
      ...(entry.pinnedAt !== undefined ? { pinnedAt: entry.pinnedAt } : {}),
      unstartedGrab: (entry.unstartedGrab as SavedBook['unstartedGrab']) ?? null,
      savedAt: entry.savedAt,
      updatedAt: entry.updatedAt,
    });
  }

  if (!isPlainObject(raw.queue) || !Array.isArray(raw.queue.items)) {
    return { error: 'queue must be an object with an items array' };
  }
  if (
    typeof raw.queue.overridden !== 'boolean' ||
    typeof raw.queue.updatedAt !== 'number' ||
    !Number.isFinite(raw.queue.updatedAt)
  ) {
    return { error: 'queue must include boolean overridden and numeric updatedAt' };
  }
  const queueItems: PlayQueueItem[] = [];
  for (const item of raw.queue.items) {
    if (
      !isPlainObject(item) ||
      !isValidCatalogBookShape(item.book) ||
      !isValidEditionShape(item.edition) ||
      typeof item.addedAt !== 'number' ||
      !Number.isFinite(item.addedAt) ||
      (item.source !== 'manual' && item.source !== 'series')
    ) {
      return { error: 'Invalid PlayQueueItem in backup' };
    }
    queueItems.push({
      book: item.book,
      edition: item.edition,
      addedAt: item.addedAt,
      source: item.source,
    });
  }

  if (!Array.isArray(raw.ratings)) {
    return { error: 'ratings must be an array' };
  }
  const ratings: BookRating[] = [];
  for (const entry of raw.ratings) {
    if (
      !isPlainObject(entry) ||
      typeof entry.bookId !== 'string' ||
      !entry.bookId.trim() ||
      !isValidStarRating(entry.rating) ||
      typeof entry.updatedAt !== 'number' ||
      !Number.isFinite(entry.updatedAt)
    ) {
      return { error: 'Invalid rating entry in backup' };
    }
    ratings.push({
      bookId: entry.bookId,
      rating: entry.rating,
      updatedAt: entry.updatedAt,
    });
  }

  if (!Array.isArray(raw.notes)) {
    return { error: 'notes must be an array' };
  }
  const notes: SeriesCharacterNote[] = [];
  for (const entry of raw.notes) {
    if (
      !isPlainObject(entry) ||
      typeof entry.id !== 'string' ||
      !entry.id.trim() ||
      typeof entry.seriesName !== 'string' ||
      !entry.seriesName.trim() ||
      typeof entry.name !== 'string' ||
      !entry.name.trim() ||
      typeof entry.notes !== 'string' ||
      (entry.role !== undefined && typeof entry.role !== 'string') ||
      typeof entry.createdAt !== 'number' ||
      !Number.isFinite(entry.createdAt) ||
      typeof entry.updatedAt !== 'number' ||
      !Number.isFinite(entry.updatedAt)
    ) {
      return { error: 'Invalid series character note entry in backup' };
    }
    notes.push({
      id: entry.id,
      seriesKey: normalizeSeriesKey(entry.seriesName),
      seriesName: entry.seriesName.trim(),
      name: entry.name.trim(),
      role: (entry.role ?? '').trim(),
      notes: entry.notes,
      createdAt: entry.createdAt,
      updatedAt: entry.updatedAt,
    });
  }

  return {
    backup: {
      version: BACKUP_SCHEMA_VERSION,
      exportedAt: raw.exportedAt,
      preferences: prefsResult.preferences,
      saved,
      queue: {
        items: queueItems,
        overridden: raw.queue.overridden,
        updatedAt: raw.queue.updatedAt,
      },
      ratings,
      notes,
    },
  };
}
