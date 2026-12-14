import { DatabaseSync } from 'node:sqlite';
import { memberDelivery } from './anna-delivery.js';
import { loadBuffer } from 'cheerio';
import type { CatalogBook, EbookFormat, Edition } from '@audiostream/shared';
import { matchesAnnaHash, readResponse, type EbookFile } from './ebook-files.js';
import { isLanguageLabel, languageKey } from './ebook-language.js';
import { normalizeEbookBook } from './ebook-query.js';
import { compareEbookChoices } from './ebook-ranking.js';
import { ebookMatch } from './ebook-releases.js';
import { ebookVolumes } from './ebook-volumes.js';
import { normalizeKey } from './grouping.js';

const gutenberg = 'https://www.gutenberg.org';
const feedLimit = 2 * 1024 * 1024;
const acquisition = 'http://opds-spec.org/acquisition';

// Search endpoints and permitted download origins belong to the installation owner.
export interface EbookCatalog {
  name: string;
  searchUrl: string;
  searchType?: 'opds' | 'anna' | 'local';
  indexPath?: string;
  allowMemberDelivery?: boolean;
  downloadOrigins?: string[];
  anna?: { baseUrl: string; secretKey: string };
}

interface Candidate {
  title: string;
  subtitle: string;
  authors: string[];
  language: string;
  translator: string;
  links: { url: URL; format: EbookFormat }[];
  detail?: URL;
}

function urlFor(value: string, base?: URL): URL {
  const url = new URL(value, base);
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) {
    throw new Error('Invalid ebook provider URL');
  }
  return url;
}

async function fetchAllowed(url: URL, origins: Set<string>, signal: AbortSignal): Promise<Response> {
  for (let hops = 0; hops < 5; hops++) {
    if (!origins.has(url.origin)) throw new Error('Unexpected ebook download origin');
    const res = await fetch(url, { redirect: 'manual', signal });
    if (![301, 302, 303, 307, 308].includes(res.status)) return res;
    await res.body?.cancel();
    url = urlFor(res.headers.get('location') ?? '', url);
  }
  throw new Error('Too many ebook redirects');
}

function readEntries(xml: Buffer, base: URL): Candidate[] {
  const $ = loadBuffer(xml, { xml: true });
  if (!$('feed, entry').length) throw new Error('Invalid OPDS feed');
  const field = (name: string) => name.replace(':', '\\:');
  return $('entry').slice(0, 40).toArray().map((element) => {
    const entry = $(element);
    const links: Candidate['links'] = [];
    let detail: URL | undefined;
    for (const element of entry.children('link').toArray()) {
      const link = $(element);
      const href = link.attr('href');
      if (!href) continue;
      let url: URL;
      try { url = urlFor(href, base); } catch { continue; }
      const rel = link.attr('rel') ?? '';
      const type = link.attr('type')?.split(';')[0];
      if (rel === 'subsection' && type === 'application/atom+xml') detail = url;
      if (rel !== acquisition && rel !== `${acquisition}/open-access`) continue;
      if (type === 'application/epub+zip') links.push({ url, format: 'epub' });
      if (type === 'application/pdf') links.push({ url, format: 'pdf' });
    }
    return {
      title: entry.children('title').first().text().trim(),
      subtitle: entry.children('subtitle').first().text().trim(),
      authors: [
        ...entry.children('author').children('name').toArray().map((name) => $(name).text()),
        ...entry.children(field('dcterms:creator')).toArray().map((name) => $(name).text()),
      ],
      language: entry.children(`${field('dcterms:language')},language,${field('dc:language')}`).first().text().trim(),
      translator: entry.children('contributor').text().trim() || entry.children(field('dcterms:contributor')).text().trim(),
      links,
      detail,
    };
  });
}

function localEntries(path: string, titles: Set<string>, base: URL): Candidate[] | null {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const query = db.prepare('SELECT * FROM books WHERE title_key = ? LIMIT 501');
    const results: Candidate[] = [];
    for (const title of titles) {
      const rows = query.all(title);
      if (rows.length > 500) return null;
      for (const row of rows) {
        const { md5, format } = row;
        if (typeof md5 !== 'string' || !/^[a-f0-9]{32}$/.test(md5) ||
            (format !== 'epub' && format !== 'pdf')) continue;
        const author = String(row.author ?? '');
        const edition = String(row.edition ?? '');
        const volume = String(row.volume ?? '').trim();
        const sequence = /^(?:\d|[ivxlcdm]+$)/i.test(volume) ? 'Volume ' + volume : volume;
        results.push({
          title: String(row.title), authors: author.split(';'),
          subtitle: [sequence, edition].filter(Boolean).join(' '),
          language: String(row.language ?? ''),
          translator: /\b(translated by|translator|translation)\b/i.test(author + ' ' + edition) ? 'unknown' : '',
          links: [{ url: new URL('/md5/' + md5, base), format }],
        });
      }
    }
    return results;
  } finally {
    db.close();
  }
}

