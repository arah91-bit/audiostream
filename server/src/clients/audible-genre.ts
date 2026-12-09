import type { SpokarrBook } from './spokarr.js';

const hosts: Record<string, string> = {
  us: 'api.audible.com', uk: 'api.audible.co.uk', ca: 'api.audible.ca',
  au: 'api.audible.com.au', in: 'api.audible.in', de: 'api.audible.de',
  fr: 'api.audible.fr', it: 'api.audible.it', es: 'api.audible.es', jp: 'api.audible.co.jp',
};
type Category = { id: string; name: string };
interface Product {
  asin: string;
  title: string;
  content_delivery_type?: string;
  language?: string;
  authors?: { name: string }[];
  narrators?: { name: string }[];
  series?: { title: string; sequence?: string }[];
  category_ladders?: { ladder: Category[] }[];
  product_images?: Record<string, string>;
  runtime_length_min?: number;
  format_type?: string;
  publisher_name?: string;
  release_date?: string;
  subtitle?: string;
  rating?: { overall_distribution?: { display_average_rating?: string } };
}

/** Continue the same regional ranking only after locating Spokarr's last ASIN. */
export async function continueAudibleGenre(
  books: SpokarrBook[], genre: string, region: string, signal: AbortSignal,
): Promise<SpokarrBook[]> {
  const host = hosts[region];
  if (!Object.hasOwn(hosts, region) || !books.length) return books;
  const base = 'https://' + host + '/1.0/catalog/products';
  const first = books[0];
  const detail = await fetch(base + '/' + encodeURIComponent(first.asin) + '?response_groups=category_ladders', { signal });
  if (!detail.ok) return books;
  const { product }: { product: Product } = await detail.json();
  const nodes = product.category_ladders?.flatMap(l => l.ladder) ?? [];
  const query = genre.toLowerCase();
  const category = nodes.find(n => n.name.toLowerCase() === query)
    ?? nodes.find(n => n.name.toLowerCase().includes(query));
  const params = new URLSearchParams({
    ...(category ? { category_id: category.id } : { keywords: genre }),
    products_sort_by: category ? 'BestSellers' : 'Relevance',
    response_groups: 'contributors,media,product_attrs,product_desc,series,rating,category_ladders',
    image_sizes: '500', num_results: '50',
  });
  const seen = new Set(books.map(book => book.asin));
  const result = [...books];
  const pages = new Set<string>();
  const last = books[books.length - 1].asin;
  const language = books.find(book => book.language)?.language;
  let reachedBoundary = false;
  // Audible repeats its last accessible window for out-of-range page numbers.
  for (let page = Math.floor((books.length - 1) / 50); !signal.aborted; page++) {
    params.set('page', String(page));
    const response = await fetch(base + '?' + params, { signal });
    if (!response.ok) break;
    const { products }: { products: Product[] } = await response.json();
    const signature = products.map(p => p.asin).join(',');
    if (pages.has(signature)) break;
    pages.add(signature);
    for (const p of products) {
      if (p.asin === last) reachedBoundary = true;
      if (!reachedBoundary || seen.has(p.asin) || !p.asin || !p.title) continue;
      if (p.content_delivery_type && !['SinglePartBook', 'MultiPartBook'].includes(p.content_delivery_type)) continue;
      if (p.language && language && p.language !== language) continue;
      seen.add(p.asin);
      result.push({
        asin: p.asin, title: p.title, subtitle: p.subtitle, language: p.language, region,
        authors: p.authors?.map(a => a.name), narrators: p.narrators?.map(n => n.name),
        series: p.series?.map(s => ({ title: s.title, seq: s.sequence })),
        minutes: p.runtime_length_min, abridged: p.format_type === 'abridged',
        publisher: p.publisher_name, release: p.release_date, cover: p.product_images?.['500'],
        categories: p.category_ladders?.map(l => l.ladder.map(n => n.name).join(' > ')),
        rating: Number(p.rating?.overall_distribution?.display_average_rating) || null,
      });
    }
    // Spokarr reads at most six raw pages for its initial genre window.
    if (products.length < 50 || (!reachedBoundary && page >= 5)) break;
  }
  return result;
}
