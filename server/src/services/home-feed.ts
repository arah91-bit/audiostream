import type { HomeFeed, LibraryItem } from '@audiostream/shared';
import type { AbsClient } from '../clients/abs.js';

export async function buildHomeFeed(
  abs: AbsClient,
  token: string
): Promise<HomeFeed> {
  const { continueListening, progress } = await abs.getHomeShelves(token);
  const inProgress = new Set(continueListening.map((item) => item.id));
  const recent = [...progress.values()]
    .filter((entry) => !inProgress.has(entry.libraryItemId) && (entry.currentTime > 0 || entry.isFinished))
    .sort((a, b) => b.lastUpdate - a.lastUpdate)
    .slice(0, 15);
  const items = await Promise.all(recent.map((entry) =>
    abs.getItem(token, entry.libraryItemId, progress).catch(() => null)
  ));
  const listeningHistory = items.filter((item): item is LibraryItem => item !== null);
  return { continueListening, listeningHistory, discoverRows: [] };
}
