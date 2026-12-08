import type { Edition } from '@audiostream/shared';
import { ConfigurationError, type ConfigurationSetting } from '../lib/installation-configuration.js';
import { isObject } from '../lib/installation-documents.js';
import type { DiscoveryCandidate } from '../services/discovery-grouping.js';

const apiBase = 'https://api.audiobookdb.org/api';
const maxWorkLookups = 4;
const maxReleasesPerWork = 30;
const maxConcurrentSearches = 2;
const searchTimeoutMs = 2500;

export const audiobookDbSettings: ConfigurationSetting[] = [
  {
    name: 'audiobookDbAgreementConfirmed',
    defaultValue: 'false',
    parse(value) {
      if (value === 'true' || value === 'false') return value;
      throw new Error('Select whether the written AudiobookDB agreement is in place.');
    },
  },
  {
    name: 'audiobookDbApiKey',
    file: 'secrets.json',
    parse(value) {
      if (typeof value === 'string' && /^[!-~]{0,512}$/.test(value.trim())) return value.trim();
      throw new Error('Enter an AudiobookDB key up to 512 characters.');
    },
  },
  {
    name: 'audiobookDbContact',
    parse(value) {
      if (value === '') return value;
      if (typeof value === 'string' && /^[a-z\d._%+-]+@[a-z\d.-]+\.[a-z]{2,}$/i.test(value.trim()) &&
          value.trim().length <= 254) return value.trim();
      throw new Error('Enter a contact email address for AudiobookDB API requests.');
    },
  },
];

export function validateAudiobookDbSettings(settings: Readonly<Record<string, string>>): void {
  if (settings.audiobookDbAgreementConfirmed !== 'true') return;
  if (!settings.audiobookDbApiKey) {
    throw new ConfigurationError('secrets.json', 'audiobookDbApiKey', 'Enter the approved AudiobookDB API key.');
  }
  if (!settings.audiobookDbContact) {
    throw new ConfigurationError('config.json', 'audiobookDbContact', 'Enter the AudiobookDB contact email.');
  }
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function rows(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.filter(isObject) : [];
}

function providerId(value: unknown): string | null {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value) ? value : null;
}

function credits(value: unknown, role: string): string[] {
  return [...new Set(rows(value).flatMap((credit) => {
    if (!isObject(credit.role) || text(credit.role.name).toLowerCase() !== role ||
        !isObject(credit.person)) return [];
    const name = text(credit.person.name);
    return name ? [name] : [];
  }))];
}

function runtimeMinutes(duration: unknown): number | null {
  const parts = text(duration).match(/^(\d{1,4}):([0-5]\d):([0-5]\d)(?:\.\d+)?$/);
  if (!parts) return null;
  const seconds = Number(parts[1]) * 3600 + Number(parts[2]) * 60 + Number(parts[3]);
  return seconds > 0 ? Math.max(1, Math.round(seconds / 60)) : null;
}

function audibleId(value: unknown): string | null {
  for (const link of rows(value)) {
    if (!isObject(link.category)) continue;
    const asin = text(link.itemId).toUpperCase();
    const category = text(link.category.title).toLowerCase();
    const host = URL.parse(text(link.category.url))?.hostname;
    const isUsAudible = /^(?:audible(?:\s*(?:us|asin|\(us\)|\.com))?|asin)$/.test(category) &&
      (!host || host === 'audible.com' || host === 'www.audible.com');
    if (isUsAudible && /^[A-Z0-9]{10}$/.test(asin)) return asin;
  }
  return null;
}

