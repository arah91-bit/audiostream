const CHUNK_BYTES = 4 * 1024 * 1024;

interface TrackTransfer {
  cache: Cache;
  url: string;
  trackUrl: string;
  signature: string;
  requireListener: () => void;
  report: (fraction: number) => void;
}

function validatorOf(headers: Headers): string | null {
  const etag = headers.get('ETag');
  return etag && !etag.startsWith('W/') ? etag : headers.get('Last-Modified');
}

async function checkedBlob(response: Response, expected: number | null): Promise<Blob> {
  const blob = await response.blob();
  if (blob.size === 0 || (expected !== null && expected !== blob.size)) {
    throw new Error('Download size did not match the expected audio size');
  }
  return blob;
}

export async function resumeTrack(
  { cache, url, trackUrl, signature, requireListener, report }: TrackTransfer
): Promise<{ bytes: number; body: Response; checkpoints: string[] }> {
  const checkpoints: string[] = [];
  const request = { credentials: 'include', cache: 'no-store' } as const;
  let total = 0;
  let validator: string | null = null;

  async function useFullResponse(response: Response) {
    if (response.status !== 200) throw new Error(`Download failed (${response.status})`);
    const length = response.headers.get('Content-Length');
    const blob = await checkedBlob(response, length === null ? null : Number(length));
    return { bytes: blob.size, body: new Response(blob, { headers: response.headers }), checkpoints };
  }

  for (let start = 0; start === 0 || start < total; start += CHUNK_BYTES) {
    const key = `${trackUrl}?offline-chunk=${start}`;
    requireListener();
    const cached = await cache.match(key);
    const cachedValidator = cached && validatorOf(cached.headers);
    const cachedTotal = Number(cached?.headers.get('X-AudioStream-Total'));
    const cachedLength = Number(cached?.headers.get('Content-Length'));
    const validCheckpoint = cached?.headers.get('X-AudioStream-Track') === signature &&
      cachedValidator && Number.isSafeInteger(cachedTotal) && cachedTotal > start &&
      cachedLength === Math.min(CHUNK_BYTES, cachedTotal - start) &&
      (!validator || (validator === cachedValidator && total === cachedTotal));
    if (cached?.body) void cached.body.cancel().catch(() => {});

    if (validCheckpoint) {
      total = cachedTotal;
      validator = cachedValidator;
      checkpoints.push(key);
      report(Math.min(start + CHUNK_BYTES, total) / total);
      continue;
    }

    const headers: Record<string, string> = { Range: `bytes=${start}-${start + CHUNK_BYTES - 1}` };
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
    if ((end + 1 < responseTotal && !responseValidator) ||
        (validator && (responseValidator !== validator || responseTotal !== total))) {
      if (response.body) void response.body.cancel().catch(() => {});
      return useFullResponse(await fetch(url, request));
    }

    const blob = await checkedBlob(response, end - start + 1);
    if (!responseValidator && start === 0) {
      return { bytes: blob.size, body: new Response(blob, { headers: response.headers }), checkpoints };
    }
    requireListener();
    const storedHeaders = new Headers(response.headers);
    storedHeaders.set('Content-Length', String(blob.size));
    storedHeaders.set('X-AudioStream-Total', String(responseTotal));
    storedHeaders.set('X-AudioStream-Track', signature);
    await cache.put(key, new Response(blob, { headers: storedHeaders }));
    total = responseTotal;
    validator = responseValidator;
    checkpoints.push(key);
    report((end + 1) / total);
  }

  const first = await cache.match(checkpoints[0]);
  if (first?.body) void first.body.cancel().catch(() => {});
  return {
    bytes: total,
    body: new Response(concatenateRanges(cache, checkpoints), { headers: first?.headers }),
    checkpoints,
  };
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
