import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import type { CatalogBook, Edition } from '@audiostream/shared';
import { readOfflineMutations, rememberBookNotes } from '../offline/offlineStore';
import { bookNoteId } from './BookNotes';
import { BookDetailModal } from './BookDetailModal';

function makeEdition(overrides: Partial<Edition> = {}): Edition {
  return {
    asins: ['B001234567'],
    primaryAsin: 'B001234567',
    title: 'The Way of Kings',
    narrators: ['Michael Kramer', 'Kate Reading'],
    isGraphicAudio: false,
    isUnabridged: true,
    isUsaRegion: true,
    releaseDate: '2010-08-31',
    minutes: 2700,
    partCount: 1,
    coverUrl: 'https://example.com/cover.jpg',
    libraryItemId: null,
    ...overrides,
  };
}

function makeCatalogBook(overrides: Partial<CatalogBook> = {}): CatalogBook {
  const gaEdition = makeEdition({
    primaryAsin: 'B00GA00001',
    asins: ['B00GA00001', 'B00GA00002'],
    isGraphicAudio: true,
    partCount: 2,
    narrators: ['Full Cast'],
    minutes: 2400,
  });
  const unabridgedEdition = makeEdition();

  return {
    id: 'book-1',
    title: 'The Way of Kings',
    subtitle: 'Book One of the Stormlight Archive',
    authors: ['Brandon Sanderson'],
    series: [{ title: 'The Stormlight Archive', seq: '1' }],
    summary:
      '<p>Roshar is a world of stone and storms. Uncanny tempests of incredible power sweep across the rocky terrain.</p>',
    coverUrl: 'https://example.com/cover.jpg',
    inLibrary: false,
    libraryItemId: null,
    defaultEdition: gaEdition,
    editions: [gaEdition, unabridgedEdition],
    ...overrides,
  };
}

