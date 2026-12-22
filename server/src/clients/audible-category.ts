import type { SpokarrBook } from './spokarr.js';

interface Product {
  asin: string;
  title: string;
  content_delivery_type: string;
  authors?: { name: string }[];
  narrators?: { name: string }[];
  series?: { title: string; sequence?: string }[];
  product_images?: Record<string, string>;
  runtime_length_min?: number;
  release_date?: string;
  language?: string;
  publisher_name?: string;
  format_type?: string;
}

const nodes: Record<string, string> = {
  'sci-fi': '18580628011',
  fantasy: '18580607011',
  history: '18573518011',
  mystery: '18574597011',
  romance: '18580518011',
};

// Public US audiobook metadata remains available during a Spokarr login cooldown.
export async function publicCategoryBooks(id: string, query: string): Promise<SpokarrBook[]> {
  const params = new URLSearchParams({
    ...(nodes[id] ? { category_id: nodes[id] } : { keywords: query }),
    products_sort_by: nodes[id] ? 'BestSellers' : 'Relevance',
    response_groups: 'contributors,media,product_attrs,product_desc,series',
    image_sizes: '500',
    num_results: '50',
  });
  const books: SpokarrBook[] = [];
  const signal = AbortSignal.timeout(15_000);
  for (let page = 0; page < 5; page++) {
    params.set('page', String(page));
    const res = await fetch('https://api.audible.com/1.0/catalog/products?' + params, { signal });
    if (!res.ok) throw new Error('Public audiobook catalog unavailable');
    const { products }: { products: Product[] } = await res.json();
    for (const p of products) {
      if (!p.asin || !p.title || !['MultiPartBook', 'SinglePartBook'].includes(p.content_delivery_type)
          || (p.language && p.language !== 'english')) continue;
      books.push({
        asin: p.asin, title: p.title, authors: p.authors?.map(a => a.name),
        narrators: p.narrators?.map(n => n.name), minutes: p.runtime_length_min,
        abridged: p.format_type === 'abridged', publisher: p.publisher_name,
        release: p.release_date, cover: p.product_images?.['500'],
        language: p.language, region: 'us',
        series: p.series?.map(s => ({ title: s.title, seq: s.sequence })),
      });
    }
    if (products.length < 50) break;
  }
  return books;
}
