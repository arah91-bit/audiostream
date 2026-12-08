import { setTimeout as delay } from 'node:timers/promises';
import type { Edition } from '@audiostream/shared';
import type { ConfigurationSetting } from '../lib/installation-configuration.js';
import { isObject } from '../lib/installation-documents.js';
import { TtlCache } from '../lib/pagination.js';
import type { DiscoveryCandidate } from '../services/discovery-grouping.js';
import { catalogBookId } from '../services/grouping.js';

const endpoint = 'https://librivox.org/api/feed/audiobooks';
const maxProjects = 12;
const requestGapMs = 3000;
const requestTimeoutMs = 10_000;
const coolingDown = Symbol('LibriVox request spacing');

export const librivoxSetting: ConfigurationSetting = {
  name: 'librivoxEnabled',
  defaultValue: 'false',
  parse(value) {
    if (value === 'true' || value === 'false') return value;
    throw new Error('Select whether LibriVox search is enabled.');
  },
};

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function rows(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.filter(isObject) : [];
}

function nonnegativeInteger(value: unknown): number {
  return (typeof value === 'number' || /^\d+$/.test(text(value))) &&
    Number.isSafeInteger(Number(value)) && Number(value) >= 0 ? Number(value) : -1;
}

export interface LibrivoxProject {
  candidate: DiscoveryCandidate;
  sections: { id: number; number: number; url: string }[];
}

function parseProject(project: Record<string, unknown>): LibrivoxProject | null {
  const recordingId = text(project.id);
  const recordingTitle = text(project.title);
  const title = recordingTitle.replace(/\s+\(version\s+\d+(?:,\s*dramatic reading)?\)$/i, '');
  const language = text(project.language);
  const catalog = URL.parse(text(project.url_librivox));
  const authors = rows(project.authors).map((author) =>
    [text(author.first_name), text(author.last_name)].filter(Boolean).join(' ')).filter(Boolean);
  const seconds = nonnegativeInteger(project.totaltimesecs);
  const sections = rows(project.sections);
  if (!/^\d{1,16}$/.test(recordingId) || !title || !authors.length ||
      !catalog || catalog.protocol !== 'https:' || catalog.hostname !== 'librivox.org' ||
      seconds <= 0 || sections.length !== nonnegativeInteger(project.num_sections) || !sections.length) return null;

  const sectionIds = new Set<number>();
  const sectionNumbers = new Set<number>();
  const orderedSections: LibrivoxProject['sections'] = [];
  for (const section of sections) {
    const id = nonnegativeInteger(section.id);
    const number = nonnegativeInteger(section.section_number);
    const audio = URL.parse(text(section.listen_url));
    if (id <= 0 || number < 0 || sectionIds.has(id) || sectionNumbers.has(number) ||
        !audio || !['https:', 'http:'].includes(audio.protocol) ||
        !/\.mp3$/i.test(audio.pathname)) return null;
    orderedSections.push({ id, number, url: audio.href });
    sectionIds.add(id);
    sectionNumbers.add(number);
  }
  const narrators = [...new Set(sections.flatMap((section) =>
    rows(section.readers).map((reader) => text(reader.display_name)).filter(Boolean)))];

  const id = `librivox::${recordingId}`;
  const edition: Edition = {
    id,
    sources: [{ provider: 'librivox', recordingId }],
    asins: [],
    primaryAsin: id,
    title: recordingTitle,
    narrators,
    isGraphicAudio: false,
    isUnabridged: false,
    abridgmentKnown: false,
    isUsaRegion: false,
    releaseDate: null,
    minutes: Math.max(1, Math.round(seconds / 60)),
    partCount: 1,
    coverUrl: null,
    publisher: 'LibriVox',
    libraryItemId: null,
  };
  const candidate: DiscoveryCandidate = {
    language,
    sourceTitle: recordingTitle,
    book: {
      id: catalogBookId(title, authors.join(' & ')),
      title,
      subtitle: null,
      authors,
      series: [],
      summary: null,
      coverUrl: null,
      publisher: 'LibriVox',
      inLibrary: false,
      libraryItemId: null,
      defaultEdition: edition,
      editions: [edition],
    },
  };
  return { sections: orderedSections.sort((a, b) => a.number - b.number), candidate };
}

export class LibrivoxClient {
  readonly provider = 'librivox';
  private readonly cache = new TtlCache<DiscoveryCandidate[]>();
  private readonly projects = new TtlCache<LibrivoxProject>(30 * 60_000);
  private pending = false;
  private retryAt = 0;

  constructor(private readonly enabled: () => boolean) {}

  async search(query: string): Promise<DiscoveryCandidate[]> {
    const title = query.trim();
    if (!this.enabled() || title.length < 3 || title.length > 256) return [];
    try {
      const results = await this.cache.getOrLoad(title.toLowerCase(), async () => {
        const books = await this.load({ title: `^${title}`, limit: String(maxProjects) });
        return books.slice(0, maxProjects).flatMap((raw) => {
          const project = parseProject(raw);
          if (!project) return [];
          return [project.candidate];
        });
      });
      return this.enabled() ? results : [];
    } catch (error) {
      if (error === coolingDown) return [];
      throw error;
    }
  }

  async getProject(id: string, signal: AbortSignal): Promise<LibrivoxProject> {
    return this.projects.getOrLoad(id, async () => {
      while (this.pending || Date.now() < this.retryAt) {
        await delay(Math.min(3000, Math.max(100, this.retryAt - Date.now())), undefined, { signal });
      }
      signal.throwIfAborted();
      const raw = (await this.load({ id }, signal)).find((project) => text(project.id) === id);
      const project = raw && parseProject(raw);
      if (!project) throw new Error('LibriVox did not provide the selected recording and all its sections.');
      return project;
    });
  }

  private async load(params: Record<string, string>, signal?: AbortSignal): Promise<Record<string, unknown>[]> {
    if (this.pending || Date.now() < this.retryAt) throw coolingDown;
    this.pending = true;

    const url = new URL(endpoint);
    url.search = new URLSearchParams({ ...params, format: 'json', extended: '1' }).toString();
    try {
      const response = await fetch(url, {
        headers: { Accept: 'application/json' },
        redirect: 'error',
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(requestTimeoutMs)]) : AbortSignal.timeout(requestTimeoutMs),
      });
      if (!response.ok) {
        await response.body?.cancel();
        if (response.status === 429) {
          const value = response.headers.get('Retry-After') ?? '';
          const retryAt = /^\d+$/.test(value) ? Date.now() + Number(value) * 1000 : Date.parse(value);
          this.retryAt = Number.isFinite(retryAt) ? retryAt : Date.now() + 60_000;
        }
        throw new Error(`LibriVox search failed with HTTP ${response.status}`);
      }
      const payload: unknown = await response.json();
      return isObject(payload) ? rows(payload.books) : [];
    } finally {
      this.pending = false;
      this.retryAt = Math.max(this.retryAt, Date.now() + requestGapMs);
    }
  }
}