function candidates(
  work: Record<string, unknown>,
  detail: Record<string, unknown>
): DiscoveryCandidate[] {
  const workId = providerId(work.id);
  const title = text(detail.title) || text(work.title);
  const authors = credits(work.people, 'author');
  if (!workId || detail.id !== workId || !title || !authors.length) return [];

  return rows(detail.releases).slice(0, maxReleasesPerWork).flatMap((release) => {
    const recordingId = providerId(release.id);
    const recordingTitle = text(release.title);
    const minutes = runtimeMinutes(release.duration);
    const narrators = credits(release.people, 'narrator');
    const asin = audibleId(release.external);
    if (!recordingId || !recordingTitle || !(minutes || narrators.length || asin)) return [];

    const id = `audiobookdb::${recordingId}`;
    const publisher = text(rows(release.publishers)[0]?.name) || null;
    const disambiguation = text(release.disambiguation);
    const edition: Edition = {
      id,
      sources: [{ provider: 'audiobookdb', workId, recordingId }],
      asins: asin ? [asin] : [],
      primaryAsin: asin ?? id,
      title: recordingTitle,
      narrators,
      isGraphicAudio: /graphic\s*audio|dramatiz/i.test(`${recordingTitle} ${disambiguation} ${publisher ?? ''}`),
      isUnabridged: /\bunabridged\b/i.test(disambiguation),
      abridgmentKnown: /\b(?:un)?abridged\b/i.test(disambiguation),
      isUsaRegion: Boolean(asin),
      releaseDate: text(release.releaseDate) || null,
      minutes,
      partCount: 1,
      coverUrl: null,
      publisher,
      libraryItemId: null,
    };
    return [{
      language: isObject(release.language) ? text(release.language.name) : null,
      book: {
        id: `audiobookdb::${workId}`,
        title,
        subtitle: text(detail.subtitle) || text(work.subtitle) || null,
        authors,
        series: rows(work.seriesWithId).flatMap((entry) => {
          const name = text(entry.title);
          return name ? [{ title: name, seq: text(entry.ordinal) || null }] : [];
        }),
        summary: null,
        coverUrl: null,
        publisher,
        inLibrary: false,
        libraryItemId: null,
        defaultEdition: edition,
        editions: [edition],
      },
    }];
  });
}

export class AudiobookDbClient {
  readonly provider = 'audiobookdb';
  private readonly pending = new Map<string, Promise<DiscoveryCandidate[]>>();
  private retryAt = 0;

  constructor(
    private readonly settings: () => Readonly<Record<string, string>>,
    private readonly version: string,
  ) {}

  async search(query: string): Promise<DiscoveryCandidate[]> {
    const settings = this.settings();
    const { audiobookDbApiKey, audiobookDbAgreementConfirmed, audiobookDbContact } = settings;
    if (audiobookDbAgreementConfirmed !== 'true' || !audiobookDbApiKey ||
        !audiobookDbContact || query.length < 3 || query.length > 256 || Date.now() < this.retryAt) return [];
    const current = this.pending.get(query);
    if (current) return current;
    if (this.pending.size >= maxConcurrentSearches) return [];

    const signal = AbortSignal.timeout(searchTimeoutMs);
    const headers = {
      'X-API-Key': audiobookDbApiKey,
      'User-Agent': `AudioStream/${this.version} (${audiobookDbContact})`,
      Accept: 'application/json',
    };
    const pending = this.load(query, headers, signal).then((results) => {
      const active = this.settings();
      return active.audiobookDbApiKey === settings.audiobookDbApiKey &&
        active.audiobookDbAgreementConfirmed === settings.audiobookDbAgreementConfirmed &&
        active.audiobookDbContact === settings.audiobookDbContact ? results : [];
    }).finally(() => this.pending.delete(query));
    this.pending.set(query, pending);
    return pending;
  }

  private async request(path: string, init: RequestInit): Promise<unknown> {
    if (Date.now() < this.retryAt) return null;
    const response = await fetch(`${apiBase}${path}`, { ...init, redirect: 'error' });
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 429) {
        const value = response.headers.get('Retry-After');
        const retryAt = value && /^\d+$/.test(value)
          ? Date.now() + Number(value) * 1000
          : Date.parse(value ?? '');
        this.retryAt = Math.max(this.retryAt, Number.isFinite(retryAt) ? retryAt : Date.now() + 60_000);
      }
      return null;
    }
    return response.json();
  }

  private async load(query: string, headers: Record<string, string>, signal: AbortSignal) {
    const hits = rows(await this.request('/search', {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        q: query,
        type: 'books',
        includeFields: ['id', 'title', 'subtitle', 'people', 'releaseCount', 'seriesWithId'],
      }),
      signal,
    }));
    const works = new Map<string, Record<string, unknown>>();
    for (const hit of hits) {
      const id = providerId(hit.id);
      if (id && hit.releaseCount !== 0 && credits(hit.people, 'author').length) works.set(id, hit);
      if (works.size >= maxWorkLookups) break;
    }
    return (await Promise.all([...works].map(async ([id, work]) => {
      const detail = await this.request(`/books/${id}?include=releasesExternal`, { headers, signal }).catch(() => null);
      return isObject(detail) ? candidates(work, detail) : [];
    }))).flat();
  }
}
