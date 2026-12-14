import type { Edition, PlaybackSession } from '@audiostream/shared';
import {
  connectionUrlSetting,
  type ConfigurationSetting,
} from '../lib/installation-configuration.js';
import { isObject } from '../lib/installation-documents.js';
import { TtlCache } from '../lib/pagination.js';
import { discoveryDisplayTitle, type DiscoveryCandidate } from '../services/discovery-grouping.js';
import { catalogBookId } from '../services/grouping.js';

const defaultUrl = 'https://api.audnex.us';
const region = 'us';
const maxResults = 10;

export const audnexusSettings: ConfigurationSetting[] = [
  connectionUrlSetting('audnexusUrl', defaultUrl),
  {
    name: 'audnexusEnabled',
    defaultValue: 'false',
    parse(value) {
      if (value === 'true' || value === 'false') return value;
      throw new Error('Select whether Audnexus search is enabled.');
    },
  },
];

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function names(value: unknown): string[] {
  return Array.isArray(value)
    ? [...new Set(value.filter(isObject).map((person) => text(person.name)).filter(Boolean))]
    : [];
}

function toCandidate(raw: Record<string, unknown>): DiscoveryCandidate | null {
  const asin = text(raw.asin).toUpperCase();
  const sourceTitle = text(raw.title);
  const authors = names(raw.authors);
  const minutes = raw.runtimeLengthMin;
  const narrators = names(raw.narrators);
  if (!/^[A-Z0-9]{10}$/.test(asin) || raw.region !== region || !sourceTitle || !authors.length ||
      !narrators.length || typeof minutes !== 'number' || !Number.isSafeInteger(minutes) || minutes <= 0) {
    return null;
  }

  const subtitle = text(raw.subtitle) || null;
  const title = discoveryDisplayTitle(sourceTitle, subtitle);
  const publisher = text(raw.publisherName) || null;
  const image = URL.parse(text(raw.image));
  const coverUrl = image?.protocol === 'https:' && !image.username && !image.password ? image.href : null;
  const format = text(raw.formatType).toLowerCase();
  const releaseDate = text(raw.releaseDate).slice(0, 10);
  const recordingId = `${region}::${asin}`;
  const edition: Edition = {
    id: `audnexus::${recordingId}`,
    sources: [{ provider: 'audnexus', recordingId }],
    asins: [asin],
    primaryAsin: asin,
    title: sourceTitle,
    narrators,
    isGraphicAudio: /\bgraphic\s*audio\b/i.test(publisher ?? ''),
    isUnabridged: format === 'unabridged',
    abridgmentKnown: format === 'abridged' || format === 'unabridged',
    isUsaRegion: true,
    releaseDate: /^\d{4}-\d{2}-\d{2}$/.test(releaseDate) ? releaseDate : null,
    minutes,
    partCount: 1,
    coverUrl,
    publisher,
    libraryItemId: null,
  };

  return {
    sourceTitle,
    language: text(raw.language),
    book: {
      id: catalogBookId(title, authors[0]),
      title,
      subtitle,
      authors,
      series: [raw.seriesPrimary, raw.seriesSecondary].flatMap((series) => {
        if (!isObject(series)) return [];
        const name = text(series.name);
        return name ? [{ title: name, seq: text(series.position) || null }] : [];
      }),
      summary: text(raw.description) || null,
      coverUrl,
      publisher,
      inLibrary: false,
      libraryItemId: null,
      defaultEdition: edition,
      editions: [edition],
    },
  };
}

export class AudnexusClient {
  readonly provider = 'audnexus';
  private readonly cache = new TtlCache<DiscoveryCandidate[]>();

  constructor(private readonly settings: () => Readonly<Record<string, string>>) {}

