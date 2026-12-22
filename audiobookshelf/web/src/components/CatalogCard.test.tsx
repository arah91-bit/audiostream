import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { CatalogBook } from '@audiostream/shared';
import { CatalogCard } from './CatalogCard';

function makeBook(overrides: Partial<CatalogBook> = {}): CatalogBook {
  const edition = {
    asins: ['B001'],
    primaryAsin: 'B001',
    title: 'The Way of Kings',
    narrators: ['Michael Kramer'],
    isGraphicAudio: false,
    isUnabridged: true,
    isUsaRegion: true,
    releaseDate: '2010-08-31',
    minutes: 2700,
    partCount: 1,
    coverUrl: null,
    libraryItemId: null,
  };
  return {
    id: 'brandon sanderson::the way of kings',
    title: 'The Way of Kings',
    subtitle: null,
    authors: ['Brandon Sanderson'],
    series: [{ title: 'The Stormlight Archive', seq: '1' }],
    summary: null,
    coverUrl: null,
    rating: 4.8,
    inLibrary: false,
    libraryItemId: null,
    defaultEdition: edition,
    editions: [edition],
    ...overrides,
  };
}

describe('CatalogCard', () => {
  it('displays personal 1-5 star rating alongside catalog metadata when rated', () => {
    const { rerender } = render(
      <CatalogCard book={makeBook()} onClick={vi.fn()} personalRating={null} />
    );
    expect(screen.queryByLabelText(/your rating/i)).not.toBeInTheDocument();

    rerender(
      <CatalogCard book={makeBook()} onClick={vi.fn()} personalRating={4} />
    );
    expect(screen.getByLabelText('Your rating: 4 out of 5 stars')).toHaveTextContent('4/5');
  });
});
