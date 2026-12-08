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

it('loads owned books when Audiobookshelf returns only an author hit', async () => {
  const item = {id:'trilogy'};
  const upstream = vi.fn(async (url:string, init:RequestInit) => {
    expect(new Headers(init.headers).get('Authorization')).toBe('Bearer listener');
    return Response.json(url.includes('/search?')
      ? {book: [], authors:[{id:'jeremy',name:'Jeremy Robinson'},{id:'other',name:'Other Writer'}]}
      : {libraryItems:[item]});
  });
  vi.stubGlobal('fetch', upstream);
  const abs = new AbsClient('http://abs.test', 'books');
  expect(await abs.searchLibrary('listener','Jeremy Robinson',true)).toEqual([item]);
  expect(upstream.mock.calls.map(([url]) => new URL(url).pathname)).toEqual(['/api/libraries/books/search','/api/authors/jeremy']);
});
