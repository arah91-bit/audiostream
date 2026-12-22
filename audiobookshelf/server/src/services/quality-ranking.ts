import { narrationLanguage } from './narration-language.js';
import { rankedAudioFormats } from '@audiostream/shared';
import type { CatalogBook, Edition, QualityProfile, QualityRuleId } from '@audiostream/shared';

export interface RecordingQuality {
  language?: string | null;
  narrators?: string[];
  releaseLabel?: string;
  title?: string;
  isUnabridged?: boolean;
  isGraphicAudio?: boolean;
  releaseDate?: string | null;
  bitrateKbps?: number | null;
  audioFormat?: string | null;
}

const scores: Record<QualityRuleId, (recording: RecordingQuality) => number> = {
  graphicAudio: (recording) => Number(recording.isGraphicAudio === true),
  newest: (recording) => {
    const date = Date.parse(recording.releaseDate ?? '');
    return Number.isFinite(date) ? date : Number.MIN_SAFE_INTEGER;
  },
  bitrate: (recording) => {
    const bitrate = recording.bitrateKbps ?? 0;
    return Number.isFinite(bitrate) ? Math.max(0, bitrate) : 0;
  },
  m4b: (recording) => Number(recording.audioFormat?.trim().toLowerCase().replace(/^\./, '') === 'm4b'),
};

export function compareQuality(a: RecordingQuality, b: RecordingQuality, profile: QualityProfile): number {
  if (profile.languageRanks) {
    const decision = (q:RecordingQuality) => narrationLanguage(profile,q.title ?? q.releaseLabel ?? '',q.language);
    const left = decision(a), right = decision(b);
    const order = Number(right.eligible)-Number(left.eligible) || left.rank-right.rank;
    if (order) return order;
  }
  const normalize = (value: string) => value.toLowerCase().replace(/[^\p{L}\p{N}]+/gu,' ').trim();
  const mentions = (q: RecordingQuality, value: string) => (' '+normalize(q.releaseLabel ?? '')+' ').includes(' '+normalize(value)+' ');
  const language = profile.preferredLanguage?.trim();
  if (language) {
    const names = [language];
    if (/^[a-z]{2,3}(-[a-z]{2})?$/i.test(language)) {
      names.push(language.split('-')[0], new Intl.DisplayNames(['en'],{type:'language'}).of(language.split('-')[0]) ?? language);
    }
    const matches = (q: RecordingQuality) => names.some(name => normalize(q.language ?? '') === normalize(name) || mentions(q,name));
    const difference = Number(matches(b)) - Number(matches(a));
    if (difference) return difference;
  }
  const narrator = profile.preferredNarrator?.trim();
  if (narrator) {
    const matches = (q: RecordingQuality) => q.narrators?.some(n => normalize(n) === normalize(narrator)) || mentions(q,narrator);
    const difference = Number(matches(b)) - Number(matches(a));
    if (difference) return difference;
  }
  if (profile.productionPreference && profile.productionPreference !== 'either') {
    const desired = profile.productionPreference === 'dramatized';
    const difference = Number(b.isGraphicAudio === desired) - Number(a.isGraphicAudio === desired);
    if (difference) return difference;
  }
  if (profile.preferredBitrateKbps) {
    const meets = (q: RecordingQuality) => (q.bitrateKbps ?? 0) >= profile.preferredBitrateKbps!;
    const difference = Number(meets(b)) - Number(meets(a));
    if (difference) return difference;
  }
  if (profile.preferUnabridged && Boolean(a.isUnabridged) !== Boolean(b.isUnabridged)) {
    return a.isUnabridged ? -1 : 1;
  }
  if (profile.formatPriorities) {
    const priority = (recording: RecordingQuality) => {
      const label = recording.audioFormat?.toLowerCase().trim().replace(/^\./, '');
      const format = rankedAudioFormats.find(value => value === label) ?? 'unknown';
      return profile.formatPriorities?.[format] ?? 25;
    };
    const difference = priority(a) - priority(b);
    if (difference) return difference;
  }
  for (const rule of profile.rules) {
    if (!rule.enabled) continue;
    const difference = scores[rule.id](b) - scores[rule.id](a);
    if (difference) return difference;
  }
  return 0;
}


/** Rank published release labels only after the recording match is established. */
export function labeledReleaseQuality(title: string): RecordingQuality {
  const bitrate = /\b(\d{2,4})\s*(?:kbps|kbit(?:\/s)?)\b/i.exec(title);
  const format = /\b(m4b|mp3|m4a|flac|aac|opus|ogg|wav)\b/i.exec(title);
  return { language:/\b(English|Spanish|French|German|Chinese|Mandarin|Japanese|Italian|Dutch|Russian|Portuguese|Swedish|Polish)\b/i.exec(title)?.[1], releaseLabel:title, isGraphicAudio: /\b(graphic\s*audio|dramatized|full[ -]cast)\b/i.test(title) ? true : /\bstandard narration\b/i.test(title) ? false : undefined, isUnabridged: /\bunabridged\b/i.test(title), bitrateKbps: bitrate ? Number(bitrate[1]) : null, audioFormat: format?.[1] };
}

export function releaseLanguageAllowed(profile: QualityProfile | undefined, release: string, title: string, spoken?: string | null) {
  if (!profile?.languageRanks) return true;
  const metadata = release.toLowerCase().replace(title.toLowerCase(),'');
  // The tracker's structured language field takes precedence over words in credits.
  const tagged = /\[([a-z]{2,3})\s*\/\s*(?:mp3|m4b|flac)\]/i.exec(metadata)?.[1];
  const language = tagged ? new Intl.DisplayNames(['en'], { type: 'language', fallback: 'none' }).of(tagged) :
    labeledReleaseQuality(metadata).language ?? spoken;
  return narrationLanguage(profile,title,language).eligible;
}

export function missingEditionPart(edition: Edition): string | null {
  if (edition.libraryItemId || edition.partCount < 2) return null;
  const numbers = new Set(Array.isArray(edition.partNumbers) ? edition.partNumbers : edition.asins.map((_, index) => index + 1));
  const lastPartToCheck = Math.min(edition.partCount, numbers.size + 1);
  for (let part = 1; part <= lastPartToCheck; part++) {
    if (!numbers.has(part)) return `This audiobook is missing Part ${part} of ${edition.partCount}.`;
  }
  return null;
}

export function rankBookEditions(book: CatalogBook, profile: QualityProfile): CatalogBook {
  if (!book.editions.length) return book;
  const allowed = (edition: Edition) => Boolean(edition.libraryItemId) ||
    narrationLanguage(profile,edition.title,edition.language).eligible;
  const editions = [...book.editions].sort((a, b) =>
    Number(allowed(b)) - Number(allowed(a)) ||
    Number(Boolean(missingEditionPart(a))) - Number(Boolean(missingEditionPart(b))) ||
    (profile.preferInstantPlayback ? Number(Boolean(b.libraryItemId)) - Number(Boolean(a.libraryItemId)) : 0) ||
    compareQuality(a, b, profile) ||
    (a.id ?? a.primaryAsin).localeCompare(b.id ?? b.primaryAsin));
  const defaultEdition = editions[0];
  const libraryItemId = defaultEdition.libraryItemId;
  return {
    ...book,
    defaultEdition,
    editions,
    libraryItemId,
    progress: libraryItemId === book.libraryItemId ? book.progress : null,
  };
}
