import type { SpokarrBook } from './spokarr.js';

interface Product {
  asin: string;
  title: string;
  content_delivery_type: string;
  language?: string;
  authors?: { name: string }[];
  narrators?: { name: string }[];
  series?: { asin: string; title: string; sequence?: string }[];
  product_images?: Record<string, string>;
  publisher_name?: string;
  runtime_length_min?: number;
  format_type?: string;
  release_date?: string;
}

const endpoint = 'https://api.audible.com/1.0/catalog/products';

function catalogBook(p: Product): SpokarrBook {
  return { asin: p.asin, title: p.title, authors: p.authors?.map(a => a.name),
    narrators: p.narrators?.map(n => n.name), cover: p.product_images?.['500'],
    series: p.series?.map(s => ({ title: s.title, seq: s.sequence })),
    publisher: p.publisher_name, minutes: p.runtime_length_min, release: p.release_date,
    abridged: p.format_type === 'abridged', region: 'us', language: p.language };
}

export async function audibleAuthorBooks(author: string): Promise<SpokarrBook[]> {
  const signal = AbortSignal.timeout(15000);
  const books = new Map<string, SpokarrBook>();
  const params = new URLSearchParams({ author, response_groups: 'series,contributors,product_desc,product_attrs,media',
    image_sizes: '500', num_results: '50' });
  for (let page = 0; ; page++) {
    params.set('page', String(page));
    const response = await fetch(endpoint + '?' + params, {signal});
    if (!response.ok) throw new Error('Audible author catalog unavailable');
    const { products, total_results } = await response.json() as {products: Product[]; total_results?: number};
    const before = books.size;
    for (const p of products) {
      if (p.asin && p.title && (!p.language || p.language === 'english') &&
          ['SinglePartBook', 'MultiPartBook'].includes(p.content_delivery_type)) books.set(p.asin, catalogBook(p));
    }
    if (products.length < 50 || (page + 1) * 50 >= (total_results ?? Infinity) ||
        (page > 0 && products.every(p => books.has(p.asin)) && books.size === before)) break;
  }
  return [...books.values()];
}

export async function audibleSeriesBooks(title: string): Promise<SpokarrBook[]> {
  const signal = AbortSignal.timeout(15000);
  async function read<T>(url: string): Promise<T> {
    const response = await fetch(url, { signal });
    if (!response.ok) throw new Error('Audible series catalog unavailable');
    return response.json() as Promise<T>;
  }
  const query = new URLSearchParams({ keywords: title, response_groups: 'series', num_results: '50' });
  const hits = await read<{ products: Product[] }>(endpoint + '?' + query);
  const ids = new Set(hits.products.flatMap(book => (book.series ?? [])
    .filter(series => series.title.trim().toLowerCase() === title.trim().toLowerCase())
    .map(series => series.asin)).filter(id => /^[A-Z0-9]{10}$/.test(id)));
  const books = new Map<string, SpokarrBook>();
  for (const id of ids) {
    const record = await read<{product: {relationships?: {
      asin: string; relationship_type: string; relationship_to_product: string; sequence?: string;
    }[]}}>(endpoint + '/' + id + '?response_groups=relationships');
    const children = (record.product.relationships ?? []).filter(link =>
      link.relationship_type === 'series' && link.relationship_to_product === 'child');
    for (let offset = 0; offset < children.length; offset += 20) {
      const batch = children.slice(offset, offset + 20);
      const params = new URLSearchParams({ asins: batch.map(link => link.asin).join(','),
        response_groups: 'series,contributors,product_desc,product_attrs,media', image_sizes: '500', num_results: '20' });
      const { products } = await read<{products: Product[]}>(endpoint + '?' + params);
      for (const p of products) {
        const link = batch.find(child => child.asin === p.asin);
        if (!link || !p.title || (p.language && p.language !== 'english') ||
          !['SinglePartBook', 'MultiPartBook'].includes(p.content_delivery_type)) continue;
        books.set(p.asin, { ...catalogBook(p),
          series: [{ title, seq: link.sequence ?? p.series?.find(s => s.asin === id)?.sequence }] });
      }
    }
  }
  return [...books.values()];
}