function readAnnaResults(html: Buffer, base: URL): Candidate[] {
  const $ = loadBuffer(html, { encoding: { defaultEncoding: 'utf-8' } });
  const results: Candidate[] = [];
  for (const element of $('a.js-vim-focus[href^="/md5/"]').toArray()) {
    const title = $(element);
    const id = /^\/md5\/([a-f\d]{32})\/?$/i.exec(title.attr('href') ?? '')?.[1];
    if (!id) continue;
    // Find the smallest enclosing result with file metadata, never crossing into another title.
    const row = title.parents('div').filter((_, node) => $(node).find('.font-mono').length > 0).first();
    if (row.find('a.js-vim-focus[href^="/md5/"]').length !== 1) continue;
    const metadata = row.find('.font-mono').first().text();
    const format = /\b(epub|pdf)\b/i.exec(metadata)?.[1].toLowerCase();
    if (format !== 'epub' && format !== 'pdf') continue;
    const firstWord = metadata.trim().split(/[ ,·]/)[0];
    const author = row.find('[class*="mdi--user-edit"]').first().parent().text().trim();
    results.push({
      title: title.text().trim(),
      subtitle: '',
      authors: author.split(';'),
      language: /\[([a-z]{2,3}(?:[-_]\w+)?)\]/i.exec(metadata)?.[1] ?? (isLanguageLabel(firstWord) ? firstWord : ''),
      translator: /\b(translated by|translator)\b/i.test(row.text()) ? 'unknown' : '',
      links: [{ url: new URL('/md5/' + id, base), format }],
    });
  }
  if (!results.length && !/no results found/i.test($('body').text())) {
    throw new Error('Unrecognized Anna’s Archive search response');
  }
  return results;
}

type SearchResult = { file?: EbookFile; needsReview?: boolean };

