import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { CatalogBook } from '@audiostream/shared';
import { CatalogCard } from './CatalogCard';
import { CatalogCollectionView } from './CatalogCollectionView';

function makeBook(overrides: Partial<CatalogBook> = {}): CatalogBook {
  const id = overrides.id ?? 'book-1';
  const title = overrides.title ?? 'Book 1';
  return {
    id,
    title,
    subtitle: null,
    authors: ['Brandon Sanderson'],
    series: [{ title: 'Stormlight', seq: '1' }],
    summary: null,
    coverUrl: null,
    inLibrary: true,
    libraryItemId: `item-${id}`,
    defaultEdition: {
      asins: [`ASIN-${id}`],
      primaryAsin: `ASIN-${id}`,
      title,
      narrators: ['Michael Kramer'],
      isGraphicAudio: false,
      isUnabridged: true,
      isUsaRegion: true,
      releaseDate: '2020-01-01',
      minutes: 300,
      partCount: 1,
      coverUrl: null,
      libraryItemId: `item-${id}`,
    },
    editions: [],
    progress: null,
    ...overrides,
  };
}

describe('CatalogCollectionView', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('filters by status chips, sorts with reverse toggle, switches Grid vs List layout, and keeps sort sticky across navigation', async () => {
    const user = userEvent.setup();
    const book2 = makeBook({
      id: '2',
      title: 'Book 2',
      authors: ['Alice'],
      libraryItemId: 'item-2',
      defaultEdition: {
        ...makeBook().defaultEdition,
        libraryItemId: 'item-2',
        minutes: 600,
      },
      progress: null,
    });
    const book10 = makeBook({
      id: '10',
      title: 'Book 10',
      authors: ['Zoe'],
      libraryItemId: 'item-10',
      defaultEdition: {
        ...makeBook().defaultEdition,
        libraryItemId: 'item-10',
        minutes: 120,
      },
      progress: {
        currentTime: 600,
        duration: 1200,
        progress: 0.5,
        isFinished: false,
        lastUpdate: 3000,
      },
    });
    const book3 = makeBook({
      id: '3',
      title: 'Book 3',
      authors: ['Bob'],
      libraryItemId: 'item-3',
      defaultEdition: {
        ...makeBook().defaultEdition,
        libraryItemId: 'item-3',
        minutes: 300,
      },
      progress: {
        currentTime: 1200,
        duration: 1200,
        progress: 1,
        isFinished: true,
        lastUpdate: 2000,
      },
    });

    const items = [book10, book2, book3];
    const downloadedIds = new Set(['item-10']);
    const onSelectBook = vi.fn();

    const { rerender } = render(
      <CatalogCollectionView
        type="author"
        name="Author One"
        items={items}
        loading={false}
        error={null}
        downloadedIds={downloadedIds}
        onBack={vi.fn()}
        onSelectBook={onSelectBook}
        renderCard={(book) => (
          <CatalogCard book={book} onClick={() => onSelectBook(book)} />
        )}
      />
    );

    // Filter chips
    await user.click(screen.getByRole('button', { name: 'In Progress' }));
    expect(screen.getByText('Book 10')).toBeInTheDocument();
    expect(screen.queryByText('Book 2')).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Finished' }));
    expect(screen.getByText('Book 3')).toBeInTheDocument();
    expect(screen.queryByText('Book 10')).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Unstarted' }));
    expect(screen.getByText('Book 2')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Downloaded' }));
    expect(screen.getByText('Book 10')).toBeInTheDocument();
    expect(screen.queryByText('Book 2')).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'All' }));

    // Sort by Title (natural: Book 2, Book 3, Book 10) and reverse
    await user.selectOptions(screen.getByLabelText('Sort'), 'title');
    expect(
      screen.getAllByText(/^Book \d+$/).map((el) => el.textContent)
    ).toEqual(['Book 2', 'Book 3', 'Book 10']);

    await user.click(screen.getByRole('button', { name: /Reverse sort order/i }));
    expect(
      screen.getAllByText(/^Book \d+$/).map((el) => el.textContent)
    ).toEqual(['Book 10', 'Book 3', 'Book 2']);

    // Switch layout to List
    await user.click(screen.getByRole('button', { name: 'List view' }));
    expect(
      screen.getByTestId('collection-books-container')
    ).toHaveAttribute('data-layout', 'list');

    // Navigate to another author -> sticky sort, reverse, and layout persist
    rerender(
      <CatalogCollectionView
        type="author"
        name="Author Two"
        items={items}
        loading={false}
        error={null}
        downloadedIds={downloadedIds}
        onBack={vi.fn()}
        onSelectBook={onSelectBook}
        renderCard={(book) => (
          <CatalogCard book={book} onClick={() => onSelectBook(book)} />
        )}
      />
    );

    expect(screen.getByLabelText('Sort')).toHaveValue('title');
    expect(
      screen.getByRole('button', { name: /Reverse sort order/i })
    ).toHaveAttribute('aria-pressed', 'true');
    expect(
      screen.getByTestId('collection-books-container')
    ).toHaveAttribute('data-layout', 'list');
    expect(
      screen.getAllByText(/^Book \d+$/).map((el) => el.textContent)
    ).toEqual(['Book 10', 'Book 3', 'Book 2']);
  });
});

it('retains catalog sorting and passes the selected row as the dialog launcher', async () => {
  const user = userEvent.setup();
  const onSelectBook = vi.fn();
  const first = makeBook({ id: 'low', title: 'First book', rating: 3.4 });
  const second = makeBook({ id: 'high', title: 'Second book', rating: 4.8, inLibrary: false, libraryItemId: null });
  render(
    <CatalogCollectionView type="publisher" name="Sample publisher" items={[first, second]}
      loading={false} error={null} onBack={vi.fn()} onSelectBook={onSelectBook}
      renderCard={book => <CatalogCard book={book} onClick={vi.fn()} />} />
  );
  await user.click(screen.getByRole('button', { name: 'List view' }));
  await user.selectOptions(screen.getByLabelText('Sort'), 'rating-desc');
  const titles = () => screen.getAllByText(/^(First|Second) book$/).map(node => node.textContent);
  expect(titles()).toEqual(['Second book', 'First book']);
  await user.selectOptions(screen.getByLabelText('Sort'), 'in-library');
  expect(titles()).toEqual(['First book', 'Second book']);
  const launcher = screen.getByRole('button', { name: /First book/i });
  await user.click(launcher);
  expect(onSelectBook).toHaveBeenCalledWith(first, launcher);
});
