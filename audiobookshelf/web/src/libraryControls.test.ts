import { beforeEach, describe, expect, it } from 'vitest';
import {
  matchesLibraryStatusFilter,
  sortLibraryItems,
  type CatalogBook,
  type SavedBook,
} from '@audiostream/shared';
import {
  DEFAULT_COLLECTION_VIEW_CONTROLS,
  DEFAULT_SAVED_VIEW_CONTROLS,
  readLibraryViewControls,
  writeLibraryViewControls,
} from './libraryControls';

function makeBook(overrides: Partial<CatalogBook> = {}): CatalogBook {
  const id = overrides.id ?? 'book-1';
  const title = overrides.title ?? 'Book 1';
  return {
    id,
    title,
    subtitle: null,
    authors: ['Author A'],
    series: [],
    summary: null,
    coverUrl: null,
    inLibrary: true,
    libraryItemId: `lib-${id}`,
    defaultEdition: {
      asins: [`ASIN-${id}`],
      primaryAsin: `ASIN-${id}`,
      title,
      narrators: [],
      isGraphicAudio: false,
      isUnabridged: true,
      isUsaRegion: true,
      releaseDate: '2022-01-01',
      minutes: 300,
      partCount: 1,
      coverUrl: null,
      libraryItemId: `lib-${id}`,
    },
    editions: [],
    progress: null,
    ...overrides,
  };
}

describe('library filter, sort, and sticky controls helpers', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('filters books by listening and download status', () => {
    const unstarted = makeBook({ id: 'unstarted', progress: null });
    const inProgress = makeBook({
      id: 'in-progress',
      progress: {
        currentTime: 600,
        duration: 1800,
        progress: 0.33,
        isFinished: false,
        lastUpdate: 2000,
      },
    });
    const finished = makeBook({
      id: 'finished',
      progress: {
        currentTime: 1800,
        duration: 1800,
        progress: 1,
        isFinished: true,
        lastUpdate: 3000,
      },
    });
    const downloadedIds = new Set(['lib-in-progress']);
    const books = [unstarted, inProgress, finished];

    expect(
      books.filter((b) => matchesLibraryStatusFilter(b, 'all', downloadedIds)).map((b) => b.id)
    ).toEqual(['unstarted', 'in-progress', 'finished']);
    expect(
      books.filter((b) => matchesLibraryStatusFilter(b, 'in-progress', downloadedIds)).map((b) => b.id)
    ).toEqual(['in-progress']);
    expect(
      books.filter((b) => matchesLibraryStatusFilter(b, 'unstarted', downloadedIds)).map((b) => b.id)
    ).toEqual(['unstarted']);
    expect(
      books.filter((b) => matchesLibraryStatusFilter(b, 'finished', downloadedIds)).map((b) => b.id)
    ).toEqual(['finished']);
    expect(
      books.filter((b) => matchesLibraryStatusFilter(b, 'downloaded', downloadedIds)).map((b) => b.id)
    ).toEqual(['in-progress']);
  });

  it('sorts by Last Played, Recently Added, Title (natural), Author, Progress, and Duration with reverse toggle and pinned priority', () => {
    const b10: SavedBook = {
      id: 'b10',
      book: makeBook({
        id: 'b10',
        title: 'Book 10',
        authors: ['Zoe'],
        defaultEdition: { ...makeBook().defaultEdition, minutes: 120 },
        progress: {
          currentTime: 300,
          duration: 1200,
          progress: 0.25,
          isFinished: false,
          lastUpdate: 1000,
        },
      }),
      isBookmarked: true,
      isPinned: false,
      pinnedAt: null,
      unstartedGrab: null,
      savedAt: 5000,
      updatedAt: 5000,
    };
    const b2: SavedBook = {
      id: 'b2',
      book: makeBook({
        id: 'b2',
        title: 'Book 2',
        authors: ['Alice'],
        defaultEdition: { ...makeBook().defaultEdition, minutes: 600 },
        progress: {
          currentTime: 900,
          duration: 1200,
          progress: 0.75,
          isFinished: false,
          lastUpdate: 3000,
        },
      }),
      isBookmarked: true,
      isPinned: true,
      pinnedAt: 9000,
      unstartedGrab: null,
      savedAt: 1000,
      updatedAt: 1000,
    };
    const b3: SavedBook = {
      id: 'b3',
      book: makeBook({
        id: 'b3',
        title: 'Book 3',
        authors: ['Bob'],
        defaultEdition: { ...makeBook().defaultEdition, minutes: 300 },
        progress: null,
      }),
      isBookmarked: true,
      isPinned: false,
      pinnedAt: null,
      unstartedGrab: null,
      savedAt: 3000,
      updatedAt: 3000,
    };

    const items = [b10, b2, b3];
    const sort = (
      sortBy: 'last-played' | 'recently-added' | 'title' | 'author' | 'progress' | 'duration',
      reversed = false,
      respectPins = false
    ) =>
      sortLibraryItems(items, {
        sortBy,
        reversed,
        getBook: (s) => s.book,
        getAddedAt: (s) => s.savedAt,
        isPinnedFirst: respectPins ? (s) => Boolean(s.isPinned) : undefined,
      }).map((s) => s.id);

    expect(sort('last-played')).toEqual(['b2', 'b10', 'b3']);
    expect(sort('last-played', true)).toEqual(['b10', 'b2', 'b3']);
    expect(sort('recently-added')).toEqual(['b10', 'b3', 'b2']);
    expect(sort('recently-added', true)).toEqual(['b2', 'b3', 'b10']);
    expect(sort('title')).toEqual(['b2', 'b3', 'b10']);
    expect(sort('title', true)).toEqual(['b10', 'b3', 'b2']);
    expect(sort('author')).toEqual(['b2', 'b3', 'b10']);
    expect(sort('author', true)).toEqual(['b10', 'b3', 'b2']);
    expect(sort('progress')).toEqual(['b2', 'b10', 'b3']);
    expect(sort('progress', true)).toEqual(['b3', 'b10', 'b2']);
    expect(sort('duration')).toEqual(['b2', 'b3', 'b10']);
    expect(sort('duration', true)).toEqual(['b10', 'b3', 'b2']);

    // With pins respected, b2 stays first even when reversed Title puts b10 before b3
    expect(sort('title', true, true)).toEqual(['b2', 'b10', 'b3']);
  });

  it('persists sticky filter, sort, reverse, and layout controls in localStorage', () => {
    expect(readLibraryViewControls('saved', DEFAULT_SAVED_VIEW_CONTROLS)).toEqual(
      DEFAULT_SAVED_VIEW_CONTROLS
    );
    expect(
      readLibraryViewControls('collection:author', DEFAULT_COLLECTION_VIEW_CONTROLS)
    ).toEqual(DEFAULT_COLLECTION_VIEW_CONTROLS);

    writeLibraryViewControls('saved', {
      statusFilter: 'in-progress',
      sortBy: 'title',
      sortReversed: true,
      layout: 'grid',
    });

    expect(readLibraryViewControls('saved', DEFAULT_SAVED_VIEW_CONTROLS)).toEqual({
      statusFilter: 'in-progress',
      sortBy: 'title',
      sortReversed: true,
      layout: 'grid',
    });
  });
});