export async function searchEbookCatalog(
  catalog: EbookCatalog,
  original: CatalogBook,
  edition: Edition,
): Promise<SearchResult> {
  const book = normalizeEbookBook(original);
  const query = encodeURIComponent([book.title, book.authors[0]].filter(Boolean).join(' '));
  const search = urlFor(catalog.searchUrl.replaceAll('{query}', query));
  const anna = catalog.anna;
  const base = anna && urlFor(anna.baseUrl);
  if ((catalog.searchType === 'anna' || catalog.searchType === 'local') && (!base || base.protocol !== 'https:' || search.origin !== base.origin)) {
    throw new Error('Direct Anna’s Archive search requires an HTTPS mirror and member key');
  }
  const origins = new Set([search.origin, ...(catalog.downloadOrigins ?? []).map((origin) => urlFor(origin).origin)]);
  if (base) origins.add(base.origin);
  const signal = AbortSignal.timeout(25_000);
  const getFeed = async (url: URL) => readEntries(await readResponse(await fetchAllowed(url, origins, signal), feedLimit), url);
  if (!book.authors.some(author => normalizeKey(author))) return {};
  const match = ebookMatch(book, edition);
  const volume = ebookVolumes(book);
  const targetLanguage = languageKey(edition.language) || 'en';
  const titles = new Set([normalizeKey(book.title)]);
  if (book.subtitle) titles.add(normalizeKey(book.title + ' ' + book.subtitle));
  for (const series of (book.series ?? []).slice(0, 3)) {
    if (typeof series?.title === 'string' && series.title.length <= 512) {
      titles.add(normalizeKey(book.title + ' ' + series.title));
    }
  }
  const entries = catalog.searchType === 'local'
    ? localEntries(catalog.indexPath!, titles, base!)
    : catalog.searchType === 'anna'
      ? readAnnaResults(await readResponse(await fetchAllowed(search, new Set([search.origin]), signal), feedLimit), search)
      : await getFeed(search);
  if (!entries) return { needsReview: true };
  const details = entries.filter(entry => entry.detail && !entry.links.length && match.matchesTitle(entry.title));
  const candidates = entries.filter(entry => entry.links.length);
  for (const entry of details.slice(0, 6)) candidates.push(...await getFeed(entry.detail!));

  // Reject conflicts per listing. A sparse or translated record should never
  // veto a different, well-identified copy of the same book.
  let needsReview = details.length > 6;
  const choices = candidates.flatMap(candidate => {
    if (!match.matchesTitle(candidate.title) || !candidate.authors.some(match.matchesAuthor)) return [];
    const lang = languageKey(candidate.language);
    const scope = volume(candidate.title + ' ' + candidate.subtitle);
    if ((lang && lang !== targetLanguage) || scope === 'conflict') return [];
    if (candidate.translator && !lang) {
      needsReview = true;
      return [];
    }
    return candidate.links.flatMap(link => {
      if (!lang && targetLanguage !== 'en' && link.format === 'pdf') return [];
      return [{ ...link, volumeMatch: scope === 'match', labeled: Boolean(lang), translated: Boolean(candidate.translator) }];
    });
  }).sort((a, b) => compareEbookChoices(a, b) || Number(a.translated) - Number(b.translated));
  if (!choices.length) return needsReview ? { needsReview: true } : {};

  const attempted = new Set<string>();
  let memberRequested = false;
  for (const link of choices) {
    if (attempted.size >= 6 || signal.aborted) break;
    if (attempted.has(link.url.href) || !origins.has(link.url.origin)) continue;
    let url = link.url;
    const md5 = base?.origin === url.origin ? /^\/md5\/([a-f\d]{32})\/?$/i.exec(url.pathname)?.[1] : undefined;
    // A denial, expired link or corrupt file must not spend a second credit.
    if (memberRequested && md5) continue;
    attempted.add(link.url.href);
    try {
      if (anna && base && md5) {
        memberRequested = true;
        if (base.protocol !== 'https:') throw new Error('Anna’s Archive requires HTTPS');
        const apiUrl = new URL('/dyn/api/fast_download.json', base);
        apiUrl.searchParams.set('md5', md5);
        apiUrl.searchParams.set('key', anna.secretKey);
        const response = await fetch(apiUrl, { redirect: 'error', signal });
        const result = JSON.parse((await readResponse(response, feedLimit)).toString()) as { download_url?: string };
        if (!result.download_url) throw new Error('Anna’s Archive did not return a download');
        url = urlFor(result.download_url);
        if (url.protocol !== 'https:') throw new Error('Invalid Anna’s Archive download URL');
      }
      const delivery = md5 && anna && catalog.allowMemberDelivery && !origins.has(url.origin)
        ? await memberDelivery(url, signal)
        : await fetchAllowed(url, origins, signal);
      const bytes = await readResponse(delivery);
      if (md5 && !matchesAnnaHash(bytes, md5)) throw new Error('Anna’s Archive file hash mismatch');
      return { file: await match.validate(bytes, link) };
    } catch {
      // Another format or acquisition link can still be usable.
    }
  }
  throw new Error('No download could be read');
}

export function ebookCatalogsFromEnvironment(): EbookCatalog[] {
  const raw = process.env.EBOOK_CATALOGS;
  const catalogs = raw ? JSON.parse(raw) as EbookCatalog[] : [];
  if (!Array.isArray(catalogs)) throw new Error('EBOOK_CATALOGS must be an array');
  const annaSearch = process.env.EBOOK_ANNA_OPDS;
  const annaKey = process.env.EBOOK_ANNA_KEY;
  const mobilismSearch = process.env.EBOOK_MOBILISM_OPDS;
  const origins = (value?: string) => value?.split(',').map((origin) => origin.trim()).filter(Boolean);
  const mirror = process.env.EBOOK_ANNA_URL?.trim().replace(/\/+$/, '');
  const anna = annaKey && mirror ? { baseUrl: mirror, secretKey: annaKey } : undefined;
  const indexPath = process.env.EBOOK_ANNA_INDEX?.trim();
  if (annaSearch || anna) catalogs.push({
    name: 'Anna’s Archive',
    searchType: annaSearch ? 'opds' : indexPath ? 'local' : 'anna',
    indexPath,
    allowMemberDelivery: process.env.EBOOK_ANNA_MEMBER_DELIVERY === 'true',
    searchUrl: annaSearch || `${mirror}/search?q={query}`,
    downloadOrigins: origins(process.env.EBOOK_ANNA_DOWNLOAD_ORIGINS),
    anna,
  });
  if (mobilismSearch) catalogs.push({
    name: 'Mobilism',
    searchUrl: mobilismSearch,
    downloadOrigins: origins(process.env.EBOOK_MOBILISM_DOWNLOAD_ORIGINS),
  });
  if (process.env.EBOOK_GUTENBERG !== 'false') catalogs.push({
    name: 'Project Gutenberg',
    searchUrl: `${gutenberg}/ebooks/search.opds/?query={query}`,
  });
  return catalogs;
}
