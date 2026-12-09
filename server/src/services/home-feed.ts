import type { HomeFeed, LibraryItem } from '@audiostream/shared';
import type { AbsClient } from '../clients/abs.js';
import type { SpokarrClient } from '../clients/spokarr.js';
import { groupCatalogBooks } from './grouping.js';

export async function buildHomeFeed(
  abs: AbsClient,
  spokarr: SpokarrClient,
  token: string
): Promise<HomeFeed> {
  const [{ continueListening, progress }, discoverRaw] = await Promise.all([
    abs.getHomeShelves(token),
    spokarr.discover().catch(() => []),
  ]);
  const inProgress = new Set(continueListening.map((item) => item.id));
  const recent = [...progress.values()]
    .filter((entry) => !inProgress.has(entry.libraryItemId) && (entry.currentTime > 0 || entry.isFinished))
    .sort((a, b) => b.lastUpdate - a.lastUpdate)
    .slice(0, 15);
  const items = await Promise.all(recent.map((entry) =>
    abs.getItem(token, entry.libraryItemId, progress).catch(() => null)
  ));
  const listeningHistory = items.filter((item): item is LibraryItem => item !== null);
  const matches = [...continueListening, ...listeningHistory];
  return {
    continueListening,
    listeningHistory,
    discoverRows: discoverRaw.slice(0, 5).map((row) => ({
      id: row.id,
      title: row.title,
      items: groupCatalogBooks(row.items, matches).slice(0, 15),
    })),
  };
}
