import type { CatalogBook, GoogleBooksMetadata } from '@audiostream/shared';
import type { ConfigurationSetting } from '../lib/installation-configuration.js';
import { isObject } from '../lib/installation-documents.js';
import { TtlCache } from '../lib/pagination.js';
import { normalizeKey } from '../services/grouping.js';

export const googleBooksApiKeySetting: ConfigurationSetting = {
  name: 'googleBooksApiKey',
  file: 'secrets.json',
  parse(value) {
    if (typeof value === 'string' && /^[a-zA-Z0-9_-]{0,256}$/.test(value.trim())) return value.trim();
    throw new Error('Enter a Google Books API key up to 256 characters.');
  },
};

interface Lookup {
  metadata: GoogleBooksMetadata | null;
  ttlMs: number;
}
const maxLookups = 4;
const maxVolumes = 5;
const maxTtlMs = 5 * 60_000;
const cacheTtl = (result: Lookup) => result.ttlMs;

const text = (value: unknown) => typeof value === 'string' ? value.trim() : '';
const normalizedNames = (authors: unknown[]) => [...new Set(authors.map(text).map(normalizeKey).filter(Boolean))].sort();
const isbn = (value: unknown) => text(value).replace(/[-\s]/g, '').toUpperCase();

export class GoogleBooksClient {
  private cache = new TtlCache<Lookup>(cacheTtl, 100);
  private activeKey = '';
  private inFlight = 0;
  private retryAt = 0;

  constructor(private readonly getKey: () => string | undefined) {}

  async metadataFor(books: CatalogBook[], knownIsbns: ReadonlyMap<string, string>): Promise<Record<string, GoogleBooksMetadata> | undefined> {
    const key = this.getKey() ?? '';
    if (key !== this.activeKey) {
      this.activeKey = key;
      this.cache = new TtlCache(cacheTtl, 100);
      this.retryAt = 0;
    }
    if (!key) return;

    const enriched = await Promise.all(books.slice(0, maxLookups).map(async (book) => {
      const identifiers = [...new Set(book.editions.flatMap((edition) => {
        const known = edition.libraryItemId ? knownIsbns.get(edition.libraryItemId) : undefined;
        return known ? [known] : [];
      }))].sort();
      const cacheKey = JSON.stringify([normalizeKey(book.title), normalizeKey(book.subtitle ?? ''), normalizedNames(book.authors), identifiers]);
      const result = await this.cache.getOrLoad(cacheKey, () => this.lookup(book, identifiers, key))
        .catch(() => null);
      return result?.metadata ? [[book.id, result.metadata] as const] : [];
    }));
    const entries = enriched.flat();
    if (entries.length && this.getKey() === key) return Object.fromEntries(entries);
  }

  private async lookup(book: CatalogBook, identifiers: string[], key: string): Promise<Lookup> {
    const title = book.title.slice(0, 200).replace(/["\\]/g, ' ');
    const author = book.authors[0]?.slice(0, 100).replace(/["\\]/g, ' ');
    if (!title || (!author && !identifiers.length)) return { metadata: null, ttlMs: 0 };
    if (this.inFlight >= maxLookups || Date.now() < this.retryAt) throw new Error('Google Books is busy.');

    const url = new URL('https://www.googleapis.com/books/v1/volumes');
    url.search = new URLSearchParams({
      q: identifiers.length === 1 ? `isbn:${identifiers[0]}` : `intitle:"${title}" inauthor:"${author ?? ''}"`,
      key,
      maxResults: String(maxVolumes),
      printType: 'books',
      fields: 'items(id,volumeInfo(title,subtitle,authors,description,industryIdentifiers,printType))',
    }).toString();

    this.inFlight++;
    try {
      const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(800) });
      if (!response.ok) {
        if (key === this.activeKey && response.status === 429) {
          const delay = Number(response.headers.get('Retry-After')) * 1000;
          this.retryAt = Date.now() + Math.max(Number.isFinite(delay) ? delay : 0, 60_000);
        }
        await response.body?.cancel();
        throw new Error('Google Books lookup failed.');
      }
      const directives = response.headers.get('Cache-Control')?.split(',').map((value) => value.trim()) ?? [];
      const maxAge = directives.find((value) => /^max-age=\d+$/i.test(value))?.split('=')[1];
      const age = Number(response.headers.get('Age')) || 0;
      const ttlMs = directives.some((value) => /^(?:no-store|no-cache)$/i.test(value))
        ? 0
        : Math.max(0, Math.min(maxTtlMs, (Number(maxAge ?? 0) - age) * 1000));
      const body: unknown = await response.json();
      if (!isObject(body) || !Array.isArray(body.items)) return { metadata: null, ttlMs };

      const authors = normalizedNames(book.authors);
      const bookTitle = normalizeKey(book.title);
      const subtitle = normalizeKey(book.subtitle ?? '');
      let titleMatch: GoogleBooksMetadata | null = null;
      for (const item of body.items.slice(0, maxVolumes)) {
        if (!isObject(item) || typeof item.id !== 'string' || !/^[\w-]{1,100}$/.test(item.id) ||
          !isObject(item.volumeInfo) || item.volumeInfo.printType !== 'BOOK') continue;
        const volume = item.volumeInfo;
        const description = text(volume.description) || null;
        if (description && description.length > 12_000) continue;
        const metadata = { volumeId: item.id, description };
        const volumeIsbns = Array.isArray(volume.industryIdentifiers) ? volume.industryIdentifiers : [];
        if (volumeIsbns.some((entry) => isObject(entry) && /^ISBN_(?:10|13)$/.test(text(entry.type)) &&
          identifiers.includes(isbn(entry.identifier)))) return { metadata, ttlMs };

        const otherTitle = normalizeKey(text(volume.title));
        const otherSubtitle = normalizeKey(text(volume.subtitle));
        const matchesTitle = (otherTitle === bookTitle && (!subtitle || !otherSubtitle || subtitle === otherSubtitle)) ||
          bookTitle === otherTitle + otherSubtitle || otherTitle === bookTitle + subtitle;
        const otherAuthors = Array.isArray(volume.authors) ? normalizedNames(volume.authors) : [];
        if (matchesTitle && authors.length && authors.join('|') === otherAuthors.join('|')) {
          titleMatch ??= metadata;
        }
      }
      return { metadata: titleMatch, ttlMs };
    } finally {
      this.inFlight--;
    }
  }
}