  async search(query: string): Promise<DiscoveryCandidate[]> {
    const title = query.trim();
    const { audnexusEnabled, audnexusUrl } = this.settings();
    if (audnexusEnabled !== 'true' || title.length < 3 || title.length > 256) return [];

    const url = new URL(`${audnexusUrl}/books/search`);
    url.search = new URLSearchParams({ q: title, region }).toString();
    const results = await this.cache.getOrLoad(url.href, async () => {
      const response = await fetch(url, {
        headers: { Accept: 'application/json' },
        redirect: 'error',
        signal: AbortSignal.timeout(4000),
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error(`Audnexus search failed with HTTP ${response.status}`);
      }
      const payload: unknown = await response.json();
      if (!Array.isArray(payload)) throw new Error('Audnexus search returned an invalid result.');
      return payload.slice(0, maxResults).filter(isObject).flatMap((raw) => {
        const candidate = toCandidate(raw);
        return candidate ? [candidate] : [];
      });
    });
    const current = this.settings();
    return current.audnexusEnabled === 'true' && current.audnexusUrl === audnexusUrl ? results : [];
  }
}

function isNumberedChapter(title: unknown): boolean {
  const label = text(title);
  return !label || /^(?:(?:chapter|part|track)\s+)?\d+[.)]?$/i.test(label);
}

async function findChapterEdition(title: string, author: string, duration: number, signal: AbortSignal) {
  const clean = (name: string) => name.replace(/\s*\(unabridged\)\s*$/i, '').trim().toLowerCase();
  const url = new URL('https://api.audible.com/1.0/catalog/products');
  url.search = new URLSearchParams({ title: clean(title), author, num_results: '10',
    response_groups: 'contributors,product_desc,product_attrs' }).toString();
  const response = await fetch(url, { signal, redirect: 'error' });
  if (!response.ok) { await response.body?.cancel(); return null; }
  const data = await response.json();
  const matches = Array.isArray(data.products) && data.products.filter((book: Record<string, unknown>) =>
    clean(text(book.title)) === clean(title) && typeof book.runtime_length_min === 'number' &&
    Math.abs(book.runtime_length_min * 60 - duration) < 90 && Array.isArray(book.authors) &&
    book.authors.some(person => clean(text(person?.name)) === clean(author)));
  return matches.length === 1 ? text(matches[0].asin) : null;
}

/** Fill placeholder titles only when the catalog and library describe the same chapter sequence. */
export async function fillChapterTitles(
  settings: Readonly<Record<string, string>> | undefined,
  asin: string | null,
  chapters: PlaybackSession['chapters'],
  title = '', author = '',
): Promise<PlaybackSession['chapters']> {
  if (settings?.audnexusEnabled !== 'true' ||
    !chapters.some(({ title }) => isNumberedChapter(title))) return chapters;

  try {
    const signal = AbortSignal.timeout(3500);
    const duration = chapters.at(-1)!.end;
    if (!asin && title && author) asin = await findChapterEdition(title, author, duration, signal);
    if (!asin || !/^[A-Z0-9]{10}$/.test(asin)) return chapters;
    const url = new URL(`${settings.audnexusUrl.replace(/\/$/, '')}/books/${asin}/chapters`);
    url.searchParams.set('region', region);
    const response = await fetch(url, { redirect: 'error', signal });
    if (!response.ok) {
      await response.body?.cancel();
      return chapters;
    }
    const catalog: unknown = await response.json();
    if (!isObject(catalog) || catalog.asin !== asin || catalog.isAccurate !== true || !Array.isArray(catalog.chapters)) return chapters;

    if (catalog.chapters.length !== chapters.length) {
      if (catalog.chapters.length < 3 || catalog.chapters.length > chapters.length ||
        typeof catalog.runtimeLengthMs !== 'number' || Math.abs(duration - catalog.runtimeLengthMs / 1000) > 15) return chapters;
      const starts = new Map<number, string>();
      let previous = -1;
      for (const entry of catalog.chapters) {
        if (!entry || typeof entry.startOffsetMs !== 'number') return chapters;
        const matches = chapters.flatMap((ch, i) => Math.abs(ch.start - entry.startOffsetMs / 1000) <= 8 ? [i] : []);
        if (matches.length !== 1 || matches[0] <= previous) return chapters;
        previous = matches[0];
        starts.set(previous, text(entry.title));
      }
      if (!starts.has(0)) return chapters;
      let name = '';
      return chapters.map((ch, index) => {
        const first = starts.has(index);
        if (first) name = starts.get(index)!;
        return isNumberedChapter(ch.title) && !isNumberedChapter(name)
          ? { ...ch, title: first ? name : name + ' (continued)' } : ch;
      });
    }

    const titles = catalog.chapters.map((entry, index) => {
      const { start, end } = chapters[index];
      if (!isObject(entry) || typeof entry.startOffsetMs !== 'number' ||
        typeof entry.lengthMs !== 'number' || entry.lengthMs <= 0 ||
        !(Math.abs(start - entry.startOffsetMs / 1000) <= 2 &&
          Math.abs(end - (entry.startOffsetMs + entry.lengthMs) / 1000) <= 2)) return null;
      return text(entry.title);
    });
    if (titles.includes(null)) return chapters;

    return chapters.map((chapter, index) => {
      const title = titles[index];
      return title && isNumberedChapter(chapter.title) && !isNumberedChapter(title)
        ? { ...chapter, title }
        : chapter;
    });
  } catch {
    return chapters;
  }
}

