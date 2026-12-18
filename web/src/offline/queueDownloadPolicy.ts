import type { OfflineDownloadRecord, PlayQueueItem } from '@audiostream/shared';

export interface NetworkConnectionLike {
  type?: string;
  effectiveType?: string;
  saveData?: boolean;
}

/**
 * Returns whether automatic queue pre-caching is permitted on the current network.
 * Blocks offline, Save-Data, and detectable non-Wi-Fi/cellular connections while
 * allowing browsers that do not expose `navigator.connection.type`.
 */
export function isWifiAutoDownloadAllowed({
  isOnline,
  connection,
}: {
  isOnline: boolean;
  connection?: NetworkConnectionLike | null;
}): boolean {
  if (!isOnline || connection?.saveData) {
    return false;
  }
  const type = connection?.type;
  if (typeof type === 'string' && type.length > 0 && type !== 'unknown') {
    return type === 'wifi' || type === 'ethernet';
  }
  return true;
}

/**
 * Selects the next owned PlayQueueItem eligible for automatic offline caching,
 * skipping unowned items, the currently playing item, and already-downloaded or
 * already-attempted items.
 */
export function selectNextAutoDownloadItem(
  queue: readonly PlayQueueItem[],
  {
    currentLibraryItemId,
    downloads,
    attemptedItemIds,
  }: {
    currentLibraryItemId?: string | null;
    downloads: readonly OfflineDownloadRecord[];
    attemptedItemIds?: ReadonlySet<string>;
  }
): { item: PlayQueueItem; libraryItemId: string } | null {
  for (const item of queue) {
    const libraryItemId = item.edition?.libraryItemId ?? item.book.libraryItemId;
    if (!libraryItemId || libraryItemId === currentLibraryItemId) {
      continue;
    }
    if (
      downloads.some((download) => download.libraryItemId === libraryItemId) ||
      attemptedItemIds?.has(libraryItemId)
    ) {
      return null;
    }
    return { item, libraryItemId };
  }
  return null;
}
