import { rankedAudioFormats } from '@audiostream/shared';
import type { CatalogBook, Edition, QualityProfile, QualityRuleId } from '@audiostream/shared';

export interface RecordingQuality {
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
  return { isUnabridged: /\bunabridged\b/i.test(title), bitrateKbps: bitrate ? Number(bitrate[1]) : null, audioFormat: format?.[1] };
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
  const editions = [...book.editions].sort((a, b) =>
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