/** Some complete releases combine the final chapter with a shorter end-credit sequence. */
export async function matchesThroughFinalChapter(settings: Readonly<Record<string, string>>, asin: string,
  seconds: number, chapters: ReadonlyArray<{ start: number; end: number }>, signal: AbortSignal): Promise<boolean> {
  if (settings.audnexusEnabled !== 'true' || !/^[A-Z0-9]{10}$/.test(asin) || chapters.length < 3) return false;
  const url = new URL(settings.audnexusUrl.replace(/\/$/, '') + '/books/' + asin + '/chapters');
  url.searchParams.set('region', region);
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(4000)]) });
  if (!response.ok) { await response.body?.cancel(); return false; }
  const data = await response.json();
  if (data.asin !== asin || data.isAccurate !== true || !Array.isArray(data.chapters) ||
      !Number.isFinite(data.runtimeLengthMs)) return false;
  const mergedIntro = data.chapters.length === chapters.length + 2 &&
    /^opening credits$/i.test(data.chapters[0]?.title ?? '');
  if (!mergedIntro && data.chapters.length !== chapters.length + 1) return false;
  const credits = data.chapters.at(-1);
  // Disc and digital editions can differ by a longer passage in one chapter.
  // Require both credit boundaries and a matching duration for every other chapter.
  if (mergedIntro && chapters.length >= 10 && /^(?:end|closing) credits$/i.test(credits?.title ?? '') &&
      seconds > data.runtimeLengthMs / 1000 && seconds <= data.runtimeLengthMs / 1000 * 1.01) {
    let longer = 0;
    const complete = chapters.every(({ start, end }, index) => {
      const expected = data.chapters[index + 1];
      const first = index === 0 ? 0 : expected.startOffsetMs;
      const last = index === chapters.length - 1 ? data.runtimeLengthMs : expected.startOffsetMs + expected.lengthMs;
      const delta = (end - start) - (last - first) / 1000;
      if (delta > 15) longer++;
      return Number.isFinite(delta) && last > first && delta >= -15 && delta <= 300 &&
        Math.abs(start - (index ? chapters[index - 1].end : 0)) <= 1;
    });
    if (complete && longer === 1 && Math.abs(chapters.at(-1)!.end - seconds) <= 1) return true;
  }
  if (!credits || !/^(?:end|closing) credits$/i.test(credits.title) || !Number.isFinite(credits.startOffsetMs) ||
      seconds * 1000 < credits.startOffsetMs || seconds * 1000 > data.runtimeLengthMs) return false;
  return chapters.every((chapter, index) => {
    const expected = data.chapters[index + (mergedIntro ? 1 : 0)];
    return expected && Number.isFinite(expected.startOffsetMs) && Number.isFinite(expected.lengthMs) && expected.lengthMs > 0 &&
      Math.abs(chapter.start - (mergedIntro && index === 0 ? 0 : expected.startOffsetMs / 1000)) <= 15 &&
      (index === chapters.length - 1 ? Math.abs(chapter.end - seconds) <= 1 :
        Math.abs(chapter.end - (expected.startOffsetMs + expected.lengthMs) / 1000) <= 15);
  });
}
