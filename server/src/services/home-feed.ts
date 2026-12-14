import type { DatabaseSync } from 'node:sqlite';
import type { HomeFeed, LibraryItem } from '@audiostream/shared';
import type { AbsClient } from '../clients/abs.js';
import type { SessionPayload } from '../lib/cookie.js';
import { playbackPositionVersion } from './playback-progress.js';

export async function buildHomeFeed(
  abs: AbsClient,
  { absToken: token, user }: SessionPayload,
  db: DatabaseSync,
): Promise<HomeFeed> {
  const { continueListening: shelf, progress: upstream } = await abs.getHomeShelves(token);
  const progress = new Map(upstream);

  // ABS may timestamp an offline upload on receipt. Only use the original
  // listening time until the listener changes that position in ABS again.
  const receipts = db.prepare('SELECT item_id, changed_at, upstream_version FROM playback_changes WHERE user_id = ?');
  for (const receipt of receipts.iterate(user.id)) {
    const entry = progress.get(String(receipt.item_id));
    if (entry && playbackPositionVersion(entry) === receipt.upstream_version) {
      progress.set(entry.libraryItemId, { ...entry, lastUpdate: Number(receipt.changed_at) });
    }
  }

  const canResume = (id: string) => {
    const entry = progress.get(id);
    return !entry?.isFinished && !entry?.hideFromContinueListening && !entry?.episodeId;
  };
  const continueListening = shelf
    .filter((item) => canResume(item.id))
    .map((item) => {
      const changedAt = progress.get(item.id)?.lastUpdate;
      return item.progress && changedAt ? { ...item, progress: { ...item.progress, lastUpdate: changedAt } } : item;
    })
    .sort((a, b) => (b.progress?.lastUpdate ?? 0) - (a.progress?.lastUpdate ?? 0));
  const inProgress = new Set(continueListening.map((item) => item.id));
  const recent = [...progress.values()]
    .filter((entry) => !entry.episodeId && !inProgress.has(entry.libraryItemId) &&
      (entry.currentTime > 0 || entry.isFinished))
    .sort((a, b) => b.lastUpdate - a.lastUpdate);

  // The personalized shelf can lag behind progress. Look for the newest
  // eligible book before limiting history, even if every recent book is finished.
  const newerThanShelf = (id: string) => canResume(id) &&
    (progress.get(id)?.lastUpdate ?? 0) > (continueListening[0]?.progress?.lastUpdate ?? 0);
  const candidates = recent.slice(0, 15);
  const newest = recent.find((entry) => newerThanShelf(entry.libraryItemId));
  if (newest && !candidates.includes(newest)) candidates.push(newest);
  const items = await Promise.all(candidates.map((entry) =>
    abs.getItem(token, entry.libraryItemId, progress, { libraryOnly: true }).catch(() => null)
  ));
  const listeningHistory: LibraryItem[] = [];
  for (const item of items) {
    if (!item) continue;
    if (newerThanShelf(item.id)) continueListening.unshift(item);
    else listeningHistory.push(item);
  }
  return { continueListening, listeningHistory, discoverRows: [] };
}
