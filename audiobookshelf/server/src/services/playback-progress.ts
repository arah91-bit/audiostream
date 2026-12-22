import type { DatabaseSync } from 'node:sqlite';
import type { AbsClient, AbsUserProgress } from '../clients/abs.js';
import type { SessionPayload } from '../lib/cookie.js';

type PositionChange = Partial<Pick<AbsUserProgress, 'currentTime' | 'isFinished'>>;

interface PlaybackIntent {
  changedAt: number;
  before: string | null;
  expected: PositionChange;
  sentAt: number;
  completedAt?: number;
}

export function makePlaybackProgressReconciler(abs: AbsClient, db: DatabaseSync) {
  const read = db.prepare(
    'SELECT changed_at, upstream_version FROM playback_changes WHERE user_id = ? AND item_id = ?'
  );
  const save = db.prepare(`
    INSERT INTO playback_changes (user_id, item_id, changed_at, upstream_version)
    VALUES (?, ?, ?, ?)
    ON CONFLICT (user_id, item_id) DO UPDATE SET
      changed_at = excluded.changed_at, upstream_version = excluded.upstream_version
  `);
  const readIntent = db.prepare(
    'SELECT intent FROM pending_playback_changes WHERE user_id = ? AND item_id = ?'
  );
  const saveIntent = db.prepare(`
    INSERT INTO pending_playback_changes (user_id, item_id, intent)
    VALUES (?, ?, ?)
    ON CONFLICT (user_id, item_id) DO UPDATE SET intent = excluded.intent
  `);
  const removeIntent = db.prepare('DELETE FROM pending_playback_changes WHERE user_id = ? AND item_id = ?');
  const pending = new Map<string, Promise<unknown>>();

  return async function reconcile(
    session: SessionPayload,
    libraryItemId: string,
    changedAt: number,
    expected: PositionChange,
    write: () => Promise<void>,
    stillCurrent?: () => boolean
  ) {
    const { absToken, user } = session;
    const key = JSON.stringify([user.id, libraryItemId]);
    const change = (pending.get(key) ?? Promise.resolve()).catch(() => {}).then(async () => {
      const position = await abs.getItemProgress(absToken, libraryItemId);
      const unfinished = readIntent.get(user.id, libraryItemId);
      if (typeof unfinished?.intent === 'string') {
        const intent: PlaybackIntent = JSON.parse(unfinished.intent);
        if (position && matchesChange(position, intent) && matchesReceipt(position, intent)) {
          save.run(user.id, libraryItemId, intent.changedAt, playbackPositionVersion(position));
        }
        removeIntent.run(user.id, libraryItemId);
      }
      const previous = read.get(user.id, libraryItemId);
      // ABS can timestamp writes on receipt. Use the listening timestamp while
      // the upstream version still matches our accepted change.
      const previousAt = position && previous?.upstream_version === playbackPositionVersion(position)
        ? Number(previous.changed_at)
        : position?.lastUpdate ?? 0;
      if (position && changedAt <= previousAt) {
        return { applied: false, position, changedAt: previousAt };
      }
      // The source can change while queued or while reading the upstream
      // position. Cancel before recording an intent for a write we won't send.
      if (stillCurrent && !stillCurrent()) throw new Error('Playback source changed');
      const intent: PlaybackIntent = {
        changedAt,
        before: position ? playbackPositionVersion(position) : null,
        expected: { currentTime: expected.currentTime, isFinished: expected.isFinished },
        sentAt: Date.now(),
      };
      saveIntent.run(user.id, libraryItemId, JSON.stringify(intent));
      try {
        await write();
      } finally {
        intent.completedAt = Date.now();
        saveIntent.run(user.id, libraryItemId, JSON.stringify(intent));
      }
      const updated = await abs.getItemProgress(absToken, libraryItemId);
      if (!updated) throw new Error('Audiobookshelf did not return the updated position');
      const accepted = matchesChange(updated, intent) && matchesReceipt(updated, intent);
      if (accepted) save.run(user.id, libraryItemId, changedAt, playbackPositionVersion(updated));
      removeIntent.run(user.id, libraryItemId);
      return { applied: accepted, position: updated, changedAt: accepted ? changedAt : updated.lastUpdate };
    });
    pending.set(key, change);
    try {
      return await change;
    } finally {
      if (pending.get(key) === change) pending.delete(key);
    }
  };
}

export function playbackPositionVersion(position: AbsUserProgress) {
  return JSON.stringify([position.lastUpdate, position.currentTime, position.isFinished]);
}

function matchesChange(position: AbsUserProgress, intent: PlaybackIntent): boolean {
  return playbackPositionVersion(position) !== intent.before &&
    (intent.expected.currentTime === undefined || position.currentTime === intent.expected.currentTime) &&
    (intent.expected.isFinished === undefined || position.isFinished === intent.expected.isFinished);
}

function matchesReceipt(position: AbsUserProgress, intent: PlaybackIntent): boolean {
  // ABS can also preserve the supplied timestamp. With an unacknowledged
  // transport, the upstream timestamp after the baseline is our only receipt.
  return position.lastUpdate === intent.changedAt ||
    (position.lastUpdate >= intent.sentAt && position.lastUpdate <= (intent.completedAt ?? Date.now()));
}

export type ReconcilePlaybackProgress = ReturnType<typeof makePlaybackProgressReconciler>;
