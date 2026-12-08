import { afterEach, expect, it, vi } from 'vitest';
import { PublicProwlarr } from './public-prowlarr.js';

afterEach(() => vi.unstubAllGlobals());

it('permits an unused disabled public indexer while checking privacy across the full list', async () => {
  const client = new PublicProwlarr({
    publicProwlarrUrl: 'https://public.test', publicProwlarrApiKey: 'test', publicProwlarrIndexerIds: '4,6',
  });
  let privacy = 'public';
  const requests = vi.fn(async (url: URL) => {
    if (url.pathname === '/api/v1/indexer') return Response.json([
      { id: 4, privacy: 'public', protocol: 'torrent', enable: true },
      { id: 6, privacy, protocol: 'torrent', enable: false },
    ]);
    expect(url.pathname).toBe('/api/v1/search');
    expect(url.searchParams.getAll('indexerIds')).toEqual(['4']);
    return Response.json([]);
  });
  vi.stubGlobal('fetch', requests);

  await expect(client.search('book', id => id === 4)).resolves.toEqual({ releases: [], hasRejectedRows: false });
  await expect(client.verifyIndexers(4)).resolves.toBeUndefined();
  await expect(client.verifyIndexers()).rejects.toThrow('public torrent indexer');
  await expect(client.search('book', id => id === 6)).rejects.toThrow('public torrent indexer');
  await expect(client.verifyIndexers(99)).rejects.toThrow('not approved');
  privacy = 'private';
  await expect(client.search('book', id => id === 4)).rejects.toThrow('public torrent indexer');
  await expect(client.verifyIndexers(4)).rejects.toThrow('public torrent indexer');
  expect(requests).toHaveBeenCalledTimes(7);
});
