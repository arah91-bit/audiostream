import type { CatalogBook, OfflineDownloadRecord, PlayQueueItem } from '@audiostream/shared';
import { describe, expect, it } from 'vitest';
import {
  isWifiAutoDownloadAllowed,
  selectNextAutoDownloadItem,
} from './queueDownloadPolicy';

function makeBook(id: string, libraryItemId: string | null): CatalogBook {
  return {
    id,
    title: `Book ${id}`,
    subtitle: null,
    authors: ['Author'],
    series: [],
    summary: null,
    coverUrl: null,
    inLibrary: Boolean(libraryItemId),
    libraryItemId,
    defaultEdition: {
      asins: [`ASIN-${id}`],
      primaryAsin: `ASIN-${id}`,
      title: `Book ${id}`,
      narrators: [],
      isGraphicAudio: false,
      isUnabridged: true,
      isUsaRegion: true,
      releaseDate: null,
      minutes: 60,
      partCount: 1,
      coverUrl: null,
      libraryItemId,
    },
    editions: [],
  };
}

function makeQueueItem(id: string, libraryItemId: string | null): PlayQueueItem {
  const book = makeBook(id, libraryItemId);
  return {
    book,
    edition: book.defaultEdition,
    addedAt: 1000,
    source: 'manual',
  };
}

function makeDownload(libraryItemId: string): OfflineDownloadRecord {
  const book = makeBook(`book-${libraryItemId}`, libraryItemId);
  return {
    libraryItemId,
    book,
    session: {
      sessionId: `offline-${libraryItemId}`,
      libraryItemId,
      title: book.title,
      authorName: 'Author',
      narratorName: null,
      coverUrl: '',
      duration: 600,
      currentTime: 0,
      chapters: [],
      tracks: [],
    },
    trackUrls: [],
    totalBytes: 1024,
    downloadedAt: 1000,
  };
}

describe('isWifiAutoDownloadAllowed', () => {
  it.each([
    { label: 'wifi when online', isOnline: true, connection: { type: 'wifi' }, expected: true },
    { label: 'ethernet when online', isOnline: true, connection: { type: 'ethernet' }, expected: true },
    { label: 'cellular connection', isOnline: true, connection: { type: 'cellular', effectiveType: '4g' }, expected: false },
    { label: 'saveData enabled on wifi', isOnline: true, connection: { type: 'wifi', saveData: true }, expected: false },
    { label: 'none connection type', isOnline: true, connection: { type: 'none' }, expected: false },
    { label: 'offline browser', isOnline: false, connection: { type: 'wifi' }, expected: false },
    { label: 'undetectable connection type (missing type)', isOnline: true, connection: { effectiveType: '4g', saveData: false }, expected: true },
    { label: 'unknown connection type', isOnline: true, connection: { type: 'unknown' }, expected: true },
    { label: 'missing navigator.connection', isOnline: true, connection: undefined, expected: true },
  ])('returns $expected for $label', ({ isOnline, connection, expected }) => {
    expect(isWifiAutoDownloadAllowed({ isOnline, connection })).toBe(expected);
  });
});

describe('selectNextAutoDownloadItem', () => {
  it('picks the first owned PlayQueueItem skipping unowned and current playing items', () => {
    const unowned = makeQueueItem('b1', null);
    const current = makeQueueItem('b2', 'item-current');
    const nextOwned = makeQueueItem('b3', 'item-next');
    const laterOwned = makeQueueItem('b4', 'item-later');

    expect(
      selectNextAutoDownloadItem([unowned, current, nextOwned, laterOwned], {
        currentLibraryItemId: 'item-current',
        downloads: [],
      })
    ).toEqual({ item: nextOwned, libraryItemId: 'item-next' });
  });

  it('uses edition.libraryItemId when book.libraryItemId is null', () => {
    const book = makeBook('b1', null);
    const edition = { ...book.defaultEdition, libraryItemId: 'item-edition' };
    const queueItem: PlayQueueItem = { book, edition, addedAt: 1000, source: 'manual' };

    expect(
      selectNextAutoDownloadItem([queueItem], {
        currentLibraryItemId: 'item-current',
        downloads: [],
      })
    ).toEqual({ item: queueItem, libraryItemId: 'item-edition' });
  });

  it('returns null when the next owned item is already downloaded or already attempted', () => {
    const nextOwned = makeQueueItem('b1', 'item-next');

    expect(
      selectNextAutoDownloadItem([nextOwned], {
        currentLibraryItemId: 'item-current',
        downloads: [makeDownload('item-next')],
      })
    ).toBeNull();

    expect(
      selectNextAutoDownloadItem([nextOwned], {
        currentLibraryItemId: 'item-current',
        downloads: [],
        attemptedItemIds: new Set(['item-next']),
      })
    ).toBeNull();
  });
});
