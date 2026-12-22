/** Read the artwork for one verified US Audible edition. */
export async function editionCover(asin: string, signal: AbortSignal): Promise<Buffer | null> {
  if (!/^[A-Z0-9]{10}$/.test(asin)) return null;
  const options = { signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]), redirect: 'error' as const };
  const metadata = await fetch('https://api.audible.com/1.0/catalog/products/' + asin +
    '?response_groups=media&image_sizes=500', options);
  if (!metadata.ok) return null;
  const {product} = await metadata.json() as {product?: {asin: string; product_images?: Record<string,string>}};
  const url = URL.parse(product?.product_images?.['500'] ?? '');
  if (product?.asin !== asin || !url || url.origin !== 'https://m.media-amazon.com' || url.username || url.password) return null;
  const image = await fetch(url, options);
  if (!image.ok || !image.body) return null;
  const reader = image.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const {done, value} = await reader.read();
    if (done) break;
    size += value.length;
    if (size > 3 * 1024 * 1024) { await reader.cancel(); return null; }
    chunks.push(value);
  }
  const bytes = Buffer.concat(chunks);
  return bytes.length >= 4 && bytes.readUInt16BE(0) === 0xffd8 && bytes.readUInt16BE(bytes.length - 2) === 0xffd9
    ? bytes : null;
}
