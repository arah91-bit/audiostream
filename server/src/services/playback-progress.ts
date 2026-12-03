import type { DatabaseSync } from 'node:sqlite';
import type { AbsClient, AbsUserProgress } from '../clients/abs.js';
import type { SessionPayload } from '../lib/cookie.js';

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
  const pending = new Map<string, Promise<unknown>>();

  return async function reconcile(
    session: SessionPayload,
    itemId: string,
    changedAt: number,
    write: () => Promise<void>
  ) {
    const { absToken, user } = session;
    const key = JSON.stringify([user.id, itemId]);
    const change = (pending.get(key) ?? Promise.resolve()).catch(() => {}).then(async () => {
      const position = await abs.getItemProgress(absToken, itemId);
      const previous = read.get(user.id, itemId);
      // ABS timestamps writes on receipt. Use the original timestamp while
      // the stored position still matches AudioStream's last accepted write.
      const previousAt = position && previous?.upstream_version === version(position)
        ? Number(previous.changed_at)
        : position?.lastUpdate ?? 0;
      if (position && changedAt <= previousAt) {
        return { applied: false, position, changedAt: previousAt };
      }
      await write();
      const updated = await abs.getItemProgress(absToken, itemId);
      if (!updated) throw new Error('Audiobookshelf did not return the updated position');
      save.run(user.id, itemId, changedAt, version(updated));
      return { applied: true, position: updated, changedAt };
    });
    pending.set(key, change);
    try {
      return await change;
    } finally {
      if (pending.get(key) === change) pending.delete(key);
    }
  };
}

function version(position: AbsUserProgress) {
  return JSON.stringify([position.lastUpdate, position.currentTime, position.isFinished]);
}

export type ReconcilePlaybackProgress = ReturnType<typeof makePlaybackProgressReconciler>;
