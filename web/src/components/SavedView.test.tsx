import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  CatalogBook,
  OfflineDownloadRecord,
  PlaybackSession,
  SavedBook,
} from '@audiostream/shared';
import { SavedView } from './SavedView';

function makeBook(overrides: Partial<CatalogBook> = {}): CatalogBook {
  const id = overrides.id ?? 'author::book';
  const title = overrides.title ?? 'Sample Book';
  return {
    id,
    title,
    subtitle: null,
    authors: ['Brandon Sanderson'],
    series: [],
    summary: null,
    coverUrl: null,
    inLibrary: false,
    libraryItemId: null,
    defaultEdition: {
      asins: ['B001'],
      primaryAsin: 'B001',
      title,
      narrators: ['Michael Kramer'],
      isGraphicAudio: false,
      isUnabridged: true,
      isUsaRegion: true,
      releaseDate: '2020-01-01',
      minutes: 600,
      partCount: 1,
      coverUrl: null,
      libraryItemId: null,
    },
    editions: [],
    ...overrides,
  };
}

function makeSaved(
  bookOverrides: Partial<CatalogBook>,
  savedOverrides: Partial<SavedBook> = {}
): SavedBook {
  const book = makeBook(bookOverrides);
  return {
    id: book.id,
    book,
    isBookmarked: true,
    isPinned: false,
    pinnedAt: null,
    unstartedGrab: null,
    savedAt: 1000,
    updatedAt: 1000,
    ...savedOverrides,
  };
}

