import type { Edition } from '@audiostream/shared';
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
