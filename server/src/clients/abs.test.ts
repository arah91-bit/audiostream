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
  expect(await abs.searchLibrary('listener', 'Jeremy Robinson', { include: 'author' })).toEqual([item]);
  expect(upstream.mock.calls.map(([url]) => new URL(url).pathname)).toEqual(['/api/libraries/books/search','/api/authors/jeremy']);
});

it('finds a renamed edition by ASIN and rejects a conflicting title-only match', async () => {
  let indexed = true;
  const source = (id:string, asin:string) => ({libraryItem:{id,media:{metadata:{
    title:'Same Title', authors:[{name:'An Author'}], asin,
  }}}});
  vi.stubGlobal('fetch', vi.fn(async (input:string) => Response.json({
    book: new URL(input).searchParams.get('q') === 'B000000001'
      ? indexed ? [source('right', 'B000000001')] : [] : [source('wrong','B000000002')],
  })));
  const client = new AbsClient('http://abs.test', 'books');
  const find = () => client.findItemByAsinOrTitle('token','B000000001','Same Title',['An Author']);
  expect(await find()).toBe('right');
  indexed = false;
  expect(await find()).toBeNull();
});

it('retains title search results when an author detail request fails', async () => {
  vi.stubGlobal('fetch', vi.fn(async (input:string) => {
    if (!input.includes('/search?')) throw new Error('upstream disconnected');
    return Response.json({book:[{libraryItem:{id:'owned'}}], authors:[{id:'author',name:'An Author'}]});
  }));
  expect(await new AbsClient('http://abs.test','books').searchLibrary('token', 'An Author', { include: 'author' }))
    .toEqual([{id:'owned'}]);
});

it('reads every library page without a reported total and drops overlapping items', async () => {
  const pages = [['a','b'], ['b','c'], ['d']];
  vi.stubGlobal('fetch',vi.fn(async (input:string) => Response.json({
    results:pages[Number(new URL(input).searchParams.get('page'))].map(id => ({id})),
  })));
  expect((await new AbsClient('http://abs.test','books').getLibraryItems('token',2)).map(b => b.id))
    .toEqual(['a','b','c','d']);
});