describe('SavedView', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('shows the personal rating in both Saved layouts', async () => {
    const user = userEvent.setup();
    render(
      <SavedView
        items={[makeSaved({ title: 'Rated Book' })]}
        onSelectBook={vi.fn()}
        onPlayLibraryItem={vi.fn()}
        onDismissGrab={vi.fn()}
        onToggleSave={vi.fn()}
        getPersonalRating={() => 4}
      />
    );

    expect(screen.getByLabelText('Your rating: 4 out of 5 stars')).toHaveTextContent('4/5');
    await user.click(screen.getByRole('button', { name: 'Grid view' }));
    expect(screen.getByLabelText('Your rating: 4 out of 5 stars')).toHaveTextContent('4/5');
  });

  it('keeps pinned SavedBooks at the top and triggers onTogglePin when pinning or unpinning', async () => {
    const user = userEvent.setup();
    const onTogglePin = vi.fn();

    const alpha = makeSaved(
      { id: 'b-alpha', title: 'Alpha Book' },
      { savedAt: 3000, updatedAt: 3000, isPinned: false }
    );
    const zebra = makeSaved(
      { id: 'b-zebra', title: 'Zebra Favorite' },
      { savedAt: 1000, updatedAt: 1000, isPinned: true, pinnedAt: 2000 }
    );

    render(
      <SavedView
        items={[alpha, zebra]}
        onSelectBook={vi.fn()}
        onPlayLibraryItem={vi.fn()}
        onDismissGrab={vi.fn()}
        onToggleSave={vi.fn()}
        onTogglePin={onTogglePin}
      />
    );

    const bookmarkedSection = screen.getByRole('region', { name: /Bookmarked/i });
    const titles = within(bookmarkedSection)
      .getAllByText(/^(Alpha Book|Zebra Favorite)$/)
      .map((el) => el.textContent);
    expect(titles).toEqual(['Zebra Favorite', 'Alpha Book']);

    await user.click(
      within(bookmarkedSection).getByRole('button', { name: 'Pin Alpha Book' })
    );
    expect(onTogglePin).toHaveBeenCalledWith(alpha);

    await user.click(
      within(bookmarkedSection).getByRole('button', { name: 'Unpin Zebra Favorite' })
    );
    expect(onTogglePin).toHaveBeenCalledWith(zebra);
  });

  it('filters by status chips, sorts with reverse toggle, switches Grid vs List layout, and persists controls across remounts', async () => {
    const user = userEvent.setup();

    const unstartedBook = makeSaved(
      {
        id: 'b-2',
        title: 'Book 2',
        authors: ['Alice'],
        inLibrary: true,
        libraryItemId: 'item-2',
        defaultEdition: {
          ...makeBook().defaultEdition,
          libraryItemId: 'item-2',
          minutes: 600,
        },
        progress: null,
      },
      { savedAt: 1000, updatedAt: 1000 }
    );
    const inProgressBook = makeSaved(
      {
        id: 'b-10',
        title: 'Book 10',
        authors: ['Zoe'],
        inLibrary: true,
        libraryItemId: 'item-10',
        defaultEdition: {
          ...makeBook().defaultEdition,
          libraryItemId: 'item-10',
          minutes: 120,
        },
        progress: {
          currentTime: 900,
          duration: 1800,
          progress: 0.5,
          isFinished: false,
          lastUpdate: 4000,
        },
      },
      { savedAt: 2000, updatedAt: 2000 }
    );
    const finishedBook = makeSaved(
      {
        id: 'b-3',
        title: 'Book 3',
        authors: ['Bob'],
        inLibrary: true,
        libraryItemId: 'item-3',
        defaultEdition: {
          ...makeBook().defaultEdition,
          libraryItemId: 'item-3',
          minutes: 300,
        },
        progress: {
          currentTime: 1800,
          duration: 1800,
          progress: 1,
          isFinished: true,
          lastUpdate: 2000,
        },
      },
      { savedAt: 3000, updatedAt: 3000 }
    );

    const downloadRecord: OfflineDownloadRecord = {
      libraryItemId: 'item-10',
      book: inProgressBook.book,
      session: {
        sessionId: 'offline-item-10',
        libraryItemId: 'item-10',
        title: 'Book 10',
        authorName: 'Zoe',
        narratorName: null,
        coverUrl: '/api/covers/item-10',
        duration: 1800,
        currentTime: 900,
        chapters: [],
        tracks: [],
      } satisfies PlaybackSession,
      trackUrls: [],
      totalBytes: 1024,
      downloadedAt: 5000,
    };

    const { unmount } = render(
      <SavedView
        items={[unstartedBook, inProgressBook, finishedBook]}
        downloads={[downloadRecord]}
        onSelectBook={vi.fn()}
        onPlayLibraryItem={vi.fn()}
        onDismissGrab={vi.fn()}
        onToggleSave={vi.fn()}
        onTogglePin={vi.fn()}
      />
    );

    const bookmarkedSection = screen.getByRole('region', { name: /Bookmarked/i });

    // Status filter chips
    await user.click(
      within(bookmarkedSection).getByRole('button', { name: 'In Progress' })
    );
    expect(within(bookmarkedSection).getByText('Book 10')).toBeInTheDocument();
    expect(within(bookmarkedSection).queryByText('Book 2')).not.toBeInTheDocument();
    expect(within(bookmarkedSection).queryByText('Book 3')).not.toBeInTheDocument();

    await user.click(
      within(bookmarkedSection).getByRole('button', { name: 'Finished' })
    );
    expect(within(bookmarkedSection).getByText('Book 3')).toBeInTheDocument();
    expect(within(bookmarkedSection).queryByText('Book 10')).not.toBeInTheDocument();

    await user.click(
      within(bookmarkedSection).getByRole('button', { name: 'Unstarted' })
    );
    expect(within(bookmarkedSection).getByText('Book 2')).toBeInTheDocument();
    expect(within(bookmarkedSection).queryByText('Book 3')).not.toBeInTheDocument();

    await user.click(
      within(bookmarkedSection).getByRole('button', { name: 'Downloaded' })
    );
    expect(within(bookmarkedSection).getByText('Book 10')).toBeInTheDocument();
    expect(within(bookmarkedSection).queryByText('Book 2')).not.toBeInTheDocument();

    await user.click(
      within(bookmarkedSection).getByRole('button', { name: 'All' })
    );

    // Sort by Title (natural order: Book 2, Book 3, Book 10), then reverse
    await user.selectOptions(
      within(bookmarkedSection).getByLabelText('Sort'),
      'title'
    );
    const orderedTitles = within(bookmarkedSection)
      .getAllByText(/^Book \d+$/)
      .map((el) => el.textContent);
    expect(orderedTitles).toEqual(['Book 2', 'Book 3', 'Book 10']);

    await user.click(
      within(bookmarkedSection).getByRole('button', { name: /Reverse sort order/i })
    );
    const reversedTitles = within(bookmarkedSection)
      .getAllByText(/^Book \d+$/)
      .map((el) => el.textContent);
    expect(reversedTitles).toEqual(['Book 10', 'Book 3', 'Book 2']);

    // Layout toggle: Grid vs List
    await user.click(
      within(bookmarkedSection).getByRole('button', { name: 'Grid view' })
    );
    expect(
      within(bookmarkedSection).getByTestId('saved-books-container')
    ).toHaveAttribute('data-layout', 'grid');

    // Remount -> sticky controls restored
    unmount();
    render(
      <SavedView
        items={[unstartedBook, inProgressBook, finishedBook]}
        downloads={[downloadRecord]}
        onSelectBook={vi.fn()}
        onPlayLibraryItem={vi.fn()}
        onDismissGrab={vi.fn()}
        onToggleSave={vi.fn()}
        onTogglePin={vi.fn()}
      />
    );
    const remounted = screen.getByRole('region', { name: /Bookmarked/i });
    expect(within(remounted).getByLabelText('Sort')).toHaveValue('title');
    expect(
      within(remounted).getByRole('button', { name: /Reverse sort order/i })
    ).toHaveAttribute('aria-pressed', 'true');
    expect(
      within(remounted).getByTestId('saved-books-container')
    ).toHaveAttribute('data-layout', 'grid');
    expect(
      within(remounted)
        .getAllByText(/^Book \d+$/)
        .map((el) => el.textContent)
    ).toEqual(['Book 10', 'Book 3', 'Book 2']);
  });
});
