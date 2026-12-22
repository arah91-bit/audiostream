import type { CatalogBook } from '@audiostream/shared';
import { speechCorrection, type EbookManifest } from './ebook-metadata.js';
import { normalizeKey } from './grouping.js';

export { isAudioAdaptation } from './ebook-metadata.js';

// Some libraries use the series as the audiobook title. Only consider the
// folder's title field when the series and all three sequence numbers agree.
function seriesTitle(book: CatalogBook, directory?: string): string | undefined {
  if (!Array.isArray(book.series) || typeof book.title !== 'string') return;
  const base = book.title.trim();
  const numbered = /^(.+?)\s+Book\s+(\d{1,3})$/i.exec(base);
  const key = normalizeKey(numbered?.[1] ?? base);
  if (!key) return;
  const series = book.series.find(s => typeof s?.title === 'string' && normalizeKey(s.title) === key &&
    typeof s.seq === 'string' && /^\d{1,3}(?:\.0+)?$/.test(s.seq));
  if (!series) return;
  if (!numbered) {
    const subtitle = typeof book.subtitle === 'string' && book.subtitle.length <= 250
      ? book.subtitle.replace(/\s*\((?:un)?abridged\)$/i, '').trim() : '';
    if (subtitle && !/^(?:book|part|volume)\s+\d+$/i.test(subtitle) && normalizeKey(subtitle) !== key) return subtitle;
    return;
  }
  if (!directory || Number(numbered[2]) !== Number(series.seq)) return;
  const folder = /^vol\.?\s+(\d{1,3})\s+-\s+\d{4}\s+-\s+([^\[\]{}]{1,250})(?:\[\d+\])?\s*(?:\{[^{}]{1,100}\})?$/i.exec(directory.trim());
  if (folder && Number(folder[1]) === Number(series.seq) && normalizeKey(folder[2])) return folder[2].trim();
}

