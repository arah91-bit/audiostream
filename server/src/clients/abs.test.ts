import { afterEach, describe, expect, it, vi } from 'vitest';
import { AbsClient } from './abs.js';

afterEach(() => vi.unstubAllGlobals());

describe('Audiobookshelf import lookup', () => {
  it.each([
    { libraryParts: [2], libraryItemId: null },
    { libraryParts: [1], libraryItemId: 'abs-part-1' },
    { libraryParts: [2, 1], libraryItemId: 'abs-part-1' },
  ])('requires Part 1 with parts $libraryParts present', async ({ libraryParts, libraryItemId }) => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({
      book: libraryParts.map((part) => ({
        libraryItem: {
          id: `abs-part-${part}`,
          media: {
            metadata: {
              title: `Fourth Wing (Part ${part} of 2)`,
              authors: [{ name: 'Rebecca Yarros' }],
            },
          },
        },
      })),
    })));

    const abs = new AbsClient('http://abs.test', 'library');
    expect(await abs.findItemByAsinOrTitle(
      'token',
      'B000GA0001',
      'Fourth Wing',
      ['Rebecca Yarros'],
      true
    )).toBe(libraryItemId);
  });
});
