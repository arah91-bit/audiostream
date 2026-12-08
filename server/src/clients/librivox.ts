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
  const count = nonnegativeInteger(project.num_sections);
  // Some feeds report the last zero-based section number. Accept this only
  // when the sequence is complete and the individual runtimes reconcile.
  const zeroBased = sections.length === count + 1 &&
    sections.map(row => nonnegativeInteger(row.section_number)).sort((a, b) => a - b).every((n, i) => n === i) &&
    sections.every(row => nonnegativeInteger(row.playtime) > 0) &&
    sections.reduce((sum, row) => sum + Number(row.playtime), 0) === seconds;
  if (!/^\d{1,16}$/.test(recordingId) || !title || !authors.length ||
      !catalog || catalog.protocol !== 'https:' || catalog.hostname !== 'librivox.org' ||
      seconds <= 0 || (sections.length !== count && !zeroBased) || !sections.length) return null;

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

const workKey = (value: string) => value.normalize('NFKD').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
const sectionTitle = (row: Record<string, unknown>) => text(row.title).replace(/^\d+\s*[-.:]\s*/, '');
const chapterKey = (value: string) => workKey(value.replace(/^chap(?:ter)?\.?\s+/i, 'chapter '));

export function matchLibrivoxWork(books: Record<string, unknown>[], requested: DiscoveryCandidate, chapters: string[]): LibrivoxProject | null {
  const { book, language } = requested;
  const title = workKey(book.title);
  const authorKey = (names: string[]) => names.map(name => workKey(name.replace(/^(sir|dame)\s+/i, ''))).sort().join('|');
  const collection = book.subtitle?.split(';').map(part => part.trim().replace(/^and\s+/i, '')) ?? [];
  const ordered = collection.length > 1 && collection.length === chapters.length &&
    collection.every((part, i) => workKey(part) === workKey(chapters[i])) ? chapters : [book.title];
  const tracks = new Map<string, { section: LibrivoxProject['sections'][number]; readers: string[]; seconds: number }>();
  for (const raw of books) {
    const project = parseProject(raw);
    if (!project || authorKey(project.candidate.book.authors) !== authorKey(book.authors) ||
        workKey(project.candidate.language ?? '') !== workKey(language ?? 'English')) continue;
    const source = rows(raw.sections);
    const alias = chapters[0]?.split(',')[0] ?? '';
    const numbered = chapters.slice(1);
    const sourceTitle = workKey(project.candidate.book.title);
    if ((ordered.length === 1 && sourceTitle === title) || (workKey(alias).includes(title) && sourceTitle === workKey(alias) &&
        numbered.length > 1 && numbered.every(ch => /^chapter (?:[ivxlcdm]+|\d+)$/i.test(ch)) &&
        numbered.every(ch => source.some(row => chapterKey(sectionTitle(row)) === chapterKey(ch))))) return project;
    for (const row of source) {
      const key = workKey(sectionTitle(row));
      if (tracks.has(key) || !ordered.some(name => workKey(name) === key)) continue;
      const section = project.sections.find(s => s.id === Number(row.id));
      if (section && Number(row.playtime) > 0) tracks.set(key, { section, seconds: Number(row.playtime),
        readers: rows(row.readers).map(r => text(r.display_name)).filter(Boolean) });
    }
  }
  const found = ordered.map(name => tracks.get(workKey(name)));
  if (!found.every(track => track !== undefined)) return null;
  const edition = { ...book.defaultEdition, title: book.title, narrators: [...new Set(found.flatMap(t => t.readers))],
    minutes: Math.round(found.reduce((sum, t) => sum + t.seconds, 0) / 60) };
  return { sections: found.map(t => t.section), candidate: { ...requested, book: { ...book, defaultEdition: edition } } };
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

  private readonly authors = new TtlCache<Record<string, unknown>[]>(30 * 60_000);

  async findWork(candidate: DiscoveryCandidate, chapters: string[], signal: AbortSignal) {
    const surname = candidate.book.authors[0]?.trim().split(/\s+/).pop();
    if (!surname || !this.enabled()) return null;
    const books = await this.authors.getOrLoad(surname, async () => {
      while (this.pending || Date.now() < this.retryAt) await delay(250, undefined, { signal });
      return this.load({ author: surname, limit: '50' }, signal);
    });
    return matchLibrivoxWork(books, candidate, chapters);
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