// For recordings filed under a podcast or anthology, recover a more
// specific work only when the track metadata corroborates the folder.
export function ebookFromManifest(book: CatalogBook, path?: string, track?: string, lastTrack?: string): CatalogBook {
  const directories = typeof path === 'string' && path.length <= 4096 ? path.split(/[\\/]/).filter(Boolean) : [];
  const directory = directories.at(-1)?.trim() ?? '';
  let title = seriesTitle(book, directory);
  const filename = typeof track === 'string' ? track.split(/[\\/]/).at(-1) ?? '' : '';
  // A numbered catalog entry may identify the series, while the parent
  // directory, dated work folder and filename identify the actual volume.
  const numbered = /^(.{2,150}) Book (\d{1,3})$/i.exec(book.title);
  const dated = /^(.{4,150}) - (?:19|20)\d\d$/.exec(directory);
  if (numbered && dated && normalizeKey(directories.at(-2) ?? '') === normalizeKey(numbered[1]) &&
      book.series?.some(s => s?.title && normalizeKey(s.title) === normalizeKey(numbered[1]) &&
        (s.seq == null || Number(s.seq) === Number(numbered[2]))) &&
      normalizeKey(filename.replace(/\.(?:m4b|m4a|mp3)$/i, '')) === normalizeKey(dated[1])) {
    title = dated[1];
  }
  if (book.authors?.length === 1 && normalizeKey(book.title) === normalizeKey(book.authors[0])) {
    const splitTrack = (name: string) =>
      /^(.{5,150}?)\s*[-–—]\s*Part\s*(\d{1,3})\.(?:mp3|m4b|m4a)$/i.exec(name);
    const first = splitTrack(filename);
    const last = splitTrack(lastTrack?.split(/[\\/]/).at(-1) ?? '');
    if (first && last && first[1] === last[1] && Number(first[2]) === 1 && Number(last[2]) > 1) {
      title = first[1];
    }
  }
  const work = /^(.{5,150}?) \(Unabridged\)(?:, Part \d+)?\.(?:mp3|m4b|m4a)$/i.exec(filename);
  if (work && book.title === work[1] + ' MAM') title = work[1];
  const yearTitle = /^(?:19|20)\d\d - (.{4,160}?) (?:\{([^{}]+)\}|\([^()]+\))$/.exec(directory);
  const part = /^Book (\d+) - (.{4,160}) \(\d{4}\)$/i.exec(directory);
  if (yearTitle && book.defaultEdition?.minutes && book.defaultEdition.minutes <= 90 &&
      (filename.startsWith(directory) || (yearTitle[2] && book.defaultEdition.narrators?.includes(yearTitle[2])))) {
    title = yearTitle[1].replace(/^['"—]+|['"—]+$/g,'').trim();
  } else if (part && book.series?.some(s => Number(s?.seq) === Number(part[1])) &&
      normalizeKey(book.title).includes(normalizeKey(part[2]))) {
    title = part[2];
  } else if (directory.length <= 180 && directory.startsWith(book.title+' ') && filename.startsWith(directory) &&
      book.series?.some(s => s?.title === book.title) && /^[\p{L}\p{N} '’,-]+$/u.test(directory)) {
    title = directory;
  }
  const numberedTrack = /^vol\.?\s+(\d{1,3})\s+(.{4,150})$/i.exec(directory);
  if (numberedTrack && normalizeKey(filename).includes(
      normalizeKey(numberedTrack[2] + book.title + 'Book' + numberedTrack[1]))) {
    title = numberedTrack[2];
  }
  if (title && normalizeKey(filename).replace(/^\d+/, '').startsWith(normalizeKey(title) + 'spart')) {
    title += 's';
  }
  const copy = title ? { ...book, title, subtitle: null } : { ...book };

  // Only correct reversed credits when the author's folder confirms the full name.
  const narrators = book.defaultEdition?.narrators;
  if (!Array.isArray(book.authors) || book.authors.length !== 1 || !Array.isArray(narrators) || narrators.length !== 1) return copy;
  const narrator = typeof narrators[0] === 'string' ? narrators[0].trim() : '';
  if (!/^\p{L}[\p{L}\p{M}.'’-]*(?: +\p{L}[\p{L}\p{M}.'’-]*){1,5}$/u.test(narrator)) return copy;
  const parent = directories.at(-2)?.trim().toLowerCase();
  if (!parent) return copy;
  // A series directory can use a different prefix from the subseries.
  const seriesTail = (s: string) => s.toLowerCase().trim().split(/\s+/).slice(-2).join(' ');
  const inSeries = Array.isArray(book.series) && book.series.some(s => typeof s?.title === 'string' &&
    (s.title.trim().toLowerCase() === parent || (seriesTail(parent).includes(' ') &&
      seriesTail(parent).length >= 10 && seriesTail(s.title) === seriesTail(parent))));
  const folder = inSeries ? directories.at(-3)?.trim().toLowerCase() : parent;
  const author = typeof book.authors[0] === 'string' ? book.authors[0].trim().toLowerCase() : '';
  if (folder === narrator.toLowerCase() && author && author !== folder) {
    copy.authors = [narrator];
    const credit = /\s+\(([^()]*)\)$/.exec(copy.title);
    if (credit && [author, author.split(' ').at(-1)].includes(credit[1].toLowerCase())) {
      copy.title = copy.title.slice(0, credit.index);
    }
  }
  return copy;
}



// Use this copy only for ebook search and matching. Keep the original audio
// metadata and identity for playback, local attachments, and the saved item.
export function normalizeEbookBook(book: CatalogBook): CatalogBook {
  const fromSubtitle = seriesTitle(book);
  const original = fromSubtitle ?? book.title.trim();
  let title = original
    .replace(/\.(?:m4b|m4a|mp3)$/i, '')
    .replace(/[[(](?:unabridged|abridged|dramatized adaptation|graphic\s*audio|ga|full[- ]cast edition|(?:part\s*)?\d+\s*(?:of|\/)\s*\d+|(?:read|narrated) by [^\])]{1,100}|(?:asin[: ]+)?B0[A-Z0-9]{8})[\])]/gi, ' ')
    .replace(/\s+(?:unabridged audio ?book|(?:asin[: ]+)?B0[A-Z0-9]{8})\s*$/i, '')
    .replace(/\s+/g, ' ').trim();
  let subtitle = fromSubtitle ? null : book.subtitle?.trim() || null;
  let series = book.series ?? [];
  let authors = book.authors.flatMap(name => name.split(';')).map(name => name
    .replace(/,\s*[^,]{2,80}\s+[-–—]\s+(?:illustrator|narrator|reader|translator|contributor)$/i, '')
    .replace(/\s+presented by\s+.+\baudio$/i, '').trim()).filter(Boolean);
  // Some recordings use the series' fractional chronology directly before
  // a novella title, without a colon or a dash.
  const chronological = /^(.+?)\s+(\d{1,3}\.\d+|0\d{1,2})\s+(.+)$/.exec(title);
  if (chronological && series.some(s => normalizeKey(s?.title ?? '') === normalizeKey(chronological[1]))) {
    title = chronological[3];
    series = [{title:chronological[1], seq:chronological[2]}, ...series.slice(0,19)];
  }

  // ABS imports sometimes put the reader in the author field. Only replace
  // that field when an explicit byline ends in a plausible full name.
  const byline = /^(.*?) by (\p{Lu}[\p{L}.'’-]*(?: (?:de |van |von )?\p{Lu}[\p{L}.'’-]*){1,4})$/u.exec(title);
  if (byline && !/^(?:The|A|An|My|Your|His|Her|Their)\b/.test(byline[2])) {
    title = byline[1];
    authors = [byline[2]];
  }
  const parenthesis = /^(.{5,})\s+\(([^()]+)\)$/.exec(title);
  if (parenthesis && series.some(s => s?.title && normalizeKey(s.title) === normalizeKey(parenthesis[1]))) {
    title = parenthesis[1];
    subtitle ??= parenthesis[2];
  }
  const prefix = /^(.+?)\s+[-–—]\s+(.+)$/.exec(title);
  if (prefix && authors.some(name => normalizeKey(name) === normalizeKey(prefix[1]))) title = prefix[2];

  // Move filename prefixes to series metadata rather than searching for the
  // track number as part of the title.
  const bracket = /^\[([^\]]{1,100}?)\s+(?:book\s+|#)?(\d+(?:\.\d+)?)\]\s*(?:[-–—]\s*)?(.+)$/i.exec(title);
  const numbered = /^(.+?)\s+(?:book\s+|#)?(\d{1,3}(?:\.\d+)?)\s*(?:[-–—]\s+|:\s+)(.+)$/i.exec(title);
  const code = /^([A-Z]{2,4})(\d{2,3})\s+(?:[-–—]\s+)?(.+)$/.exec(title);
  const parenthesized = /^(.+?):\s*\((\d{1,3})\)\s+(.+)$/.exec(title);
  const verified = parenthesized && series.some(s => typeof s?.title === 'string' &&
    normalizeKey(s.title) === normalizeKey(parenthesized[1]) && s.seq && Number(s.seq) === Number(parenthesized[2]));
  const part = bracket ?? numbered ?? code ?? (verified ? parenthesized : null);
  if (part) {
    const name = part[1].replace(/,$/, '');
    const known = series.some(s => typeof s?.title === 'string' && (normalizeKey(s.title) === normalizeKey(name) ||
      (part === code && s.seq && Number(s.seq) === Number(part[2]))));
    if (!known) {
      series = [{ title: name, seq: String(Number(part[2])) }, ...series];
    }
    title = part[3];
  } else {
    title = title.replace(/^(?:Book\s+)?\d{1,3}\s+[-–—]\s+/i, '');
  }

  // Preserve meaningful colons (e.g. "Foundation: The Psychohistorians").
  const split = title.indexOf(': ');
  if (split > 0) {
    const suffix = title.slice(split + 2);
    if (normalizeKey(suffix) === normalizeKey(subtitle ?? '') ||
        (!subtitle && /,\s*Book\s+\d+(?:\.\d+)?$/i.test(suffix))) {
      title = title.slice(0, split);
      subtitle = suffix;
    }
  }
  return { ...book, title: title.trim() || original, authors, subtitle, series };
}

// These clues are for finding a candidate only. Never save this metadata or
// attach an ebook from this search without proof against the recording.
export function speechEbookQuery(book: CatalogBook, manifest?: EbookManifest, indexPath = process.env.EBOOK_ANNA_INDEX) {
  const query = normalizeEbookBook(ebookFromManifest(book, manifest?.path,
    manifest?.trackPaths?.[0], manifest?.trackPaths?.at(-1)));
  return speechCorrection(query, book, manifest, indexPath);
}
