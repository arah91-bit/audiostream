import type { Edition } from '@audiostream/shared';
import { ConfigurationError, type ConfigurationSetting } from '../lib/installation-configuration.js';
import { isObject } from '../lib/installation-documents.js';
import { TtlCache } from '../lib/pagination.js';
import type { DiscoveryCandidate } from '../services/discovery-grouping.js';

const endpoint = 'https://api.hardcover.app/v1/graphql';
const maxWorks = 5;
const maxEditions = 25;
const searchTimeoutMs = 2500;
const audiobookFormat = 2;

export const hardcoverSettings: ConfigurationSetting[] = [
  {
    name: 'hardcoverEnabled',
    defaultValue: 'false',
    parse(value) {
      if (value === 'true' || value === 'false') return value;
      throw new Error('Select whether Hardcover search is enabled.');
    },
  },
  {
    name: 'hardcoverToken',
    file: 'secrets.json',
    parse(value) {
      if (typeof value === 'string') {
        const token = value.trim().replace(/^Bearer\s+/i, '');
        if (/^[!-~]{0,4096}$/.test(token)) return token;
      }
      throw new Error('Enter a Hardcover API token up to 4,096 characters.');
    },
  },
];

export function validateHardcoverSettings(settings: Readonly<Record<string, string>>): void {
  if (settings.hardcoverEnabled === 'true' && !settings.hardcoverToken) {
    throw new ConfigurationError('secrets.json', 'hardcoverToken', 'Enter a Hardcover API token.');
  }
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function rows(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.filter(isObject) : [];
}

function names(value: unknown): string[] {
  return Array.isArray(value) ? [...new Set(value.map(text).filter(Boolean))] : [];
}

function parseId(value: unknown): number | null {
  const id = typeof value === 'string' && /^\d{1,10}$/.test(value) ? Number(value) : value;
  return typeof id === 'number' && Number.isInteger(id) && id > 0 && id <= 2_147_483_647 ? id : null;
}

function candidates(
  workId: number,
  authors: string[],
  work: Record<string, unknown>,
): DiscoveryCandidate[] {
  const title = text(work.title);
  if (work.id !== workId || !title || !authors.length) return [];

  return rows(work.editions).slice(0, maxEditions).flatMap((row) => {
    const recordingId = parseId(row.id);
    const recordingTitle = text(row.title);
    const format = text(row.edition_format);
    const minutes = typeof row.audio_seconds === 'number' && Number.isSafeInteger(row.audio_seconds) && row.audio_seconds > 0
      ? Math.max(1, Math.round(row.audio_seconds / 60))
      : null;
    if (!recordingId || !recordingTitle || row.reading_format_id !== audiobookFormat ||
        /\b(?:paperback|hardcover|hardback|e-?book|kindle|print)\b/i.test(format) ||
        !(minutes || /^(?:audible|audio\s?books?|audio\s?cd|mp3\s?cd|digital audio)$/i.test(format))) return [];

    const languageCode = isObject(row.language) ? text(row.language.code2).toLowerCase() : '';
    const language = /^[a-z]{2}$/.test(languageCode) ? languageCode : null;
    const contributions = rows(row.contributions);
    const narrators = names(contributions.flatMap((credit) =>
      /^narrator$/i.test(text(credit.contribution)) && isObject(credit.author) ? [credit.author.name] : []));
    const asin = text(row.asin).toUpperCase();
    const id = `hardcover::${recordingId}`;
    const asins = /^[A-Z0-9]{10}$/.test(asin) ? [asin] : [];
    const releaseDate = text(row.release_date);
    const edition: Edition = {
      id,
      sources: [{ provider: 'hardcover', workId: String(workId), recordingId: String(recordingId) }],
      language,
      asins,
      primaryAsin: asins[0] ?? id,
      title: recordingTitle,
      narrators,
      isGraphicAudio: false,
      isUnabridged: false,
      abridgmentKnown: false,
      isUsaRegion: false,
      releaseDate: /^\d{4}-\d{2}-\d{2}$/.test(releaseDate) ? releaseDate : null,
      minutes,
      partCount: 1,
      coverUrl: null,
      libraryItemId: null,
    };
    return [{
      workAliases: rows(work.matchingTitles).map(row => text(row.title)),
      language,
      book: {
        id: `hardcover::${workId}::${language ?? 'und'}`,
        title,
        subtitle: text(work.subtitle) || null,
        authors,
        series: [],
        summary: null,
        coverUrl: null,
        inLibrary: false,
        libraryItemId: null,
        defaultEdition: edition,
        editions: [edition],
      },
    }];
  });
}

// The free plan allows 10 requests in a burst, 60 per minute and 5,000 per day.
const limits = [
  { period: 1000, requests: 10 },
  { period: 60_000, requests: 60 },
  { period: 86_400_000, requests: 5000 },
];

export class HardcoverClient {
  readonly provider = 'hardcover';
  private cache = new TtlCache<DiscoveryCandidate[]>(15 * 60_000, 100);
  private cacheToken = '';
  private retryAt = 0;
  private requestTimes: number[] = [];

  constructor(private readonly settings: () => Readonly<Record<string, string>>) {}

  async search(query: string): Promise<DiscoveryCandidate[]> {
    const { hardcoverEnabled, hardcoverToken } = this.settings();
    if (hardcoverEnabled !== 'true' || !hardcoverToken || query.length < 3 || query.length > 256) return [];
    if (this.cacheToken !== hardcoverToken) {
      this.cacheToken = hardcoverToken;
      this.cache = new TtlCache(15 * 60_000, 100);
    }

    const result = await this.cache.getOrLoad(query.toLowerCase(), () => this.load(query, hardcoverToken));
    const active = this.settings();
    return active.hardcoverEnabled === 'true' && active.hardcoverToken === hardcoverToken ? result : [];
  }

  private async request(token: string, query: string, variables: Record<string, string | number>, signal: AbortSignal) {
    const now = Date.now();
    const { hardcoverEnabled, hardcoverToken } = this.settings();
    if (now < this.retryAt || hardcoverEnabled !== 'true' || token !== hardcoverToken) {
      throw new Error('Hardcover search is unavailable.');
    }
    const dayStart = now - limits[2].period;
    if (this.requestTimes[0] <= dayStart) this.requestTimes = this.requestTimes.filter((time) => time > dayStart);
    if (limits.some(({ requests, period }) =>
      (this.requestTimes.at(-requests) ?? -Infinity) > now - period)) {
      throw new Error('Hardcover request budget exhausted.');
    }
    this.requestTimes.push(now);

    const response = await fetch(endpoint, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ query, variables }),
      redirect: 'error',
      signal,
    });
    if (!response.ok) {
      if (response.status === 429) {
        const retryAfter = response.headers.get('Retry-After');
        const until = retryAfter && /^\d+$/.test(retryAfter)
          ? Date.now() + Number(retryAfter) * 1000 : Date.parse(retryAfter ?? '');
        this.retryAt = Math.max(this.retryAt, Number.isFinite(until) ? until : Date.now() + 60_000);
      }
      await response.body?.cancel();
      throw new Error(`Hardcover request failed (HTTP ${response.status}).`);
    }
    const body: unknown = await response.json();
    if (!isObject(body) || !isObject(body.data) || rows(body.errors).length) {
      throw new Error('Hardcover returned an invalid catalog response.');
    }
    return body.data;
  }

  private async load(title: string, token: string): Promise<DiscoveryCandidate[]> {
    const signal = AbortSignal.timeout(searchTimeoutMs);
    const data = await this.request(token, `query SearchBooks($title: String!) {
      search(query: $title, query_type: "book", per_page: ${maxWorks}) { error results }
    }`, { title }, signal);
    if (!isObject(data.search) || data.search.error) throw new Error('Hardcover book search failed.');
    if (!isObject(data.search.results)) return [];

    const works = new Map<number, string[]>();
    for (const { document } of rows(data.search.results.hits).slice(0, maxWorks)) {
      if (!isObject(document)) continue;
      const id = parseId(document.id);
      const authors = names(document.author_names);
      if (id && authors.length) works.set(id, authors);
    }
    const matches = [...works];
    if (!matches.length) return [];

    const variables = Object.fromEntries(matches.map(([id], index) => [`id${index}`, id]));
    const parameters = Object.keys(variables).map((key) => `$${key}: Int!`).join(', ');
    // Batch edition lookups so one search consumes at most two upstream requests.
    const lookups = matches.map((_, index) => `
      work${index}: books_by_pk(id: $id${index}) {
        id title subtitle
        matchingTitles: editions(where: {title: {_eq: $lookupTitle}}, limit: 1) { title }
        editions(where: {reading_format_id: {_eq: ${audiobookFormat}}}, order_by: {id: asc}, limit: ${maxEditions}) {
          id title reading_format_id edition_format audio_seconds asin release_date
          language { code2 }
          contributions(limit: 25) { contribution author { name } }
        }
      }`).join('\n');
    const detail = await this.request(token, `query AudioEditions($lookupTitle: String!, ${parameters}) { ${lookups} }`, { ...variables, lookupTitle: title }, signal);
    return matches.flatMap(([id, authors], index) => {
      const work = detail[`work${index}`];
      return isObject(work) ? candidates(id, authors, work) : [];
    });
  }
}
