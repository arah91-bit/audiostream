import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import type { CatalogBook, Edition } from '@audiostream/shared';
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
  it('shows the expected release date instead of offering to import an upcoming edition', async () => {
    const edition = makeEdition({ releaseDate: '2099-12-15' });
    const onAddToQueue = vi.fn();
    const book = makeCatalogBook({ defaultEdition: edition, editions: [edition] });
    render(<BookDetailModal book={book} onAddToQueue={onAddToQueue}
      activeGrab={null} onClose={vi.fn()} onGrabEdition={vi.fn()} onPlayLibraryItem={vi.fn()} />);
    expect(screen.getByText('Expected release: December 15, 2099')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Import & (Play|Read)/ })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Queue on release' }));
    expect(onAddToQueue).toHaveBeenCalledWith(book, edition);
  });

  it('renders full synopsis, narrators, duration, Edition selector, Request & play, and interactive Author/Series links for unowned books', async () => {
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
    expect(screen.getAllByText(/40h 0m/).length).toBeGreaterThanOrEqual(1);

    // Interactive Author and Series links
    await user.click(screen.getByRole('button', { name: 'Brandon Sanderson' }));
    expect(onSelectAuthor).toHaveBeenCalledWith('Brandon Sanderson');

    await user.click(
      screen.getByRole('button', { name: /The Stormlight Archive #1/i })
    );
    expect(onSelectSeries).toHaveBeenCalledWith('The Stormlight Archive');

    // Secondary action hooks
    await user.click(screen.getByRole('button', { name: /Request & queue/i }));
    expect(onAddToQueue).toHaveBeenCalledWith(book, book.editions[0]);

    await user.click(screen.getByRole('button', { name: /^Save for later$/i }));
    expect(onToggleSave).toHaveBeenCalledWith(book);

    // Switch edition from GraphicAudio to Unabridged
    await user.click(screen.getByRole('radio', { name: /Unabridged/i }));
    expect(
      screen.getByRole('button', { name: 'Narrated by Michael Kramer' })
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Kate Reading' })).toBeInTheDocument();

    // Unowned action is Request & play
    await user.click(screen.getByRole('button', { name: /Request & play/i }));
    expect(onGrabEdition).toHaveBeenCalledWith(
      'The Way of Kings',
      book.editions[1]
    );
  });

  it.each([
    { partOneId: null, action: 'Request & play' },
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

    await user.click(screen.getByRole('button', { name: 'More actions' }));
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
      screen.getByRole('button', { name: /Request & play/i })
    ).toBeInTheDocument();
    const importSaveBtn = screen.getByRole('button', {
      name: /Import & Read/i,
    });
    expect(importSaveBtn).toBeInTheDocument();

    await user.click(importSaveBtn);
    expect(onImportAndRead).toHaveBeenCalledWith(
      book.title,
      book.defaultEdition
    );
  });
});

it('keeps the chosen recording through a failed play and retries only that recording', async () => {
  const user = userEvent.setup();
  const book = makeCatalogBook();
  book.editions[0].libraryItemId = 'cast';
  book.editions[1].libraryItemId = 'narrator';
  const play = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  const download = vi.fn();
  const select = vi.fn();
  render(<BookDetailModal book={book} onPlayLibraryItem={play} activeGrab={null} onClose={vi.fn()}
    onGrabEdition={vi.fn()} onSelectEdition={select} onDownload={download} />);
  const recording = screen.getByRole('radio', { name: /Unabridged/ });
  await user.click(recording);
  expect(select).toHaveBeenCalledWith(book.editions[1]);
  await user.click(screen.getByRole('button', { name: 'Download to device' }));
  expect(download).toHaveBeenCalledWith('narrator');
  await user.click(screen.getByRole('button', { name: 'Play' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('Could not start');
  expect(recording).toBeChecked();
  await user.click(screen.getByRole('button', { name: 'Retry playback' }));
  expect(play.mock.calls).toEqual([['narrator'], ['narrator']]);
  expect(screen.queryByRole('alert')).toBeNull();
});
