import { describe, expect, it } from 'vitest';
import { groupCatalogBooks, normalizeKey, stripReleaseNoise } from './grouping.js';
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

  const graphicAudioParts: SpokarrBook[] = [2, 1].map((part) => ({
    asin: `B000GA000${part}`,
    title: `Fourth Wing (Part ${part} of 2) (Dramatized Adaptation)`,
    authors: ['Rebecca Yarros'],
    publisher: 'GraphicAudio',
  }));

  it.each([
    { availableParts: [2], libraryItemId: null },
    { availableParts: [1], libraryItemId: 'abs-part-1' },
    { availableParts: [2, 1], libraryItemId: 'abs-part-1' },
  ])('uses Part 1 for catalog availability with parts $availableParts available', ({ availableParts, libraryItemId }) => {
    const books = graphicAudioParts.map((book, index): SpokarrBook => {
      const part = 2 - index;
      return availableParts.includes(part)
        ? { ...book, status: { state: 'available', absId: `abs-part-${part}` } }
        : book;
    });

    const [book] = groupCatalogBooks(books);
    expect(book.defaultEdition.libraryItemId).toBe(libraryItemId);
    expect(book.libraryItemId).toBe(libraryItemId);
    expect(book.inLibrary).toBe(Boolean(libraryItemId));
  });

  it.each([
    { libraryParts: [2], libraryItemId: null },
    { libraryParts: [1], libraryItemId: 'abs-part-1' },
    { libraryParts: [2, 1], libraryItemId: 'abs-part-1' },
  ])('matches Part 1 in Audiobookshelf with parts $libraryParts present', ({ libraryParts, libraryItemId }) => {
    const candidates = libraryParts.map((part) => ({
      id: `abs-part-${part}`,
      title: `Fourth Wing (Part ${part} of 2)`,
      authorName: 'Rebecca Yarros',
    }));

    const [book] = groupCatalogBooks(graphicAudioParts, candidates);
    expect(book.defaultEdition.libraryItemId).toBe(libraryItemId);
    expect(book.libraryItemId).toBe(libraryItemId);
    expect(book.inLibrary).toBe(Boolean(libraryItemId));
  });

  it('matches Part 1 by ASIN when Audiobookshelf omits the part number', () => {
    const [book] = groupCatalogBooks(graphicAudioParts, [
      { id: 'abs-other-edition', title: 'Fourth Wing', authorName: 'Rebecca Yarros' },
      { id: 'abs-part-1', title: 'Fourth Wing', authorName: 'Rebecca Yarros', asin: 'B000GA0001' },
    ]);

    expect(book.defaultEdition.libraryItemId).toBe('abs-part-1');
  });

  it('does not offer a multipart edition when Part 1 metadata is missing', () => {
    const [partTwo] = graphicAudioParts;
    expect(groupCatalogBooks([
      { ...partTwo, status: { state: 'available', absId: 'abs-part-2' } },
    ])).toEqual([]);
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

it('keeps distinct non-Latin works and matches their own library items', () => {
  const books = [
    { asin: 'SNOW', title: '雪国', authors: ['川端康成'] },
    { asin: 'GATE', title: '羅生門', authors: ['芥川龍之介'] },
  ];
  const grouped = groupCatalogBooks(books, [
    { id: 'snow-copy', title: '雪国', authorName: '川端康成' },
    { id: 'gate-copy', title: '羅生門', authorName: '芥川龍之介' },
  ]);
  expect(grouped.map(book => [book.title, book.libraryItemId])).toEqual([
    ['雪国', 'snow-copy'], ['羅生門', 'gate-copy'],
  ]);
});

it('keeps a known library recording from being assigned to a different edition', () => {
  const editions = [
    { asin: 'ORIGINAL', title: 'The Hobbit', authors: ['Tolkien'] },
    { asin: 'UPCOMING', title: 'The Hobbit', authors: ['Tolkien'] },
  ];
  const [book] = groupCatalogBooks(editions, [
    { id: 'owned', title: 'The Hobbit', authorName: 'Tolkien', asin: 'ORIGINAL' },
  ]);
  expect(book.editions.map(edition => edition.libraryItemId)).toEqual(['owned', null]);
});

it('does not choose an unidentified library recording when matches are ambiguous', () => {
  const [book] = groupCatalogBooks([{ asin: 'HOBBIT', title: 'The Hobbit', authors: ['Tolkien'] }], [
    { id: 'one', title: 'The Hobbit', authorName: 'Tolkien' },
    { id: 'two', title: 'The Hobbit', authorName: 'Tolkien' },
  ]);
  expect(book.libraryItemId).toBeNull();
});

it('folds Latin accents without merging different Cyrillic letters', () => {
  expect(normalizeKey('JOSÉ')).toBe(normalizeKey('Jose'));
  expect(normalizeKey('й')).not.toBe(normalizeKey('и'));
});
