import type { DiscoveryCandidate } from './discovery-grouping.js';

const partialRelease = /\b(?:part|pt|disc|cd)\s*(?:\d+|[ivxlcdm]+)\b|\b(?:sampler|excerpt|preview|omnibus|anthology|collection|box set|boxed set)\b/i;
const additionalVolume = /\b(?:volume|vol|book)s?\s+(?:\d+|[ivxlcdm]+)\b/i;
const languages = /\b(?:english|german|french|italian|spanish|japanese|dutch|russian|mandarin|portuguese|polish|swedish)\b/g;

export interface LocalRecording {
  minutes: number;
  year: string;
  abridged: boolean | null;
  graphicAudio: boolean;
  metadata: {
    title: string;
    authors: string[];
    narrators: string[];
    language: string | null;
    asin?: string;
  };
}

function words(value: string): string {
  return value.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

export function verifiedLocalRecording(candidate: DiscoveryCandidate): LocalRecording | null {
  const { book } = candidate;
  const edition = book.defaultEdition;
  const title = edition.title.trim();
  if (!title || title.length > 500 || !book.authors.length || book.authors.some(name => !words(name)) ||
      edition.narrators.some((name) => !words(name)) ||
      edition.partCount !== 1 || !edition.minutes || !Number.isFinite(edition.minutes)) return null;
  const language = candidate.language?.trim().toLowerCase() || null;
  const langCode = language?.match(/^[a-z]{2,3}(?=-|$)/)?.[0];
  const languageName = langCode && new Intl.DisplayNames(['en'], { type: 'language', fallback: 'none' }).of(langCode);
  return {
    minutes: edition.minutes,
    year: /^\d{4}/.exec(edition.releaseDate ?? '')?.[0] ?? '',
    abridged: edition.abridgmentKnown || edition.isUnabridged ? !edition.isUnabridged : null,
    graphicAudio: edition.isGraphicAudio,
    metadata: {
      title, authors: book.authors, narrators: edition.narrators,
      language: languageName || language,
      ...(edition.asins.length === 1 && { asin: edition.asins[0] }),
    },
  };
}

export function matchesLocalRelease(releaseTitle: string, recording: LocalRecording): boolean {
  const { metadata, year, abridged, graphicAudio } = recording;
  const title = words(metadata.title);
  const author = words(metadata.authors[0]);
  if (!metadata.narrators.length) return false;
  const narrators = metadata.narrators.map(words).join(' ');
  const name = words(releaseTitle);
  const fields = releaseTitle.split(/\s+[-–—|]\s+|[()[\]]/).map(words)
    .map((field) => field.replace(/\s+(?:m4b|m4a|mp3|flac)$/, '')).filter(Boolean);
  const reader = /(?:^| )(?:"?(?:narrated|read) by|gelesen von|gesprochen von|lu par|letto da|narrado por) /;
  const titleAuthor = fields.some((field) => {
    const credit = field.split(reader)[0].trim();
    return credit === `${title} by ${author}` || credit === `${title} ${author}` || credit === `${author} ${title}`;
  }) || (fields.includes(title) && (fields.includes(author) || fields.includes(`by ${author}`)));
  const otherAuthorsMatch = metadata.authors.slice(1).every(name => fields.includes(words(name)) || fields.includes('by ' + words(name)));
  if (!otherAuthorsMatch || !titleAuthor || !fields.some((field) =>
    field.split(reader).at(-1)?.replace(/\band\b/g, '').replace(/ +/g, ' ').trim() === narrators)) return false;

  const rest = name.replace(title, '').replace(author, '').replace(narrators, '');
  if (partialRelease.test(rest) || additionalVolume.test(rest) ||
      /\b(?:graphic ?audio|full cast)\b/.test(rest) !== graphicAudio ||
      (graphicAudio && !/\bgraphic ?audio\b/.test(rest))) return false;
  if (year && (rest.match(/\b(?:19|20)\d{2}\b/g) ?? []).some((entry) => entry !== year)) return false;
  if (metadata.language && (rest.match(languages) ?? []).some((entry) => entry !== words(metadata.language!))) return false;
  const isAbridged = /\b(?:abridged|gekuerzt|gekurzt)\b/.test(rest);
  return abridged === true ? isAbridged : !isAbridged && (abridged === false || /\bunabridged\b/.test(rest));
}

export function releaseSearchTitle(title: string): string {
  return title.replace(/:\s+(?:a|an) (?:[^:]+ )?novel$/i, '').trim();
}

// A same-work listing can omit the reader. Staging resolves the actual credits from the audio.
export function matchesUncreditedListing(name: string, recording: LocalRecording, subtitle?: string): boolean {
  const match = /^(.+?) by (.+?) \[ENG \/ (?:MP3|M4B|FLAC)\](?: \[VIP\])?$/i.exec(name);
  if (!match || recording.graphicAudio || recording.abridged === true ||
      (recording.metadata.language && !/^(?:english|en|eng)$/i.test(recording.metadata.language))) return false;
  const titleKey = (value: string) => words(value.replace(/^the\s+/i, '').replace(/&/g, ' and ')).replace(/ /g, '');
  const title = titleKey(match[1].split(/\s+[-–—]\s+/).at(-1)!);
  const authorKey = (name: string) => words(name).replace(/^(sir|dame) /, '');
  const authors = match[2].split(/,\s*/).map(authorKey);
  const full = titleKey(match[1]);
  const expected = recording.metadata.authors.map(authorKey);
  const exactSubtitle = !!subtitle && full === titleKey(recording.metadata.title + ' ' + subtitle);
  const listedAuthors = new Set(authors);
  const recognizableCast = exactSubtitle ? listedAuthors.size >= 2 : listedAuthors.size >= 5;
  return (title === titleKey(releaseSearchTitle(recording.metadata.title)) || full === titleKey(recording.metadata.title) ||
      exactSubtitle) && authors.every(author => expected.includes(author)) &&
    (expected.every(author => authors.includes(author)) || recognizableCast);
}
