import { Blob } from 'node:buffer';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { afterEach, describe, expect, it, vi } from 'vitest';

const source = readFileSync('sw.js', 'utf8');
const trackPath = '/api/player/stream/item-1/ino-1';

function requestCachedAudio(range: string) {
  vi.stubGlobal('Blob', Blob);
  const cached = new Response('abcdef', {
    headers: { 'Content-Type': 'audio/mp4', 'Content-Length': '6' },
  });
  vi.spyOn(cached, 'arrayBuffer').mockRejectedValue(new Error('Full audio read'));
  const context = {
    __AUDIOSTREAM_WORKER_MANIFEST__: { storage: {} },
    self: { addEventListener: () => {} },
    Headers, Response, ReadableStream, cached, range, trackPath,
  };
  return runInNewContext(source + '\nserveCachedRange({}, trackPath, cached, range)', context) as Promise<Response>;
}

describe('offline audio range requests', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('serves the requested bytes with media and range headers', async () => {
    const response = await requestCachedAudio('bytes=1-3');

    expect(response.status).toBe(206);
    expect(response.headers.get('Content-Range')).toBe('bytes 1-3/6');
    expect(response.headers.get('Content-Type')).toBe('audio/mp4');
    expect(response.headers.get('Content-Length')).toBe('3');
    expect(await response.text()).toBe('bcd');
  });

  it.each([['bytes=4-', 'ef'], ['bytes=0-100', 'abcdef'], ['bytes=-3', 'def']])(
    'supports %s without buffering the full audio',
    async (range, body) => {
      const response = await requestCachedAudio(range);

      expect(response.status).toBe(206);
      expect(await response.text()).toBe(body);
    }
  );

  it('returns 416 and the total size for an out-of-bounds range', async () => {
    const response = await requestCachedAudio('bytes=6-7');

    expect(response.status).toBe(416);
    expect(response.headers.get('Content-Range')).toBe('bytes */6');
    expect(await response.text()).toBe('');
  });
});
