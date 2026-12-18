import { nativeListener, iosListener } from '../androidListener';

const CHUNK_BYTES = 4 * 1024 * 1024;

interface TrackTransfer {
  cache: Cache;
  signal?: AbortSignal;
  url: string;
  trackUrl: string;
  signature: string;
  requireListener: () => void;
  report: (fraction: number) => void;
}

function validatorOf(headers: Headers): string | null {
  const etag = headers.get('ETag');
  return etag && /^"[^"]*"$/.test(etag) ? etag : null;
}

async function checkedBlob(response: Response, expected: number | null): Promise<Blob> {
  const blob = await response.blob();
  if (blob.size === 0 || (expected !== null && expected !== blob.size)) {
    throw new Error('Download size did not match the expected audio size');
  }
  return blob;
}

export async function resumeTrack(
  { cache, url, trackUrl, signature, requireListener, report, signal }: TrackTransfer
): Promise<{ bytes: number; body: Response; checkpoints: string[] }> {
  const checkpoints: string[] = [];
  // Android WebView applies a standard Range offset again to intercepted response bodies.
  // Its local bridge translates this private header into Range on the upstream request.
  const rangeHeader = nativeListener && !iosListener ? 'X-AudioStream-Range' : 'Range';
  const request = { signal, credentials: 'include', cache: 'no-store' } as const;
  let total = 0;
  let validator: string | null = null;


  function checkpointKey(start: number) {
    return `${trackUrl}?offline-chunk=${start}`;
  }

  async function cacheRange(
    key: string, data: Blob | Uint8Array<ArrayBuffer>, headers: Headers, length: number
  ) {
    requireListener();
    const storedHeaders = new Headers(headers);
    storedHeaders.delete('Content-Range');
    storedHeaders.set('Content-Length', String(data instanceof Uint8Array ? data.byteLength : data.size));
    storedHeaders.set('X-AudioStream-Total', String(length));
    storedHeaders.set('X-AudioStream-Track', signature);
    await cache.put(key, new Response(data, { headers: storedHeaders }));
  }

  function completed(bytes: number, headers: Headers) {
    return {
      bytes,
      body: new Response(concatenateRanges(cache, checkpoints), { headers }),
      checkpoints,
    };
  }

  async function useFullResponse(response: Response, expectedLength?: number) {
    if ((response.status !== 200 && expectedLength === undefined) || !response.body) {
      throw new Error(`Download failed (${response.status})`);
    }
    const length = response.headers.get('Content-Length');
    const expected = expectedLength ?? (length === null ? null : Number(length));
    checkpoints.length = 0;
    const reader = response.body.getReader();
    const abort = () => { void reader.cancel(signal?.reason).catch(() => {}); };
    signal?.addEventListener('abort', abort, { once: true });
    let start = 0;
    let buffered = 0;
    const buffer = new Uint8Array(CHUNK_BYTES);

    async function saveChunk() {
      const key = checkpointKey(start);
      const data = buffer.subarray(0, buffered);
      const cached = await cache.match(key);
      const sameTrack = cached?.headers.get('X-AudioStream-Track') === signature &&
        Number(cached.headers.get('Content-Length')) === data.byteLength;
      // Replay from byte zero and compare before reusing unvalidated bytes.
      const previous = sameTrack ? new Uint8Array(await cached!.arrayBuffer()) : null;
      if (!sameTrack) void cached?.body?.cancel().catch(() => {});
      if (!previous || previous.length !== data.length || !previous.every((byte, index) => byte === data[index])) {
        const headers = new Headers(response.headers);
        headers.delete('ETag');
        await cacheRange(key, data, headers, expected ?? 0);
      }
      checkpoints.push(key);
      start += buffered;
      buffered = 0;
      report(expected && expected > 0 ? Math.min(1, start / expected) : start / (start + CHUNK_BYTES));
    }

    try {
      while (true) {
        requireListener();
        const { done, value } = await reader.read();
        signal?.throwIfAborted();
        if (done) break;
        if (expected !== null && start + buffered + value.length > expected) {
          throw new Error('Download size did not match the expected audio size');
        }
        for (let offset = 0; offset < value.length;) {
          const count = Math.min(CHUNK_BYTES - buffered, value.length - offset);
          buffer.set(value.subarray(offset, offset + count), buffered);
          offset += count;
          buffered += count;
          if (buffered === CHUNK_BYTES) await saveChunk();
          else if (expected) report((start + buffered) / expected);
        }
      }
      if (start + buffered === 0 || (expected !== null && expected !== start + buffered)) {
        throw new Error('Download size did not match the expected audio size');
      }
      if (buffered > 0) await saveChunk();
      return completed(start, response.headers);
    } finally {
      signal?.removeEventListener('abort', abort);
      void reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  }

  async function retryWithoutValidator() {
    // An open range and a full response both provide one representation.
    const response = await fetch(url, { ...request, headers: { [rangeHeader]: 'bytes=0-' } });
    const range = /^bytes 0-(\d+)\/(\d+)$/.exec(response.headers.get('Content-Range') ?? '');
    const length = Number(range?.[2]);
    if (response.status === 206 && Number.isSafeInteger(length) && length > 0 && Number(range?.[1]) === length - 1) {
      return useFullResponse(response, length);
    }
    if (response.status === 200) return useFullResponse(response);
    void response.body?.cancel().catch(() => {});
    return useFullResponse(await fetch(url, request));
  }

  for (let start = 0; start === 0 || start < total; start += CHUNK_BYTES) {
    const key = checkpointKey(start);
    requireListener();
    const cached = await cache.match(key);
    const cachedValidator = cached && validatorOf(cached.headers);
    const cachedTotal = Number(cached?.headers.get('X-AudioStream-Total'));
    const cachedLength = Number(cached?.headers.get('Content-Length'));
    const sameTrack = cached?.headers.get('X-AudioStream-Track') === signature;
    if (cached?.body) void cached.body.cancel().catch(() => {});

    if (start === 0 && sameTrack && !cachedValidator) return retryWithoutValidator();
    const validCheckpoint = sameTrack && cachedValidator && Number.isSafeInteger(cachedTotal) &&
      cachedTotal > start && cachedLength === Math.min(CHUNK_BYTES, cachedTotal - start) &&
      (!validator || (validator === cachedValidator && total === cachedTotal));
    if (validCheckpoint) {
      total = cachedTotal;
      validator = cachedValidator;
      checkpoints.push(key);
      report(Math.min(start + CHUNK_BYTES, total) / total);
      continue;
    }

    const headers: Record<string, string> = { [rangeHeader]: `bytes=${start}-${start + CHUNK_BYTES - 1}` };
    if (validator) headers['If-Range'] = validator;
    const response = await fetch(url, { ...request, headers });
    requireListener();
    if (response.status === 200) return useFullResponse(response);
    if (response.status !== 206) {
      if (response.status === 416 && start > 0) {
        return useFullResponse(await fetch(url, request));
      }
      throw new Error(`Download failed (${response.status})`);
    }

    const range = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(response.headers.get('Content-Range') ?? '');
    const responseTotal = Number(range?.[3]);
    const responseValidator = validatorOf(response.headers);
    const end = Math.min(start + CHUNK_BYTES, responseTotal) - 1;
    if (!Number.isSafeInteger(responseTotal) || responseTotal <= start ||
        Number(range?.[1]) !== start || Number(range?.[2]) !== end) {
      if (response.body) void response.body.cancel().catch(() => {});
      throw new Error('Download returned an invalid audio range');
    }
    if (validator && (responseValidator !== validator || responseTotal !== total)) {
      if (response.body) void response.body.cancel().catch(() => {});
      return retryWithoutValidator();
    }

    const blob = await checkedBlob(response, end - start + 1);
    await cacheRange(key, blob, response.headers, responseTotal);
    total = responseTotal;
    validator = responseValidator;
    checkpoints.push(key);
    report((end + 1) / total);
    if (!responseValidator && end + 1 < responseTotal) return retryWithoutValidator();
  }

  const first = await cache.match(checkpoints[0]);
  if (!first) throw new Error('A saved audio range is missing');
  void first.body?.cancel().catch(() => {});
  return completed(total, first.headers);
}

function concatenateRanges(cache: Cache, keys: string[]): ReadableStream<Uint8Array> {
  const remaining = keys.values();
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  return new ReadableStream({
    async pull(controller) {
      while (true) {
        if (!reader) {
          const next = remaining.next();
          if (next.done) {
            controller.close();
            return;
          }
          const response = await cache.match(next.value);
          if (!response?.body) throw new Error('A saved audio range is missing');
          reader = response.body.getReader();
        }
        const result = await reader.read();
        if (!result.done) {
          controller.enqueue(result.value);
          return;
        }
        reader.releaseLock();
        reader = undefined;
      }
    },
    cancel(reason) {
      return reader?.cancel(reason);
    },
  });
}