describe('BookDetailModal (CatalogBook bottom sheet)', () => {
  it('allows setting, updating, and clearing a 1-5 star personal rating', async () => {
    const user = userEvent.setup();
    const onRate = vi.fn();
    const book = makeCatalogBook();
    const { rerender } = render(
      <BookDetailModal
        book={book}
        activeGrab={null}
        onClose={vi.fn()}
        onPlayLibraryItem={vi.fn()}
        onGrabEdition={vi.fn()}
        personalRating={null}
        onRate={onRate}
      />
    );

    await user.click(screen.getByRole('button', { name: 'Rate 4 stars' }));
    expect(onRate).toHaveBeenCalledWith(book, 4);

    rerender(
      <BookDetailModal
        book={book}
        activeGrab={null}
        onClose={vi.fn()}
        onPlayLibraryItem={vi.fn()}
        onGrabEdition={vi.fn()}
        personalRating={4}
        onRate={onRate}
      />
    );
    expect(screen.getByRole('button', { name: 'Rate 4 stars' })).toHaveAttribute('aria-pressed', 'true');

    await user.click(screen.getByRole('button', { name: 'Rate 5 stars' }));
    expect(onRate).toHaveBeenCalledWith(book, 5);

    await user.click(screen.getByRole('button', { name: 'Clear rating' }));
    expect(onRate).toHaveBeenCalledWith(book, null);
  });

  it('can edit a cached BookNote offline and delete it after reopening', async () => {
    const user = userEvent.setup();
    const userId = 'offline-note-user';
    const book = makeCatalogBook();
    const bookId = bookNoteId(book);
    const onPendingSyncCountChange = vi.fn();
    rememberBookNotes(userId, [{ bookId, text: 'Cached note', updatedAt: 100 }]);

    render(
      <BookDetailModal
        book={book}
        activeGrab={null}
        isOnline={false}
        bookNotesSync={{ userId, isOnline: false, pendingSyncCount: 0, onPendingSyncCountChange }}
        onClose={vi.fn()}
        onPlayLibraryItem={vi.fn()}
        onGrabEdition={vi.fn()}
      />
    );

    await user.click(screen.getByRole('button', { name: 'Notes' }));
    const input = screen.getByRole('textbox', { name: 'Personal note' });
    expect(input).toHaveValue('Cached note');
    await user.clear(input);
    await user.type(input, 'Offline edit');
    await user.click(screen.getByRole('button', { name: 'Save note' }));
    expect(readOfflineMutations(userId)).toEqual([
      expect.objectContaining({ type: 'book_note', bookId, text: 'Offline edit' }),
    ]);

    await user.click(screen.getByRole('button', { name: 'Notes' }));
    await user.click(screen.getByRole('button', { name: 'Notes' }));
    expect(screen.getByRole('textbox', { name: 'Personal note' })).toHaveValue('Offline edit');
    await user.click(screen.getByRole('button', { name: 'Delete note' }));
    expect(screen.getByRole('textbox', { name: 'Personal note' })).toHaveValue('');
    expect(readOfflineMutations(userId)).toEqual([
      expect.objectContaining({ type: 'book_note', bookId, text: null }),
    ]);
    expect(onPendingSyncCountChange).toHaveBeenLastCalledWith(1);
  });

  it('opens session history for the LibraryItem and pages through older sessions', async () => {
    const upstream = vi.fn<typeof fetch>().mockImplementation(async (url) => {
      if (url === '/api/stats/items/item-7/sessions?page=0') {
        return Response.json({
          total: 11, numPages: 2, page: 0, itemsPerPage: 10,
          sessions: [{ id: 's1', date: '2025-03-04', timeListening: 1200, startTime: 0, currentTime: 1200 }],
        });
      }
      expect(url).toBe('/api/stats/items/item-7/sessions?page=1');
      return Response.json({
        total: 11, numPages: 2, page: 1, itemsPerPage: 10,
        sessions: [{ id: 's2', date: '2025-01-14', timeListening: 600, startTime: 0, currentTime: 600 }],
      });
    });
    vi.stubGlobal('fetch', upstream);
    try {
      const user = userEvent.setup();
      const edition = makeEdition({ libraryItemId: 'item-7' });
      render(
        <BookDetailModal
          book={makeCatalogBook({
            inLibrary: true, libraryItemId: 'item-7', defaultEdition: edition, editions: [edition],
          })}
          activeGrab={null}
          onClose={vi.fn()}
          onPlayLibraryItem={vi.fn()}
          onGrabEdition={vi.fn()}
        />
      );

      expect(upstream).not.toHaveBeenCalled();
      await user.click(screen.getByRole('button', { name: 'Listening session history' }));
      expect(await screen.findByText('Mar 4, 2025')).toBeInTheDocument();
      expect(screen.getByText('20m listened')).toBeInTheDocument();

      await user.click(screen.getByRole('button', { name: 'Older sessions' }));
      expect(await screen.findByText('Jan 14, 2025')).toBeInTheDocument();
      expect(screen.queryByText('Mar 4, 2025')).not.toBeInTheDocument();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('preserves prose formatting while removing disallowed synopsis markup', () => {
    const book = makeCatalogBook({
      summary: [
        '<p onclick="">A <strong>bold</strong> and <em>quiet</em> world.<br>Chapter one.</p>',
        '<ul><li>Stone</li></ul><ol><li>Storms</li></ol>',
        '<script type="application/json">{"fixture":"metadata"}</script>',
        '<button type="button">Extra detail</button>',
        '<a href="javascript:">More about Roshar</a>',
      ].join(''),
    });

    render(
      <BookDetailModal
        book={book}
        activeGrab={null}
        onClose={vi.fn()}
        onPlayLibraryItem={vi.fn()}
        onGrabEdition={vi.fn()}
      />
    );

    const synopsis = screen.getByText(/Chapter one/).parentElement;
    expect(synopsis?.querySelector('script, button, [onclick], [href]')).toBeNull();
    expect(synopsis?.querySelector('p strong')).toHaveTextContent('bold');
    expect(synopsis?.querySelector('p em')).toHaveTextContent('quiet');
    expect(synopsis?.querySelector('p br')).toBeInTheDocument();
    expect(synopsis?.querySelector('ul > li')).toHaveTextContent('Stone');
    expect(synopsis?.querySelector('ol > li')).toHaveTextContent('Storms');
    expect(synopsis).toHaveTextContent('More about Roshar');
    expect(synopsis).not.toHaveTextContent('metadata');
  });

  it('renders full synopsis, narrators, duration, Edition selector, Import & Play, and interactive Author/Series links for unowned books', async () => {
    const user = userEvent.setup();
    const book = makeCatalogBook();
    const onPlayLibraryItem = vi.fn();
    const onGrabEdition = vi.fn();
    const onSelectAuthor = vi.fn();
    const onSelectSeries = vi.fn();
    const onAddToQueue = vi.fn();
    const onToggleSave = vi.fn();

    render(
      <BookDetailModal
        book={book}
        activeGrab={null}
        onClose={vi.fn()}
        onPlayLibraryItem={onPlayLibraryItem}
        onGrabEdition={onGrabEdition}
        onSelectAuthor={onSelectAuthor}
        onSelectSeries={onSelectSeries}
        onAddToQueue={onAddToQueue}
        onToggleSave={onToggleSave}
      />
    );

    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(screen.getByText('The Way of Kings')).toBeInTheDocument();
    expect(
      screen.getByText(/Roshar is a world of stone and storms/i)
    ).toBeInTheDocument();
    expect(screen.getByText(/Narrated by Full Cast/i)).toBeInTheDocument();
    expect(screen.getAllByText('40h 0m').length).toBeGreaterThanOrEqual(1);

    // Interactive Author and Series links
    await user.click(screen.getByRole('button', { name: 'Brandon Sanderson' }));
    expect(onSelectAuthor).toHaveBeenCalledWith('Brandon Sanderson');

    await user.click(
      screen.getByRole('button', { name: /The Stormlight Archive #1/i })
    );
    expect(onSelectSeries).toHaveBeenCalledWith('The Stormlight Archive');

    // Secondary action hooks
    await user.click(screen.getByRole('button', { name: /\+ Queue/i }));
    expect(onAddToQueue).toHaveBeenCalledWith(book, book.editions[0]);

    await user.click(screen.getByRole('button', { name: /^Save$/i }));
    expect(onToggleSave).toHaveBeenCalledWith(book);

    // Switch edition from GraphicAudio to Unabridged
    await user.click(screen.getByRole('button', { name: /Unabridged/i }));
    expect(
      screen.getByRole('button', { name: 'Narrated by Michael Kramer' })
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Kate Reading' })).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /^Save$/i }));
    expect(onToggleSave).toHaveBeenLastCalledWith({
      ...book,
      defaultEdition: book.editions[1],
      libraryItemId: null,
      progress: undefined,
    });

    // Unowned action is Import & Play
    await user.click(screen.getByRole('button', { name: /Import & Play/i }));
    expect(onGrabEdition).toHaveBeenCalledWith(
      'The Way of Kings',
      book.editions[1], true
    );
  });

  it.each([
    { partOneId: null, action: 'Import & Play' },
    { partOneId: 'abs-part-1', action: 'Play' },
  ])('offers $action for a multipart GraphicAudio Edition based on Part 1', async ({ partOneId, action }) => {
    const user = userEvent.setup();
    const book = makeCatalogBook({ inLibrary: true, libraryItemId: 'abs-other-edition' });
    const edition = { ...book.defaultEdition, libraryItemId: partOneId };
    book.defaultEdition = edition;
    book.editions[0] = edition;
    const onPlayLibraryItem = vi.fn();
    const onGrabEdition = vi.fn();

    render(
      <BookDetailModal
        book={book}
        activeGrab={null}
        onClose={vi.fn()}
        onPlayLibraryItem={onPlayLibraryItem}
        onGrabEdition={onGrabEdition}
      />
    );

    await user.click(screen.getByRole('button', { name: action }));
    if (partOneId) {
      expect(onPlayLibraryItem).toHaveBeenCalledWith(partOneId);
    } else {
      expect(onGrabEdition).toHaveBeenCalledWith(book.title, edition);
    }
  });

  it('plays the LibraryItem for the selected owned Edition', async () => {
    const user = userEvent.setup();
    const book = makeCatalogBook();
    const [graphicAudio, unabridged] = book.editions;
    const ownedGraphicAudio = { ...graphicAudio, libraryItemId: 'abs-graphic-audio' };
    const ownedUnabridged = { ...unabridged, libraryItemId: 'abs-unabridged' };
    const ownedBook = {
      ...book,
      inLibrary: true,
      libraryItemId: 'abs-graphic-audio',
      defaultEdition: ownedGraphicAudio,
      editions: [ownedGraphicAudio, ownedUnabridged],
    };
    const onPlayLibraryItem = vi.fn();

    render(
      <BookDetailModal
        book={ownedBook}
        activeGrab={null}
        onClose={vi.fn()}
        onPlayLibraryItem={onPlayLibraryItem}
        onGrabEdition={vi.fn()}
      />
    );

    await user.click(screen.getByRole('button', { name: 'Play' }));
    expect(onPlayLibraryItem).toHaveBeenLastCalledWith('abs-graphic-audio');

    await user.click(screen.getByRole('button', { name: /Unabridged/i }));
    await user.click(screen.getByRole('button', { name: 'Play' }));
    expect(onPlayLibraryItem).toHaveBeenLastCalledWith('abs-unabridged');
  });

  it('renders Play, Download, Mark Finished, and Reset Progress for owned LibraryItem and calls BFF progress routes', async () => {
    const user = userEvent.setup();
    const ownedEdition = makeEdition({ libraryItemId: 'item-99' });
    const book = makeCatalogBook({
      inLibrary: true,
      libraryItemId: 'item-99',
      defaultEdition: ownedEdition,
      editions: [ownedEdition],
    });

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === '/api/items/item-99/progress/finish') {
        return new Response(JSON.stringify({ ok: true, isFinished: true }), {
          status: 200,
        });
      }
      if (url === '/api/items/item-99/progress/reset') {
        return new Response(JSON.stringify({ ok: true, isFinished: false }), {
          status: 200,
        });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const onPlayLibraryItem = vi.fn();
    const onDownload = vi.fn();
    const onProgressUpdated = vi.fn();

    render(
      <BookDetailModal
        book={book}
        activeGrab={null}
        onClose={vi.fn()}
        onPlayLibraryItem={onPlayLibraryItem}
        onGrabEdition={vi.fn()}
        onDownload={onDownload}
        onProgressUpdated={onProgressUpdated}
      />
    );

    expect(screen.getByText('In Library')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /^Play$/i }));
    expect(onPlayLibraryItem).toHaveBeenCalledWith('item-99');

    await user.click(screen.getByRole('button', { name: /Download/i }));
    expect(onDownload).toHaveBeenCalledWith('item-99');

    await user.click(screen.getByRole('button', { name: /Mark Finished/i }));
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/items/item-99/progress/finish',
        expect.objectContaining({ method: 'POST' })
      );
    });
    expect(onProgressUpdated).toHaveBeenCalledWith('item-99', {
      isFinished: true,
    });

    await user.click(screen.getByRole('button', { name: /Reset Progress/i }));
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onProgressUpdated).toHaveBeenCalledTimes(1);
    await user.click(screen.getByRole('button', { name: /Reset Progress/i }));
    await user.click(screen.getByRole('button', { name: 'Reset to start' }));
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/items/item-99/progress/reset',
        expect.objectContaining({ method: 'POST' })
      );
    });
    expect(onProgressUpdated).toHaveBeenCalledWith('item-99', {
      isFinished: false,
    });
  });

  it('prefers Play over a stale processing activeGrab when the book already has a libraryItemId', async () => {
    const user = userEvent.setup();
    const ownedEdition = makeEdition({
      primaryAsin: 'B003C26RG4',
      asins: ['B003C26RG4'],
      libraryItemId: 'ed745720-17bc-442c-af0d-c8b3243dce8c',
    });
    const book = makeCatalogBook({
      title: "Sheepfarmer's Daughter",
      inLibrary: true,
      libraryItemId: 'ed745720-17bc-442c-af0d-c8b3243dce8c',
      defaultEdition: ownedEdition,
      editions: [ownedEdition],
    });
    const onPlayLibraryItem = vi.fn();

    render(
      <BookDetailModal
        book={book}
        activeGrab={{
          id: 'grab-B003C26RG4',
          title: "Sheepfarmer's Daughter",
          asins: ['B003C26RG4'],
          status: 'processing',
          progress: 100,
          message: 'Importing into your library…',
          libraryItemId: null,
        }}
        onClose={vi.fn()}
        onPlayLibraryItem={onPlayLibraryItem}
        onGrabEdition={vi.fn()}
      />
    );

    expect(
      screen.queryByText(/Importing into your library/i)
    ).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /^Play$/i }));
    expect(onPlayLibraryItem).toHaveBeenCalledWith(
      'ed745720-17bc-442c-af0d-c8b3243dce8c'
    );
  });

  it('renders full book metadata (Series, Author, Narrator, Length, Edition, Released, Genre, Publisher, Rating, ASIN) below synopsis with clickable links', async () => {
    const user = userEvent.setup();
    const onSelectSeries = vi.fn();
    const onSelectAuthor = vi.fn();
    const onSelectNarrator = vi.fn();
    const onSelectGenre = vi.fn();
    const onSelectPublisher = vi.fn();

    const edition = makeEdition({
      asins: ['B0HR78QRF1'],
      primaryAsin: 'B0HR78QRF1',
      narrators: ['Aubrey Parsons'],
      minutes: 436,
      isGraphicAudio: false,
      isUnabridged: true,
      releaseDate: '2026-11-30',
      publisher: 'Weirdstone Publishing',
    });
    const book = makeCatalogBook({
      title: 'Close to Home',
      authors: ['David J. Gatward'],
      series: [{ title: 'DCI Harry Grimm', seq: '25' }],
      summary: '<p>A new DCI Harry Grimm thriller.</p>',
      genres: ['Science Fiction & Fantasy > Fantasy > Epic'],
      publisher: 'Weirdstone Publishing',
      rating: 5,
      defaultEdition: edition,
      editions: [edition],
    });

    render(
      <BookDetailModal
        book={book}
        activeGrab={null}
        onClose={vi.fn()}
        onPlayLibraryItem={vi.fn()}
        onGrabEdition={vi.fn()}
        onSelectSeries={onSelectSeries}
        onSelectAuthor={onSelectAuthor}
        onSelectNarrator={onSelectNarrator}
        onSelectGenre={onSelectGenre}
        onSelectPublisher={onSelectPublisher}
      />
    );

    expect(screen.getByText('DCI Harry Grimm #25')).toBeInTheDocument();
    expect(screen.getByText('11/30/2026')).toBeInTheDocument();
    expect(screen.getByText('Weirdstone Publishing')).toBeInTheDocument();
    expect(screen.getByText('5')).toBeInTheDocument();
    expect(screen.getByText('B0HR78QRF1')).toBeInTheDocument();
    expect(screen.getByText('Released')).toBeInTheDocument();
    expect(screen.getByText('Genre')).toBeInTheDocument();
    expect(screen.getByText('Publisher')).toBeInTheDocument();
    expect(screen.getByText('Rating')).toBeInTheDocument();
    expect(screen.getByText('ASIN')).toBeInTheDocument();

    // Every browsable metadata item under synopsis is clickable
    await user.click(
      screen.getByRole('button', { name: 'DCI Harry Grimm #25' })
    );
    expect(onSelectSeries).toHaveBeenCalledWith('DCI Harry Grimm');

    await user.click(
      screen.getByRole('button', { name: 'David J. Gatward' })
    );
    expect(onSelectAuthor).toHaveBeenCalledWith('David J. Gatward');

    await user.click(
      screen.getByRole('button', { name: 'Narrated by Aubrey Parsons' })
    );
    expect(onSelectNarrator).toHaveBeenCalledWith('Aubrey Parsons');

    await user.click(
      screen.getByRole('button', { name: 'Genre: Science Fiction & Fantasy' })
    );
    expect(onSelectGenre).toHaveBeenCalledWith('Science Fiction & Fantasy');

    await user.click(screen.getByRole('button', { name: 'Genre: Fantasy' }));
    expect(onSelectGenre).toHaveBeenCalledWith('Fantasy');

    await user.click(screen.getByRole('button', { name: 'Genre: Epic' }));
    expect(onSelectGenre).toHaveBeenCalledWith('Epic');

    await user.click(
      screen.getByRole('button', { name: 'Publisher: Weirdstone Publishing' })
    );
    expect(onSelectPublisher).toHaveBeenCalledWith('Weirdstone Publishing');
  });

  it('offers Import & Read for an owned audiobook without starting an audio grab', async () => {
    const edition = makeEdition({ libraryItemId: 'owned', primaryAsin: '', asins: [] });
    const book = makeCatalogBook({ inLibrary: true, libraryItemId: 'owned', defaultEdition: edition, editions: [edition] });
    const read = vi.fn();
    const grab = vi.fn();
    render(<BookDetailModal book={book} activeGrab={null} onClose={vi.fn()}
      onPlayLibraryItem={vi.fn()} onGrabEdition={grab} onImportAndRead={read} />);
    await userEvent.click(screen.getByRole('button', { name: /Import & Read/i }));
    expect(read).toHaveBeenCalledWith(book.title, edition);
    expect(grab).not.toHaveBeenCalled();
  });

  it('shows Import & Read next to Queue and Save for unowned books and triggers onImportAndRead', async () => {
    const user = userEvent.setup();
    const book = makeCatalogBook();
    const onImportAndRead = vi.fn();

    render(
      <BookDetailModal
        book={book}
        activeGrab={null}
        onClose={vi.fn()}
        onPlayLibraryItem={vi.fn()}
        onGrabEdition={vi.fn()}
        onImportAndRead={onImportAndRead}
        onAddToQueue={vi.fn()}
        onToggleSave={vi.fn()}
      />
    );

    expect(
      screen.getByRole('button', { name: /Import & Play/i })
    ).toBeInTheDocument();
    const importReadBtn = screen.getByRole('button', {
      name: /Import & Read/i,
    });
    expect(importReadBtn).toBeInTheDocument();

    await user.click(importReadBtn);
    expect(onImportAndRead).toHaveBeenCalledWith(
      book.title,
      book.defaultEdition
    );
  });

  it('allows inspecting chapters with durations, start timestamps, and Part dividers for owned multi-part CatalogBooks', async () => {
    const fetchMock = vi.fn(async (url: RequestInfo | URL) => {
      if (url === '/api/items/item-ga-1') {
        return Response.json({
          item: {
            id: 'item-ga-1',
            title: 'The Way of Kings',
            subtitle: null,
            authorName: 'Brandon Sanderson',
            narratorName: 'Full Cast',
            seriesName: null,
            duration: 3645,
            coverUrl: '/api/covers/item-ga-1',
            progress: null,
            chapters: [
              { id: 0, start: 0, end: 45, title: 'Opening Credits' },
              { id: 1, start: 45, end: 1245, title: 'Prelude to the Stormlight' },
              { id: 2, start: 1245, end: 3645, title: 'To Kill' },
            ],
            tracks: [
              {
                index: 0,
                ino: 'p1',
                startOffset: 0,
                duration: 1245,
                mimeType: 'audio/mp4',
                streamUrl: '/api/player/stream/item-ga-1/p1',
              },
              {
                index: 1,
                ino: 'p2',
                startOffset: 1245,
                duration: 2400,
                mimeType: 'audio/mp4',
                streamUrl: '/api/player/stream/item-ga-1/p2',
              },
            ],
          },
        });
      }
      throw new Error(`Unexpected fetch: ${String(url)}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    try {
      const user = userEvent.setup();
      const gaOwned = makeEdition({
        primaryAsin: 'B00GA00001',
        asins: ['B00GA00001', 'B00GA00002'],
        isGraphicAudio: true,
        partCount: 2,
        narrators: ['Full Cast'],
        libraryItemId: 'item-ga-1',
      });
      const book = makeCatalogBook({
        inLibrary: true,
        libraryItemId: 'item-ga-1',
        defaultEdition: gaOwned,
        editions: [gaOwned],
      });

      render(
        <BookDetailModal
          book={book}
          activeGrab={null}
          onClose={vi.fn()}
          onPlayLibraryItem={vi.fn()}
          onGrabEdition={vi.fn()}
        />
      );

      expect(fetchMock).not.toHaveBeenCalled();

      await user.click(screen.getByRole('button', { name: /^chapters$/i }));

      expect(await screen.findByText('Prelude to the Stormlight')).toBeInTheDocument();
      expect(screen.getByText('Part 1')).toBeInTheDocument();
      expect(screen.getByText('Part 2')).toBeInTheDocument();
      expect(screen.getByText('45s')).toBeInTheDocument();
      expect(screen.getByText('0:00')).toBeInTheDocument();
      expect(screen.getByText('20m')).toBeInTheDocument();
      expect(screen.getByText('0:45')).toBeInTheDocument();
      expect(screen.getByText('40m')).toBeInTheDocument();
      expect(screen.getByText('20:45')).toBeInTheDocument();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('does not render Chapters inspector for unowned CatalogBooks', () => {
    render(
      <BookDetailModal
        book={makeCatalogBook({ inLibrary: false, libraryItemId: null })}
        activeGrab={null}
        onClose={vi.fn()}
        onPlayLibraryItem={vi.fn()}
        onGrabEdition={vi.fn()}
      />
    );

    expect(screen.queryByRole('button', { name: /^chapters$/i })).not.toBeInTheDocument();
  });

  it('exposes Remove from Continue Listening for owned books and calls the BFF route', async () => {
    const user = userEvent.setup();
    const ownedEdition = makeEdition({ libraryItemId: 'item-99' });
    const ownedBook = makeCatalogBook({
      inLibrary: true,
      libraryItemId: 'item-99',
      defaultEdition: ownedEdition,
      editions: [ownedEdition],
    });
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === '/api/items/item-99/progress/remove-from-continue-listening') {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);
    const onRemovedFromContinueListening = vi.fn();

    try {
      const { rerender } = render(
        <BookDetailModal
          book={makeCatalogBook()}
          activeGrab={null}
          onClose={vi.fn()}
          onPlayLibraryItem={vi.fn()}
          onGrabEdition={vi.fn()}
        />
      );
      expect(
        screen.queryByRole('button', { name: /Remove from Continue Listening/i })
      ).not.toBeInTheDocument();

      rerender(
        <BookDetailModal
          book={ownedBook}
          activeGrab={null}
          onClose={vi.fn()}
          onPlayLibraryItem={vi.fn()}
          onGrabEdition={vi.fn()}
          onRemovedFromContinueListening={onRemovedFromContinueListening}
        />
      );

      await user.click(
        screen.getByRole('button', { name: /Remove from Continue Listening/i })
      );
      await waitFor(() => {
        expect(fetchMock).toHaveBeenCalledWith(
          '/api/items/item-99/progress/remove-from-continue-listening',
          expect.objectContaining({ method: 'POST' })
        );
      });
      expect(onRemovedFromContinueListening).toHaveBeenCalledWith('item-99');
      expect(
        await screen.findByText('Removed from Continue Listening')
      ).toBeInTheDocument();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
