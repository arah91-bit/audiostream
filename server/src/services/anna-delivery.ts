import { lookup } from 'node:dns/promises';
import { get } from 'node:https';
import { isIP } from 'node:net';
import { Readable } from 'node:stream';
import ipaddr from 'ipaddr.js';

export function validDeliveryUrl(url: URL): boolean {
  return url.protocol === 'https:' && !url.port && !url.username && !url.password &&
    !isIP(url.hostname) && !url.hostname.startsWith('[') && !/(^|\.)localhost\.?$/.test(url.hostname);
}

// For a direct link supplied by the owner or returned by the member API.
// Pin the checked address to one TLS connection and never follow redirects.
export async function publicEbookDelivery(url: URL, signal: AbortSignal): Promise<Response> {
  if (!validDeliveryUrl(url)) throw new Error('Invalid delivery host');
  signal.throwIfAborted();
  const address = await new Promise<string>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    void lookup(url.hostname, { family: 4 })
      .then(result => resolve(result.address), reject)
      .finally(() => signal.removeEventListener('abort', abort));
  });
  if (ipaddr.parse(address).range() !== 'unicast') throw new Error('Nonpublic delivery host');
  return new Promise((resolve, reject) => {
    get({
      hostname: address, servername: url.hostname, headers: { host: url.hostname },
      path: url.pathname + url.search, agent: false, signal,
    }, (res) => {
      if (res.statusCode !== 200) {
        res.destroy();
        reject(new Error('Ebook delivery failed'));
        return;
      }
      const length = res.headers['content-length'];
      resolve(new Response(Readable.toWeb(res) as ReadableStream<Uint8Array>, {
        headers: length ? { 'content-length': length } : undefined,
      }));
    }).on('error', reject);
  });
}

export { publicEbookDelivery as memberDelivery };
