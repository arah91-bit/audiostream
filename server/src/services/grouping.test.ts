import { describe, expect, it } from 'vitest';
import { groupCatalogBooks, stripReleaseNoise } from './grouping.js';
import type { SpokarrBook } from '../clients/spokarr.js';

describe('grouping', () => {
  it('strips dramatized, format, and part noise', () => {
    expect(
      stripReleaseNoise('Onyx Storm (Part 1 of 2) (Dramatized Adaptation)')
    ).toBe('Onyx Storm');
    expect(stripReleaseNoise('Fourth Wing (Unabridged)')).toBe('Fourth Wing');
  });

  it('groups multi-part GraphicAudio splits and ranks GA > Unabridged > Newest', () => {
    const books: SpokarrBook[] = [
      {
        asin: 'B000STD001',
        title: 'Fourth Wing (Unabridged)',
        authors: ['Rebecca Yarros'],
        narrators: ['Rebecca Soler'],
        abridged: false,
        release: '2023-05-02',
        minutes: 1200,
      },
      {
        asin: 'B000GA0002',
        title: 'Fourth Wing (Part 2 of 2) (Dramatized Adaptation)',
        authors: ['Rebecca Yarros'],
        narrators: ['Full Cast'],
        publisher: 'GraphicAudio',
        abridged: false,
        release: '2024-01-10',
        minutes: 500,
      },
      {
        asin: 'B000GA0001',
        title: 'Fourth Wing (Part 1 of 2) (Dramatized Adaptation)',
        authors: ['Rebecca Yarros'],
        narrators: ['Full Cast'],
        publisher: 'GraphicAudio',
        abridged: false,
        release: '2023-12-01',
        minutes: 480,
      },
      {
        asin: 'B000ABR001',
        title: 'Fourth Wing (Abridged)',
        authors: ['Rebecca Yarros'],
        narrators: ['Someone'],
        abridged: true,
        release: '2025-01-01',
        minutes: 300,
      },
    ];

    const grouped = groupCatalogBooks(books);
    expect(grouped).toHaveLength(1);
    const card = grouped[0];
    expect(card.title).toBe('Fourth Wing');
    expect(card.editions).toHaveLength(3);
    expect(card.defaultEdition.isGraphicAudio).toBe(true);
    expect(card.defaultEdition.asins).toEqual(['B000GA0001', 'B000GA0002']);
    expect(card.defaultEdition.partCount).toBe(2);
    expect(card.defaultEdition.minutes).toBe(980);
    expect(card.editions[1].isUnabridged).toBe(true);
    expect(card.editions[2].isUnabridged).toBe(false);
  });

  it('marks inLibrary when ABS match is provided', () => {
    const books: SpokarrBook[] = [
      {
        asin: 'B000STD001',
        title: 'The Hobbit (Unabridged)',
        authors: ['J.R.R. Tolkien'],
        abridged: false,
      },
    ];
    const grouped = groupCatalogBooks(books, [
      { id: 'abs-123', title: 'The Hobbit', authorName: 'J.R.R. Tolkien' },
    ]);
    expect(grouped[0].inLibrary).toBe(true);
    expect(grouped[0].libraryItemId).toBe('abs-123');
    expect(grouped[0].coverUrl).toBe('/api/covers/abs-123');
  });

  it('preserves publisher, deduplicated genres/categories, and rating on grouped CatalogBook', () => {
    const books: SpokarrBook[] = [
      {
        asin: 'B0HR78QRF1',
        title: 'Close to Home',
        authors: ['David J. Gatward'],
        narrators: ['Aubrey Parsons'],
        minutes: 436,
        abridged: false,
        release: '2026-11-30',
        series: [{ title: 'DCI Harry Grimm', seq: '25' }],
        publisher: 'Weirdstone Publishing',
        genres: ['Mystery, Thriller & Suspense > Crime Fiction'],
        categories: [
          'Mystery, Thriller & Suspense > Crime Fiction',
          'Mystery, Thriller & Suspense > Mystery > Police Procedurals',
        ],
        rating: 5,
      },
    ];

    const grouped = groupCatalogBooks(books);
    expect(grouped).toHaveLength(1);
    expect(grouped[0].publisher).toBe('Weirdstone Publishing');
    expect(grouped[0].defaultEdition.publisher).toBe('Weirdstone Publishing');
    expect(grouped[0].genres).toEqual([
      'Mystery, Thriller & Suspense > Crime Fiction',
      'Mystery, Thriller & Suspense > Mystery > Police Procedurals',
    ]);
    expect(grouped[0].rating).toBe(5);
  });
});
